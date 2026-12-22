// Public video executor. Agent commands carry a durable binding and recover only
// their original supplier task; ordinary manual runs retain their own semantics.
import { sourceOperationIssue } from '@shared/ark-video-source'
import { inputJson, inputMedia, inputText } from '../inputs'
import type { NodeExecutionContext, NodeExecutionResult } from '../executor-types'
import { gatewayDiagnostics } from '../executor-diagnostics'
import { featureKeyOf, modelKeyOf, resolveFeatureOption } from '../models'
import {
  mergedPrompt,
  parseVideoGen,
  videoConfigIssue,
  promptBundleText,
  waitForVideo
} from '../helpers'
import { readNodeConfig } from '../node-config'
import { appendMediaResult, serializeMediaResultCollection } from '../values'
import {
  isSeedanceGatewayProxy,
  normalizeVideoGenParams,
  videoCapabilitiesFor,
  videoCapabilityIssues,
  resolveVideoNodeMode,
  videoRatioIsDerivedByFrames
} from '@shared/video-capabilities'

/**
 * 图片和视频编号分别按各自输入端口的连接顺序解析，从 1 开始。
 * 提交前将有效编号转换成面向模型的参考素材描述，无效编号保留原文。
 */
export function resolveVideoPromptReferences(
  prompt: string,
  imageCount: number,
  videoCount = 0
): string {
  return prompt.replace(
    /@(图片|图|视频)\s*(\d{1,3})(?!\d)/g,
    (token, type: string, digits: string) => {
      const n = Number(digits)
      const video = type === '视频'
      if (n < 1 || n > (video ? videoCount : imageCount)) return token
      return video ? `第${n}段参考视频` : `第${n}张参考图`
    }
  )
}

