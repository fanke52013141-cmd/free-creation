// 生图节点执行器：每次运行都按提示词与可选参考图逐张发起请求。实现中没有
// 「已有成片优先复用」，跨运行不存在复用机制；同轮内仅由拓扑单遍保证同节点只执行一次。
import { inputJson, inputMedia, inputText } from '../inputs'
import type { NodeExecutionContext, NodeExecutionResult } from '../executor-types'
import { gatewayDiagnostics } from '../executor-diagnostics'
import { featureKeyOf, modelKeyOf, resolveFeatureOption } from '../models'
import { mergedPrompt, parseJsonObj, promptBundleText } from '../helpers'
import { readNodeConfig } from '../node-config'
import { isRelayImageCropAspectRatio } from '@shared/relay-image'
import { appendMediaResult, serializeMediaResultCollection } from '../values'
import {
  imageCapabilitiesFor,
  imageCapabilitiesForProvider,
  imageGenerationIssues,
  isImageAspectRatio,
  normalizeImageGenerationConfig,
  type ImageGenerationConfig
} from '@shared/image-capabilities'

export type ImageGenData = ImageGenerationConfig

export function parseImageGen(text: string): ImageGenData {
  const value = parseJsonObj(text)
  const parsed = normalizeImageGenerationConfig(value ?? {}, imageCapabilitiesFor('relay'))
  // Do not flatten valid CLI ratios (3:2 / 2:3 / auto) through the relay preset.
  if (isImageAspectRatio(value?.aspectRatio)) parsed.aspectRatio = value.aspectRatio
  else if (isImageAspectRatio(value?.size)) parsed.aspectRatio = value.size
  if (isImageAspectRatio(value?.size)) parsed.size = value.size
  return parsed
}

// 文内编号按画布连线解释。请求将未点名的图提前，再按请求顺序重写文内编号。
function orderImageReferences(
  prompt: string,
  mediaIds: string[]
): { prompt: string; referenceMediaIds: string[] } {
  const mentionPattern = /[@＠](图片|图)[^\S\r\n]*(\d+)(?!\d)/gu
  const mentioned = new Set(
    [...prompt.matchAll(mentionPattern)]
      .map((match) => mediaIds[Number(match[2]) - 1])
      .filter(Boolean)
  )
  if (mentioned.size === 0) return { prompt, referenceMediaIds: mediaIds }
  const referenceMediaIds = [
    ...mediaIds.filter((id) => !mentioned.has(id)),
    ...mediaIds.filter((id) => mentioned.has(id))
  ]
  const ordinalById = new Map(referenceMediaIds.map((id, index) => [id, index + 1]))
  return {
    referenceMediaIds,
    prompt: prompt.replace(mentionPattern, (token, label, ordinal) => {
      const id = mediaIds[Number(ordinal) - 1]
      if (!id) return token
      const next = ordinalById.get(id)
      return next === Number(ordinal) && token.startsWith('@') ? token : `@${label} ${next}`
    })
  }
}

