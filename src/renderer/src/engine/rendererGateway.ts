// Renderer GatewayClient：把 preload 暴露的 window.api 包装为 GatewayClient 接口。
//
// 共享层执行器通过 ctx.gateway 调用此对象，等价于原来执行器中对
// window.api.gateway.*（模型网关）和 window.api.*（本地媒体处理）的直接调用。
// 签名与 preload 一致；有运行上下文时，在真正发出提交前同步检查取消/登记远端副作用。
import type { GatewayClient } from '@shared/engine/gateway-client'
import { generationRoute, generationTextUnits, videoTimingRoute } from '@shared/generation-timing'
import { imageRoute, observeGeneration, type GenerationObserver } from './generation-observer'
import { ensureCanvasSaved } from '../canvas/flow-asset-actions'

// 明确拒绝只解除“结果未知”的限制，不能解除整项自动重试的禁令。
// UPSTREAM_ERROR 包括 5xx、下载失败和提交后断线，不能按失败文案猜测是否已计费。
const EXPLICIT_RECOVERY_CODES = new Set([
  'INVALID_INPUT',
  'PROVIDER_NOT_FOUND',
  'WRONG_SPEC',
  'FLOW_LEASE_REJECTED',
  'PROVIDER_NO_URL',
  'PROVIDER_NO_KEY',
  'UPSTREAM_AUTH',
  'UPSTREAM_RATE_LIMIT',
  'GENERATION_REJECTED',
  'GENERATION_QUEUE_CANCELLED',
  // 已落库且按稳定项目/项/输入键原单查询，允许显式恢复；未知任务不在此列。
  'TASK_RECOVERABLE'
])

/**
 * 共享网关适配器；执行器可按运行绑定取消及计费副作用检查。
 *
 * 共享执行器调用 ctx.gateway.chatStart(...) 时，等价于之前的
 * window.api.gateway.chatStart(...)；调用 ctx.gateway.cropImage(...) 时，
 * 等价于之前的 window.api.cropImage(...)。
 */