export const videoExecutor = async (ctx: NodeExecutionContext): Promise<NodeExecutionResult> => {
  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
  const rawConfig = readNodeConfig(ctx.shape)
  const data = parseVideoGen(rawConfig)
  const option = await resolveFeatureOption(
    ctx.gateway,
    ctx.providers,
    featureKeyOf(data, 'video.generate'),
    'video.generate',
    modelKeyOf(data)
  )
  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
  if (!option)
    return {
      status: 'skipped',
      reason: data.modelKey
        ? '所选视频模型不可用或未验证，请重新选择'
        : '功能 video.generate 尚未绑定已验证视频模型'
    }
  const bundlePrompt = promptBundleText(inputJson(ctx.inputs, 'in-prompt')[0])
  const merged = mergedPrompt(
    ctx.shape.props.text,
    [bundlePrompt, inputText(ctx.inputs, 'in-text')].filter(Boolean).join('\n')
  )
  // 视频节点只有一个图片多值端口：连接顺序即语义。第一张是主图/首帧，
  // 后续图片是有序参考图，避免在画布边缘摆出多个同色、同类型端口。
  const images = inputMedia(ctx.inputs, 'in-images', 'image')
  // 提交前解析编号，图片和视频仍按各自的连接顺序上传。
  const motionReferences = inputMedia(ctx.inputs, 'in-reference-video', 'video')
  const audioReferences = inputMedia(ctx.inputs, 'in-reference-audio', 'audio')
  const { specId, baseURL } = option.provider
  // 千问创作网页用 {image|audio|video:<materialId>} 占位符引用素材，@ 编号由主进程适配器按
  // 上传后的素材标识改写；其余模型在这里把编号换成可读描述。
  const qianwenWeb = specId === 'qianwen-web'
  const prompt = qianwenWeb
    ? merged.trim()
    : resolveVideoPromptReferences(merged, images.length, motionReferences.length)
  const cli = specId === 'vidu' || specId === 'dreamina' || qianwenWeb
  const gatewayProxy = isSeedanceGatewayProxy(specId, baseURL)
  const base = videoCapabilitiesFor(specId, option.model.id, { gatewayProxy })
  const state = {
    mode: data.mode,
    imageCount: images.length,
    referenceVideoCount: motionReferences.length,
    referenceAudioCount: audioReferences.length
  }
  const configIssue = (cli || data.params.sourceOperation !== undefined) && videoConfigIssue(rawConfig, data)
  if (configIssue) return { status: 'skipped', reason: configIssue }
  const resolved = resolveVideoNodeMode(base, state)
  if (resolved.issue) return { status: 'skipped', reason: resolved.issue }
  const mode = resolved.mode
  if (!mode) return { status: 'skipped', reason: '当前模型不支持已连接的参考素材组合' }
  const operationIssue = sourceOperationIssue(specId, baseURL, option.model.id, data.params.sourceOperation, mode, motionReferences.length, data.params)
  if (operationIssue) return { status: 'skipped', reason: operationIssue }
  const capabilities = videoCapabilitiesFor(specId, option.model.id, { gatewayProxy, mode })
  if (data.params.sourceOperation !== 'edit' && data.params.duration === -1 && !capabilities.durations.includes(-1))
    return { status: 'skipped', reason: '当前模型不支持自动时长' }
  if (typeof data.params.seed === 'number' && !capabilities.supportsSeed)
    return { status: 'skipped', reason: '当前模型不支持种子参数' }
  const firstFrame = mode === 'first-frame' || mode === 'first-last-frame' ? images[0] : undefined
  const lastFrame = mode === 'first-last-frame' ? images[1] : undefined
  const referenceImages = mode === 'reference' ? images : []
  const params = normalizeVideoGenParams(capabilities, data.params, {
    framesDetermineRatio: videoRatioIsDerivedByFrames(
      option.provider.specId,
      option.model.id,
      Boolean(firstFrame || lastFrame)
    )
  })
  if (!prompt.trim()) return { status: 'skipped', reason: '无提示词' }
  const inputIssues = videoCapabilityIssues(capabilities, {
    prompt,
    // Explicit CLI arguments are checked before normalization can change cost/intent.
    params: cli ? data.params : params,
    mode,
    hasFirstFrame: Boolean(firstFrame),
    hasLastFrame: Boolean(lastFrame),
    imageCount: images.length,
    referenceImageCount: referenceImages.length,
    referenceVideoCount: motionReferences.length,
    referenceAudioCount: audioReferences.length
  })
  if (inputIssues.length > 0) return { status: 'skipped', reason: inputIssues.join('；') }
  try {
    // 提交重试由主进程按可确认的拒绝处理；IPC 错误可能发生在远端已受理之后。
    if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
    const submitted = await ctx.gateway.videoSubmit({
      projectId: ctx.projectId,
      diagnostics: gatewayDiagnostics(ctx),
      ...(ctx.iteration ? { iteration: ctx.iteration } : {}),
      ...(ctx.flowCommand ? { flowCommand: ctx.flowCommand } : {}),
      nodeId: ctx.node.id,
      providerId: option.provider.id,
      modelId: option.model.id,
      prompt,
      mode,
      params,
      ...(firstFrame ? { firstFrameMediaId: firstFrame.mediaId } : {}),
      ...(lastFrame ? { lastFrameMediaId: lastFrame.mediaId } : {}),
      ...(referenceImages.length
        ? { referenceImageMediaIds: referenceImages.map((media) => media.mediaId) }
        : {}),
      ...(motionReferences.length
        ? { referenceVideoMediaIds: motionReferences.map((media) => media.mediaId) }
        : {}),
      ...(audioReferences.length
        ? { referenceAudioMediaIds: audioReferences.map((media) => media.mediaId) }
        : {})
    })
    if (!submitted.ok) throw new Error(submitted.error.message)
    if (ctx.signal.cancelled) {
      // 提交已成功而取消先到：远端任务必须补偿取消，否则主进程轮询独立继续，
      // 任务会完成入库并计费，而节点已被标为 skipped（R-01）。
      void ctx.gateway
        .videoCancel(submitted.data.taskId, ctx.diagnostics?.traceId)
        .catch(() => undefined)
      return { status: 'skipped', reason: '已取消' }
    }
    // 任务号持久化到节点 meta：退出项目/返回首页后主进程仍会继续轮询，
    // 重新进入时 recoverRunningNodes 用这个 taskId 接回原任务，不再误判为中断。
    // 不能写进 config——config 参与命令意图修订与输入指纹，运行期写入会让
    // 已下发命令在提交时被误判为"画布/输入已变更"。
    const source = {
      nodeId: ctx.node.id,
      modelKey: option.key,
      prompt: prompt.slice(0, 80),
      runId: ctx.runId,
      genParams: {
        ...(params.sourceOperation ? { sourceOperation: params.sourceOperation } : {}),
        ratio: params.ratio,
        duration: params.duration,
        resolution: params.resolution,
        generateAudio: params.generateAudio,
        seed: params.seed
      },
      sourceSummary: {
        firstFrame: Boolean(firstFrame),
        lastFrame: Boolean(lastFrame),
        referenceImages: referenceImages.length,
        referenceVideo: motionReferences.length,
        referenceAudio: audioReferences.length
      }
    }
    ctx.updateMeta?.({
      videoTaskId: submitted.data.taskId,
      videoTaskOwner: JSON.stringify({
        projectId: ctx.projectId,
        taskId: submitted.data.taskId,
        nodeExecutionId: ctx.diagnostics?.nodeExecutionId,
        ...source
      })
    })
    const result = await waitForVideo(
      ctx.gateway,
      submitted.data.taskId,
      ctx.signal,
      ctx.diagnostics?.traceId
    )
    if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
    ctx.updateResult(
      serializeMediaResultCollection(
        appendMediaResult(
          typeof ctx.shape.meta?.nodeResult === 'string' ? ctx.shape.meta.nodeResult : '',
          {
            mediaId: result.mediaId,
            mediaPath: result.mediaPath,
            mime: result.mime
          },
          source
        )
      )
    )
    ctx.emitArtifact?.({
      kind: 'video',
      mediaId: result.mediaId,
      mediaPath: result.mediaPath,
      mime: result.mime,
      portId: 'out-video',
      title: result.name || '生成视频'
    })
    return { status: 'done' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message === '已取消') return { status: 'skipped', reason: '已取消' }
    return { status: 'failed', reason: `视频生成异常：${message}` }
  }
}