export const imageGenExecutor = async (ctx: NodeExecutionContext): Promise<NodeExecutionResult> => {
  const rawConfig = readNodeConfig(ctx.shape)
  const data = parseImageGen(rawConfig)
  // W1：retry 配置与生图参数同源（props.config），缺省为关闭（maxRetries=0）。
  // 供应商/模型解析与 Body 共用同一套逻辑；未明确指定时回退到默认可用模型（如 ToAPIS）。
  const option = await resolveFeatureOption(
    ctx.gateway,
    ctx.providers,
    featureKeyOf(data, 'image.generate'),
    'image.generate',
    modelKeyOf(data)
  )
  if (!option) return { status: 'skipped', reason: '功能 image.generate 尚未绑定已验证图片模型' }
  // L03：能力解析阶段与目标身份；多张图共享 batchId，逐张独立 requestId/itemId。
  ctx.trace?.('capability', 'info', '已解析生图模型能力')
  ctx.setDiagnosticTarget?.({
    operation: 'image.generate',
    featureKey: featureKeyOf(data, 'image.generate'),
    providerId: option.provider.id,
    providerName: option.provider.name,
    modelId: option.model.id,
    modelName: option.model.name
  })
  const batchId = `img-${ctx.node.id}-${ctx.runId ?? ''}`
  const bundlePrompt = promptBundleText(inputJson(ctx.inputs, 'in-prompt')[0])
  const merged = mergedPrompt(
    ctx.shape.props.text,
    [bundlePrompt, inputText(ctx.inputs, 'in-text')].filter(Boolean).join('\n')
  )
  // 以真实连线顺序给画布中的引用编号，同一张图只上传一次。
  const referenceImages = inputMedia(ctx.inputs, 'in-images', 'image')
  // A path-only projection is not an owned, addressable reference. Never let the
  // gateway filter an empty ID and bill an unintended plain-text generation.
  if (referenceImages.some((image) => typeof image.mediaId !== 'string' || !image.mediaId.trim()))
    return { status: 'failed', reason: '参考图片缺少有效素材 ID，请重新导入图片；未提交生图请求' }
  const { prompt, referenceMediaIds } = orderImageReferences(merged, [
    ...new Set(referenceImages.map((image) => image.mediaId))
  ])
  const capabilities = imageCapabilitiesForProvider(option.provider, option.model.id, {
    hasReferences: referenceMediaIds.length > 0,
    outputFormat: data.outputFormat
  })
  const raw = parseJsonObj(rawConfig)
  if (!raw && rawConfig.trim() &&
      (capabilities.referenceMode === 'local-path' || capabilities.driver === 'relay-text-images'))
    return { status: 'failed', reason: '图片配置不是有效的 JSON 对象，请重新选择模型和参数' }
  const issues = imageGenerationIssues(capabilities, raw ?? {}, {
    prompt,
    referenceImageCount: referenceMediaIds.length,
    operations: option.model.operations
  })
  if (issues.length) return { status: 'failed', reason: issues.join('；') }
  // Generic legacy parsing maps 1536×1024 to 16:9; this relay actually delivers 4:3.
  const config = normalizeImageGenerationConfig(capabilities.driver === 'relay-text-images'
    ? { ...data, size: typeof raw?.size === 'string' ? raw.size : undefined,
      aspectRatio: isImageAspectRatio(raw?.aspectRatio) ? raw.aspectRatio : undefined,
      localCropAspectRatio: isRelayImageCropAspectRatio(raw?.localCropAspectRatio)
        ? raw.localCropAspectRatio : undefined } : data, capabilities)
  if (config.localCropAspectRatio)
    ctx.trace?.('capability', 'info', '已明确选择生成后本地裁剪画幅（单次生图请求）')
  if (config.resolution && !capabilities.resolutions.includes(config.resolution))
    ctx.trace?.('capability', 'info', `分辨率 ${config.resolution} 不被当前模型支持，本次不发送`)
  if (referenceMediaIds.length > capabilities.maxReferenceImages)
    return {
      status: 'failed',
      reason: `当前图片模型最多支持 ${capabilities.maxReferenceImages} 张参考图，已连接 ${referenceMediaIds.length} 张`
    }
  if (!prompt.trim()) return { status: 'skipped', reason: '无提示词' }
  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
  if (referenceMediaIds.length) {
    ctx.trace?.(
      'capability',
      'info',
      `已整理 ${referenceMediaIds.length} 张参考图，未点名的图片优先提交`
    )
  }
  try {
    // 不把“多张”偷偷折叠成某个供应商私有的 n 参数：每张都是一次明确的模型请求、
    // 一份可追溯的媒体资产。这样能力未知的供应商也不会伪造批量成功。
    let nodeResult = typeof ctx.shape.meta?.nodeResult === 'string' ? ctx.shape.meta.nodeResult : ''
    const layoutColumns = config.count <= 4 ? 2 : 3
    for (let index = 0; index < config.count; index += 1) {
      if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
      ctx.trace?.('request', 'info', `提交生图请求（第 ${index + 1}/${config.count} 张）`)
      // 网关同时负责提交与取回结果，错误回执无法证明远端未受理。
      const result = await ctx.gateway.imageGenerate({
        generation: { nodeId: ctx.node.id, iteration: ctx.iteration, index, count: config.count },
        projectId: ctx.projectId,
        providerId: option.provider.id,
        modelId: option.model.id,
        prompt,
        size: config.size,
        ...(capabilities.driver === 'relay-text-images' && config.localCropAspectRatio
          ? { localCropAspectRatio: config.localCropAspectRatio }
          : {}),
        ...(config.outputFormat ? { outputFormat: config.outputFormat } : {}),
        ...(config.gifPreset ? { gifPreset: config.gifPreset } : {}),
        ...(capabilities.forwardsAspectRatio && config.aspectRatio !== 'auto'
          ? { aspectRatio: config.aspectRatio }
          : {}),
        // 分辨率档位按"解析后的真实模型"能力表放行：模型切换或外部配置里残留的
        // 其他模型专属档位（如即梦 5.0Pro 独有的 1.5k）不得发给不支持它的供应商。
        ...(capabilities.resolutions.length > 0 &&
        config.resolution &&
        capabilities.resolutions.includes(config.resolution)
          ? { resolution: config.resolution }
          : {}),
        ...(capabilities.supportsTransparentBackground && config.background
          ? { background: config.background }
          : {}),
        ...(referenceMediaIds.length > 0 ? { referenceMediaIds } : {}),
        diagnostics: gatewayDiagnostics(ctx, {
          batchId,
          itemId: `${batchId}#${index + 1}`
        })
      })
      if (!result.ok) throw new Error(result.error.message)
      if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
      ctx.trace?.('result', 'info', `第 ${index + 1} 张已生成并通过校验`)
      // 每一张成功后立即持久化；后续失败不会抹掉已完成的真实结果。
      nodeResult = serializeMediaResultCollection(
        appendMediaResult(
          nodeResult,
          { mediaId: result.data.id, mediaPath: result.data.path, mime: result.data.mime },
          {
            nodeId: ctx.node.id,
            modelKey: option.key,
            prompt: prompt.slice(0, 80),
            runId: ctx.runId
          }
        )
      )
      ctx.updateResult(nodeResult)
      ctx.emitArtifact?.({
        kind: 'image',
        mediaId: result.data.id,
        mediaPath: result.data.path,
        mime: result.data.mime,
        portId: 'out-image',
        title: result.data.name || (config.count > 1 ? `生成图片 ${index + 1}` : '生成图片'),
        layoutColumns
      })
    }
    return { status: 'done' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message === '已取消') return { status: 'skipped', reason: '已取消' }
    return { status: 'failed', reason: `图片生成异常：${message}` }
  }
}