export function createExecutionGateway(
  beforeSubmit?: (mayBill: boolean) => void,
  projectId?: string,
  onKnownOutcome?: (code?: string, imageReceipt?: boolean, savedPrefix?: number) => void,
  observer?: GenerationObserver,
  onCancel?: (listener: () => void) => () => void,
  recoveryOnlyImage = false
): GatewayClient {
  // 先检查取消，再登记可能已提交。查询、事件、取消、清理不受此门禁影响。
  // Scoped to one executor invocation. Acknowledged image assets only qualify a later
  // original-order lookup; success alone is never permission to replay a partial batch.
  let imagePrefix: { scope: string; length: number } | undefined
  const submit = async <T>(send: () => Promise<T>, mayBill = true, imageReceipt = false, savedPrefix = 0): Promise<T> => {
    if (recoveryOnlyImage && mayBill && !imageReceipt)
      throw new Error('原生图任务恢复仅允许取回图片')
    beforeSubmit?.(mayBill)
    const result = await send()
    const reply = result as { ok?: boolean; error?: { code?: string } } | null
    if (mayBill && reply?.ok === false && EXPLICIT_RECOVERY_CODES.has(reply.error?.code ?? ''))
      onKnownOutcome?.(reply.error?.code, imageReceipt, savedPrefix)
    return result
  }
  const cancelableGeneration = async <T>(send: (requestId?: string) => Promise<T>): Promise<T> => {
    const cancel = window.api.gateway.cancelPendingGeneration
    if (!onCancel || !cancel) return send()
    const requestId = crypto.randomUUID()
    let stopped = false
    const detach = onCancel(() => {
      stopped = true
      void cancel(requestId).catch(() => undefined)
    })
    try {
      if (stopped) throw new Error('已取消')
      return await send(requestId)
    } finally {
      detach()
    }
  }
  return {
    reviewFlowAssets: async (input) => {
      await ensureCanvasSaved(projectId)
      return submit(() => window.api.reviewFlowAssets(input))
    },
    buildFlowAgent: async (input) => {
      await ensureCanvasSaved(projectId)
      return submit(() => window.api.buildFlowAgent(input))
    },
    stopFlowAgent: (input) => window.api.stopFlowAgent(input),
    runFlowAgent: async (input) => {
      await ensureCanvasSaved(projectId)
      return submit(() => window.api.runFlowAgent(input))
    },
    // ── 模型网关 ──
    listProviders: () => window.api.gateway.listProviders(),
    resolveModelFeature: (input) => window.api.models.resolveBinding(input),
    chatStart: (input) => submit(() => window.api.gateway.chatStart(
      projectId && !input.projectId ? { ...input, projectId } : input
    )),
    chatCancel: (taskId) => window.api.gateway.chatCancel(taskId),
    imageGenerate: async (input) => {
      if (recoveryOnlyImage) {
        if (!input.generation?.nodeId) throw new Error('原单恢复缺少节点绑定')
        input = { ...input, generation: { ...input.generation, recoveryOnly: true } }
      }
      const gen = input.generation
      const item = gen?.iteration
      const scope = gen?.nodeId && item
        ? JSON.stringify([input.projectId, gen.nodeId, item.loopId, item.itemId, item.itemRunId, gen.count])
        : undefined
      const index = gen?.index ?? 0
      if (index === 0) imagePrefix = scope ? {scope, length: 0} : undefined
      const prefix = scope && imagePrefix?.scope === scope && imagePrefix.length === index
        ? imagePrefix : undefined
      const reply = await submit(() =>
        observeGeneration(
          observer,
          input.projectId,
          () => imageRoute(input, observer?.providers),
          () => cancelableGeneration((requestId) => requestId
            ? window.api.gateway.imageGenerate(input, requestId)
            : window.api.gateway.imageGenerate(input))
        ), true, Boolean(scope), prefix?.length ?? 0
      )
      if (prefix && reply.ok && reply.data?.id && reply.data.path && reply.data.mime?.startsWith('image/'))
        prefix.length++
      return reply
    },
    imageEdit: (input) =>
      submit(() =>
        observeGeneration(
          observer,
          input.projectId,
          () => imageRoute(input, observer?.providers),
          () => cancelableGeneration((requestId) => requestId
            ? window.api.gateway.imageEdit(input, requestId)
            : window.api.gateway.imageEdit(input))
        )
      ),
    videoSubmit: (input) =>
      submit(() =>
        observeGeneration(
          observer,
          input.projectId,
          () => videoTimingRoute(input),
          () => window.api.gateway.videoSubmit(input)
        )
      ),
    videoCancel: (taskId, traceId) => window.api.gateway.videoCancel(taskId, traceId),
    videoTask: (taskId, traceId) => window.api.gateway.videoTask(taskId, traceId),
    audioGenerate: (input) =>
      submit(() =>
        observeGeneration(
          observer,
          input.projectId,
          () =>
            generationRoute('speech', input.providerId, input.modelId, {
              textUnits: generationTextUnits(input.text),
              mode: 'audio'
            }),
          () => cancelableGeneration((requestId) => requestId
            ? window.api.gateway.audioGenerate(input, requestId)
            : window.api.gateway.audioGenerate(input))
        )
      ),
    speechGenerate: (input) =>
      submit(() =>
        observeGeneration(
          observer,
          input.projectId,
          () =>
            generationRoute('speech', input.providerId, input.modelId, {
              textUnits: generationTextUnits(input.text),
              mode: input.config.backend
            }),
          () => cancelableGeneration((requestId) => requestId
            ? window.api.gateway.speechGenerate(input, requestId)
            : window.api.gateway.speechGenerate(input))
        )
      ),
    indexttsRuntime: () => window.api.indexttsDetect(),
    indexttsSynthesize: (input) =>
      submit(
        () =>
          observeGeneration(
            observer,
            input.projectId,
            () =>
              generationRoute('speech', 'local', 'indextts-2.5', {
                textUnits: generationTextUnits(input.text),
                mode: 'indextts'
              }),
            () => window.api.indexttsSynthesize(input)
          ),
        false
      ),
    voiceDesign: (input) =>
      submit(() =>
        observeGeneration(
          observer,
          input.projectId,
          () =>
            generationRoute(
              'voice-design',
              input.providerId,
              input.config.modelId || 'voice-design',
              {
                textUnits:
                  generationTextUnits(input.prompt) + generationTextUnits(input.config.previewText)
              }
            ),
          () => cancelableGeneration((requestId) => requestId
            ? window.api.gateway.voiceDesign(input, requestId)
            : window.api.gateway.voiceDesign(input))
        )
      ),
    onEvent: (cb) => window.api.gateway.onEvent(cb),

    // ── 本地媒体处理 ──
    getLocalMediaCapabilities: () => window.api.getLocalMediaCapabilities(),
    getVideoEngineStatus: () => window.api.getVideoEngineStatus(),
    installVideoEngine: () => window.api.installVideoEngine(),
    convertVideoDepth: (input) => submit(() => window.api.convertVideoDepth(input), false),
    convertVideoClay: (input) => submit(() => window.api.convertVideoClay(input), false),
    cancelVideoConversion: (jobId) => window.api.cancelVideoConversion(jobId),
    cropImage: (input) => submit(() => window.api.cropImage(input), false),
    splitImageGrid: (input) => submit(() => window.api.splitImageGrid(input), false),
    extractVideoFrame: (input) => submit(() => window.api.extractVideoFrame(input), false),
    clipVideo: (input) => submit(() => window.api.clipVideo(input), false),
    extractVideoAudio: (input) => submit(() => window.api.extractVideoAudio(input), false),
    soundAdjust: (input) => submit(() => window.api.soundAdjust(input), false),
    silenceTrim: (input) => submit(() => window.api.silenceTrim(input), false),
    composeTimeline: (input) => submit(() => window.api.composeTimeline(input), false),
    asrTranscribe: (input) =>
      submit(() => window.api.asrTranscribe(input), input.config?.backend !== 'local'),
    asrStatus: () => window.api.asrStatus(),
    asrDownloadModel: () => window.api.asrDownloadModel(),
    listProjectMedia: (id) => window.api.listMedia(id),
    probeMediaMetadata: (input) => window.api.probeMediaMetadata(input),
    separateVocals: (input) => submit(() => window.api.separateVocals(input), false),
    // Compensation is tied to the issuing project, never to whichever tab is now visible.
    ...(projectId
      ? { deleteMedia: (mediaId: string) => window.api.deleteMedia(mediaId, projectId) }
      : {}),
    cancelMediaTransforms: (input) => window.api.cancelMediaTransforms(input),
    ttsGenerate: (input) =>
      submit(() =>
        observeGeneration(
          observer,
          input.projectId,
          () =>
            generationRoute('tts', input.config.providerId, input.config.modelId, {
              ...(observer?.sourceDurationSec
                ? { sourceDurationSec: observer.sourceDurationSec }
                : {}),
              textUnits: generationTextUnits(input.config.promptText || '')
            }),
          () => cancelableGeneration((requestId) => requestId
            ? window.api.ttsGenerate(input, requestId)
            : window.api.ttsGenerate(input))
        )
      )
  }
}

export const rendererGateway = createExecutionGateway()
