import { isRelayImageBase } from '../../shared/relay-image'
import { requestRelayPng } from './relay-image'
import { generationAdmission } from './generation-admission'
// 图片生成链路：按供应商能力表分发（能力契约见 shared/image-capabilities.ts）
//   openai-images   —— AI SDK generateImage（OpenAI Images 兼容端点，官方/中转站直接可用）
//   toapis-task     —— ToAPIS gpt-image-2：异步任务（提交 → 轮询 → 下载落盘），参考图先上传换 URL
//   openrouter-chat —— OpenRouter：chat-completions modalities 生图，参考图内联 data URL
//   vidu-cli / dreamina-cli —— 本机 CLI 提交、按原回执取回，不走 OpenAI 或备用供应商。
// 产物统一走 media 管线 saveBufferAsset 入库，节点侧拿到 MediaAsset 即可展示。
import {
  assertImageOutput,
  boundedBytes,
  decodeImageDataUrl,
  fitImageToFrame,
  type ImageFrame,
  verifiedImage,
  assertImageResultTaskIds,
  extractFirstImageValue,
  hasTerminalFailure,
  isComplete,
  isFailure,
  receiptId,
  receiptState
} from './image-protocol'
import { digest, generationConnectionDigest, withGenerationReceipt, type GenerationJournal } from './generation-receipts'
import { assertMatchingId, parseProtocolJson } from './protocol-ids'
import { generateImage } from 'ai'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import log from 'electron-log/main'
import type { ImageEditInput, ImageGenerateInput } from '../../shared/contracts'
import { IMAGE_EDIT_SIZES } from '../../shared/image-edit'
import { closestImageAspectRatio, imageCapabilitiesFor, imageCapabilityIssues, type ImageAspectRatio, type ImageCapabilities } from '../../shared/image-capabilities'
import type { MediaAsset, ProviderConfig } from '../../shared/types'
import { describeUpstreamHttpError } from '../../shared/upstream-error'
import { getMediaAsset, readMediaBuffer, saveBufferAsset } from '../store/media.repo'
import { getDb } from '../store/db'
import { getProvider } from './providers.repo'
import type { GatewayRecoveryResult } from './recovery-types'
import { emitGatewayEvent, ensureRequestId } from '../diagnostics/gateway-events'
import type { GatewayDiagnosticsContext } from '../../shared/contracts'
import { createImageModel, GatewayError, requireProvider } from './factory'
import { dreaminaMediaPath, generateImageWithDreamina } from './dreamina-cli'
import { viduMediaPath, generateImageWithVidu } from './vidu-cli'
import { requireVerifiedCliOperation } from './cli-media-contract'
import { isViduImage26 } from '../../shared/vidu-models'
import { executeCustomHttpImage } from './custom-http'
import { customHttpConfigIssues } from '../../shared/custom-http'

// 桌面启动后注入 Chromium 网络栈，图片上传/轮询/下载跟随系统代理。
// 单测未启动 Electron 时保留可模拟的标准 fetch。
// emitGatewayEvent 继续记录请求开始/终态、任务轮询与下载落盘，不在适配器重复记录。
let desktopFetch: typeof globalThis.fetch | undefined
export function setImageNetworkFetch(fetcher: typeof globalThis.fetch | undefined): void {
  desktopFetch = fetcher
}
const imageFetch: typeof globalThis.fetch = (input, init) =>
  (desktopFetch ?? globalThis.fetch)(input, init)

const deadlineSignal = (ms: number, signal?: AbortSignal): AbortSignal =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)

interface ImageEditFraming {
  sourceFrame: ImageFrame
  ratio?: ImageAspectRatio
  prompt: string
}

/** 读取图库原始文件；图生图输入始终引用本地媒体，主进程负责按驱动转换格式。 */
async function readReferenceMedia(mediaId: string): Promise<{ buf: Buffer; mime: string }> {
  const m = await readMediaBuffer(mediaId)
  if (!m) throw new GatewayError('MEDIA_NOT_FOUND', `参考图不存在：${mediaId}`)
  return m
}

function uniqueReferenceIds(
  input: Pick<ImageGenerateInput, 'referenceMediaId' | 'referenceMediaIds'>
): string[] {
  // 旧的单参考图字段与新 many 端口合并，保持旧项目可运行。
  return [...new Set([input.referenceMediaId, ...(input.referenceMediaIds ?? [])])].filter(
    (id): id is string => typeof id === 'string' && Boolean(id)
  )
}

/** 上游错误体归一化：中转站会返回 JSON 错误体甚至整页 HTML，节点上只该留下一句能行动的话。 */
async function errorTail(res: Response, context = ''): Promise<string> {
  const body = await res.text().catch(() => '')
  return describeUpstreamHttpError(res.status, body, context).message
}

export async function generateImageToAsset(
  input: ImageGenerateInput,
  signal?: AbortSignal
): Promise<MediaAsset> {
  return generationAdmission.image({ projectId: input.projectId, providerId: input.providerId, signal, diagnostics: input.diagnostics }, () => generateImageToAssetAfterAdmission(input, signal))
}

async function generateImageToAssetAfterAdmission(
  input: ImageGenerateInput,
  signal?: AbortSignal
): Promise<MediaAsset> {
  signal?.throwIfAborted()
  if (!input.prompt?.trim()) throw new GatewayError('INVALID_INPUT', '提示词不能为空')
  const provider = await requireProvider(input.providerId)
  signal?.throwIfAborted()
  const capabilities = imageCapabilitiesFor(isRelayImageBase(provider.baseURL) ? 'image-relay-999' : provider.specId, input.modelId, {
    hasReferences: Boolean(input.referenceMediaId || input.referenceMediaIds?.length),
    outputFormat: input.outputFormat
  })
  if (input.generation?.recoveryOnly &&
      !['toapis-task', 'dreamina-cli', 'vidu-cli'].includes(capabilities.driver))
    throw new GatewayError('TASK_OUTCOME_UNKNOWN', '当前图片模型没有可核验的原任务恢复入口，未重新提交')
  if (capabilities.referenceMode !== 'local-path' &&
      (input.outputFormat !== undefined || input.gifPreset !== undefined))
    throw new GatewayError('INVALID_INPUT', '当前图片模型不支持指定输出格式')
  const promptChars = Array.from(input.prompt.trim()).length
  if (capabilities.maxPromptChars && promptChars > capabilities.maxPromptChars) {
    throw new GatewayError(
      'INVALID_INPUT',
      `该模型提示词上限为 ${capabilities.maxPromptChars} 个字符，当前 ${promptChars} 个`
    )
  }
  // L03：请求边界事件由入口统一发射；远端接受/下载/入库等详细阶段由各驱动补充。
  const requestId = ensureRequestId(input.diagnostics)
  const diagnostics: GatewayDiagnosticsContext = { ...input.diagnostics, requestId }
  const startedAt = Date.now()
  const modelAttributes = {
    operation: 'image.generate',
    providerId: input.providerId,
    modelId: input.modelId
  }
  emitGatewayEvent('model.request.started', '生图请求开始', diagnostics, {
    attributes: modelAttributes
  })
  try {
    let asset: MediaAsset
    switch (capabilities.driver) {
      case 'relay-text-images': {
        if (!isRelayImageBase(provider.baseURL) || uniqueReferenceIds(input).length || input.resolution || input.background || input.aspectRatio || input.seed !== undefined) {
          throw new GatewayError('INVALID_INPUT', '此供应商仅支持无参考图的标准尺寸文生图')
        }
        const buf = await requestRelayPng({ model: input.modelId, prompt: input.prompt, size: input.size, apiKey: provider.apiKey, signal, fetcher: imageFetch })
        asset = await saveBufferAsset(input.projectId, buf, '.png', '文生图')
        break
      }
      case 'toapis-task':
        asset = await generateWithToapisTask(provider, input, capabilities, diagnostics, signal)
        break
      case 'openrouter-chat':
        asset = await generateWithOpenRouterChat(provider, input, capabilities, signal)
        break
      case 'dreamina-cli':
      case 'vidu-cli':
        asset = await generateWithImageCli(provider, input, capabilities, diagnostics, signal)
        break
      case 'custom-http':
        asset = await generateWithCustomHttp(provider, input, diagnostics, signal)
        break
      default:
        asset = await generateWithOpenAiImages(input, capabilities, diagnostics, signal)
    }
    emitGatewayEvent('model.request.completed', '生图请求完成', diagnostics, {
      status: 'success',
      durationMs: Date.now() - startedAt,
      attributes: { ...modelAttributes, mediaId: asset.id }
    })
    return asset
  } catch (error) {
    emitGatewayEvent('model.request.failed', '生图请求失败', diagnostics, {
      status: 'failed',
      durationMs: Date.now() - startedAt,
      error,
      privateValues: [input.prompt],
      attributes: modelAttributes
    })
    throw error
  }
}

// ── 驱动一：OpenAI Images 兼容（AI SDK；OpenAI 官方与自定义中转站） ─────────

async function generateWithOpenAiImages(
  input: ImageGenerateInput,
  capabilities: ImageCapabilities,
  diagnostics: GatewayDiagnosticsContext,
  signal?: AbortSignal
): Promise<MediaAsset> {
  const referenceIds = uniqueReferenceIds(input).slice(0, capabilities.maxReferenceImages)
  const referenceImages = await Promise.all(referenceIds.map(readReferenceMedia))
  // 供应商扩展参数只在能力表声明时提交，绝不静默猜测模型能力。
  const providerOptions: Record<string, string | number | boolean> = {}
  if (capabilities.forwardsAspectRatio && input.aspectRatio && input.aspectRatio !== 'auto') {
    providerOptions.aspectRatio = input.aspectRatio
  }
  if (capabilities.supportsQuality) providerOptions.quality = 'low'
  if (capabilities.resolutions.length > 0 && input.resolution) {
    providerOptions.resolution = input.resolution
  }
  return generateImageWithReference(
    input,
    referenceImages.map((m) => m.buf),
    Object.keys(providerOptions).length > 0 ? providerOptions : undefined,
    undefined,
    capabilities,
    diagnostics,
    signal
  )
}

const OPENAI_IMAGES_TIMEOUT_MS = 4 * 60_000

/** 同步生图等待上限：能力表可按供应商放宽（中转站 10 分钟），缺省 4 分钟。 */
function syncWaitTimeoutMs(capabilities?: ImageCapabilities): number {
  const declared = capabilities?.syncWaitTimeoutMs
  return typeof declared === 'number' && declared > 0 ? declared : OPENAI_IMAGES_TIMEOUT_MS
}

function imageResponseInterrupted(error: unknown): boolean {
  let cause = error
  for (let depth = 0; depth < 5 && cause && typeof cause === 'object'; depth += 1) {
    const info = cause as { code?: string; cause?: unknown }
    if (info.code === 'UND_ERR_SOCKET' || info.code === 'ECONNRESET') return true
    cause = info.cause
  }
  return false
}

/** The compatible SDK requires b64_json, but Images endpoints may return a URL. */
function compatibleImageResultUrl(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.message !== 'Invalid JSON response') return undefined
  const { statusCode, responseBody } = error as Error & { statusCode?: number; responseBody?: string }
  if (statusCode !== 200 || typeof responseBody !== 'string') return undefined
  try {
    const response = JSON.parse(responseBody)
    const result = response?.data?.[0]
    if (response?.error || !Array.isArray(response?.data) || typeof result?.url !== 'string') return undefined
    const url = new URL(result.url)
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) {
      return url.href
    }
  } catch {
    return undefined
  }
  return undefined
}

async function generateImageWithReference(
  input: Pick<ImageGenerateInput, 'projectId' | 'providerId' | 'modelId' | 'prompt' | 'size'>,
  referenceImages: readonly Buffer[] = [],
  providerOptions?: Record<string, string | number | boolean>,
  maskImage?: Buffer,
  capabilities?: ImageCapabilities,
  diagnostics?: GatewayDiagnosticsContext,
  signal?: AbortSignal,
  sourceFrame?: ImageFrame
): Promise<MediaAsset> {
  const prompt = input.prompt.trim()
  // P 图的存量配置里 size 可能存的是比例串（旧版把画幅镜像进 size），同步接口只接受像素尺寸。
  const pixelSize = /^\d+x\d+$/.test(input.size ?? '') ? input.size : undefined
  signal?.throwIfAborted()
  const model = await createImageModel(input.providerId, input.modelId)
  signal?.throwIfAborted()
  const waitTimeoutMs = syncWaitTimeoutMs(capabilities)
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), waitTimeoutMs)
  let images: Awaited<ReturnType<typeof generateImage>>['images']
  try {
    const result = await generateImage({
      model,
      abortSignal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      // POST may already have been accepted by the provider. Keep retry policy at the node boundary.
      maxRetries: 0,
      prompt:
        referenceImages.length > 0
          ? {
              text: prompt,
              images: [...referenceImages],
              ...(maskImage ? { mask: maskImage } : {})
            }
          : prompt,
      ...(pixelSize ? { size: pixelSize as `${number}x${number}` } : {}),
      ...(providerOptions && Object.keys(providerOptions).length > 0
        ? { providerOptions: { [input.providerId]: providerOptions } }
        : {})
    })
    images = result.images
  } catch (error) {
    if (controller.signal.aborted) {
      throw new GatewayError(
        'TIMEOUT',
        `生图等待超过 ${Math.round(waitTimeoutMs / 60_000)} 分钟，未收到完整图片响应。`
      )
    }
    if (imageResponseInterrupted(error)) {
      const status = (error as { statusCode?: number }).statusCode
      throw Object.assign(
        new GatewayError('IMAGE_RESPONSE_INTERRUPTED', '生图连接中断，未收到完整图片响应。'),
        { cause: error, status }
      )
    }
    const imageUrl = compatibleImageResultUrl(error)
    if (imageUrl) {
      return downloadImageAsAsset(input.projectId, imageUrl, prompt.slice(0, 24), {
        diagnostics,
        signal,
        sourceFrame
      })
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }
  if (!images?.length) throw new GatewayError('EMPTY_RESULT', '模型未返回图片')
  const img = images[0]
  const verified = await verifiedImage(Buffer.from(img.uint8Array), img.mediaType)
  const { buf, ext } = await fitImageToFrame(verified, sourceFrame)
  signal?.throwIfAborted()
  return saveBufferAsset(input.projectId, buf, ext, prompt.slice(0, 24))
}

// ── 驱动二：ToAPIS 异步任务（gpt-image-2） ─────────────────────────────────

const TOAPIS_POLL_INTERVAL_MS = 2_500
// 4K 任务可能排队数分钟；两张图片由执行器逐张提交，每张单独计时。
const TOAPIS_TIMEOUT_MS = 20 * 60_000
const IMAGE_DOWNLOAD_TIMEOUT_MS = 5 * 60_000
// 官方文档已确认任务查询为 GET /v1/images/generations/{task_id}；后两条只覆盖个别旧中转
// 部署的路径形态，仅在文档路径返回 404 时才会用到，命中结果按供应商缓存。
const TOAPIS_TASK_QUERY_PATHS = ['/images/generations/', '/images/tasks/', '/tasks/']
const toapisTaskQueryPathByProvider = new Map<string, string>()

function toapisNetworkError(phase: string, error: unknown): GatewayError {
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined
  const detail =
    cause instanceof Error
      ? `${cause.message}${'code' in cause ? ` (${String(cause.code)})` : ''}`
      : error instanceof Error
        ? error.message
        : String(error)
  log.error('toapis image network error', { phase, detail })
  return new GatewayError('UPSTREAM_ERROR', `TOAPIS ${phase}网络失败：${detail}`)
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

/** 上传本地参考图换公开 URL；失败必须给可操作错误，不允许静默丢弃参考图。 */
async function toapisUploadReference(
  provider: ProviderConfig,
  media: { buf: Buffer; mime: string },
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted()
  const form = new FormData()
  form.append(
    'file',
    new Blob([new Uint8Array(media.buf)], { type: media.mime }),
    `reference-${Date.now()}`
  )
  const base = provider.baseURL.replace(/\/+$/, '')
  const res = await imageFetch(`${base}/uploads/images`, {
    method: 'POST',
    headers: { ...provider.headers, Authorization: `Bearer ${provider.apiKey}` },
    body: form,
    signal: deadlineSignal(60_000, signal),
    redirect: 'error'
  }).catch((error: unknown) => {
    throw toapisNetworkError('参考图上传', error)
  })
  if (!res.ok) {
    throw Object.assign(
      new GatewayError('TOAPIS_UPLOAD_FAILED', await errorTail(res, '参考图上传失败')),
      { status: res.status }
    )
  }
  const json: unknown = await res.json().catch(() => null)
  const url = extractFirstImageValue(json, new Set())
  if (!url || url.startsWith('data:')) {
    throw new GatewayError('TOAPIS_UPLOAD_FAILED', '参考图上传完成但未返回可用的图片 URL')
  }
  return url
}

function toapisTaskErrorMessage(task: Record<string, unknown>): string {
  const err = task.error ?? (task.data as Record<string, unknown>)?.error
  if (typeof err === 'string' && err.trim()) return err.slice(0, 300)
  if (err && typeof err === 'object') {
    const msg =
      (err as Record<string, unknown>).message ||
      (err as Record<string, unknown>).msg ||
      (err as Record<string, unknown>).detail
    if (typeof msg === 'string' && msg.trim()) return msg.slice(0, 300)
  }
  const failReason =
    task.fail_reason ||
    task.failure_reason ||
    (task.data as Record<string, unknown>)?.fail_reason ||
    task.message ||
    task.msg
  if (typeof failReason === 'string' && failReason.trim()) return failReason.slice(0, 300)
  return `TOAPIS 生图任务失败（status=${String(task.status ?? (task.data as Record<string, unknown>)?.status ?? 'failed')}）`
}

async function pollToapisTask(
  provider: ProviderConfig,
  taskId: string,
  diag?: MediaDiag,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + TOAPIS_TIMEOUT_MS
  const base = provider.baseURL.replace(/\/+$/, '')
  const knownPath = toapisTaskQueryPathByProvider.get(provider.id) ?? null
  let pathResolved = knownPath !== null
  let lastNetworkError = ''
  // L03：轮询只记状态变化与周期汇总，不逐次记录相同结果。
  let lastEmittedState = ''
  let pollCount = 0
  let lastSummaryAt = Date.now()
  let transientErrors = 0
  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    await delay(TOAPIS_POLL_INTERVAL_MS)
    signal?.throwIfAborted()
    const candidates = knownPath ? [knownPath] : TOAPIS_TASK_QUERY_PATHS
    let notFoundCount = 0
    for (const path of candidates) {
      const res = await imageFetch(`${base}${path}${taskId}`, {
        headers: { ...provider.headers, Authorization: `Bearer ${provider.apiKey}` },
        signal: deadlineSignal(30_000, signal),
        redirect: 'error'
      }).catch((error: unknown) => {
        lastNetworkError = toapisNetworkError('任务查询', error).message
        return null
      })
      if (!res) {
        transientErrors += 1
        continue
      }
      if (res.status === 404) {
        notFoundCount += 1
        continue
      }
      if (!res.ok) {
        emitGatewayEvent('model.request.attempt_failed', '任务查询失败', diag?.diagnostics, {
          error: { code: 'UPSTREAM_ERROR', status: res.status },
          attributes: { operation: 'image.generate' }
        })
        throw new GatewayError('UPSTREAM_ERROR', await errorTail(res, 'TOAPIS 任务查询失败'))
      }
      const json: unknown = parseProtocolJson(await res.text())
      if (!json || typeof json !== 'object') {
        throw new GatewayError('EMPTY_RESULT', 'TOAPIS 任务查询返回了非结构化数据')
      }
      if (!pathResolved) {
        toapisTaskQueryPathByProvider.set(provider.id, path)
        pathResolved = true
      }
      const task = json as Record<string, unknown>
      assertMatchingId(task, taskId)
      if (task.data && !Array.isArray(task.data) && typeof task.data === 'object')
        assertMatchingId(task.data as Record<string, unknown>, taskId)
      assertImageResultTaskIds(task, taskId)
      const rawStatus = receiptState(task)

      pollCount += 1
      if (rawStatus && rawStatus !== lastEmittedState) {
        lastEmittedState = rawStatus
        emitGatewayEvent('task.state_changed', '远端任务状态变化', diag?.diagnostics, {
          upstreamTaskId: taskId,
          attributes: { state: rawStatus, operation: 'image.generate' }
        })
      }
      if (Date.now() - lastSummaryAt >= 30_000) {
        lastSummaryAt = Date.now()
        emitGatewayEvent('task.poll_summary', '远端任务轮询汇总', diag?.diagnostics, {
          upstreamTaskId: taskId,
          attributes: {
            state: rawStatus || 'unknown',
            pollCount,
            transientErrors,
            operation: 'image.generate'
          }
        })
      }

      const isCompleted =
        isComplete(rawStatus) || (!rawStatus && Boolean(extractFirstImageValue(task)))
      if (isCompleted) {
        emitGatewayEvent('task.completed', '远端任务完成', diag?.diagnostics, {
          upstreamTaskId: taskId,
          status: 'success',
          attributes: { state: rawStatus || 'completed', pollCount, operation: 'image.generate' }
        })
        return task
      }
      if (isFailure(rawStatus)) {
        if (!hasTerminalFailure(task))
          throw new GatewayError('TOAPIS_QUERY_UNKNOWN', '查询原单时收到异常响应，尚未确认任务失败')
        emitGatewayEvent('task.failed', '远端任务失败', diag?.diagnostics, {
          upstreamTaskId: taskId,
          status: 'failed',
          error: new GatewayError('UPSTREAM_FAILED', '远端生图任务失败'),
          attributes: { state: rawStatus, pollCount, operation: 'image.generate' }
        })
        throw new GatewayError('TOAPIS_TASK_FAILED', toapisTaskErrorMessage(task))
      }
      break
    }
    if (!pathResolved && notFoundCount === candidates.length) {
      throw new GatewayError(
        'UPSTREAM_ERROR',
        `TOAPIS 任务查询端点不可用（尝试过：${candidates.join('、')}）`
      )
    }
  }
  // 超时：远端任务是否最终完成未知，必须保留 taskId 线索，不得断言失败即未计费。
  emitGatewayEvent('task.failed', '远端任务轮询超时，远端结果未知', diag?.diagnostics, {
    upstreamTaskId: taskId,
    status: 'unknown',
    error: new GatewayError('TIMEOUT', 'TOAPIS 生图任务超时'),
    attributes: { state: 'unknown', pollCount, operation: 'image.generate' }
  })
  throw new GatewayError(
    'TIMEOUT',
    `TOAPIS 生图任务超时（20 分钟）${lastNetworkError ? `；最近一次请求：${lastNetworkError}` : ''}`
  )
}

interface MediaDiag {
  outputFormat?: ImageGenerateInput['outputFormat']
  gifPreset?: ImageGenerateInput['gifPreset']
  diagnostics?: GatewayDiagnosticsContext
  taskId?: string
  signal?: AbortSignal
  sourceFrame?: ImageFrame
}

async function downloadImageAsAsset(
  projectId: string,
  url: string,
  name: string,
  diag?: MediaDiag
): Promise<MediaAsset> {
  const mediaAttributes = { operation: 'image.generate' }
  emitGatewayEvent('media.download_started', '开始下载生成结果', diag?.diagnostics, {
    attributes: mediaAttributes
  })
  if (/^data:image\//i.test(url)) {
    let asset: MediaAsset
    try {
      const verified = await decodeImageDataUrl(url)
      assertImageOutput(verified, diag?.outputFormat, diag?.gifPreset)
      const output = await fitImageToFrame(verified, diag?.sourceFrame)
      diag?.signal?.throwIfAborted()
      asset = await saveBufferAsset(projectId, output.buf, output.ext, name)
    } catch (error) {
      emitGatewayEvent('media.persist_failed', '生成结果入库失败', diag?.diagnostics, {
        ...(diag?.taskId ? { upstreamTaskId: diag.taskId } : {}),
        error,
        attributes: mediaAttributes
      })
      throw error
    }
    emitGatewayEvent('media.persist_completed', '生成结果已入库', diag?.diagnostics, {
      ...(diag?.taskId ? { upstreamTaskId: diag.taskId } : {}),
      attributes: { ...mediaAttributes, mediaId: asset.id, mime: asset.mime }
    })
    return asset
  }
  let verified: Awaited<ReturnType<typeof verifiedImage>>
  try {
    const res = await imageFetch(url, {
      signal: deadlineSignal(IMAGE_DOWNLOAD_TIMEOUT_MS, diag?.signal)
    }).catch((error: unknown) => {
      diag?.signal?.throwIfAborted()
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new GatewayError('DOWNLOAD_FAILED', '生成图片下载超时')
      }
      throw new GatewayError('DOWNLOAD_FAILED', '生成图片下载连接失败')
    })
    if (!res.ok) {
      throw new GatewayError('DOWNLOAD_FAILED', `生成图片下载失败：HTTP ${res.status}`)
    }
    verified = await verifiedImage(
      await boundedBytes(res),
      res.headers.get('content-type') ?? undefined
    )
    assertImageOutput(verified, diag?.outputFormat, diag?.gifPreset)
    diag?.signal?.throwIfAborted()
  } catch (error) {
    emitGatewayEvent('media.download_failed', '生成结果下载失败', diag?.diagnostics, {
      ...(diag?.taskId ? { upstreamTaskId: diag.taskId } : {}),
      error,
      attributes: mediaAttributes
    })
    throw error
  }
  emitGatewayEvent('media.download_completed', '生成结果下载完成', diag?.diagnostics, {
    ...(diag?.taskId ? { upstreamTaskId: diag.taskId } : {}),
    attributes: { ...mediaAttributes, byteSize: verified.buf.length, mime: verified.mime }
  })
  emitGatewayEvent('media.persist_started', '开始写入媒体库', diag?.diagnostics, {
    ...(diag?.taskId ? { upstreamTaskId: diag.taskId } : {}),
    attributes: { ...mediaAttributes, mime: verified.mime }
  })
  try {
    const output = await fitImageToFrame(verified, diag?.sourceFrame)
    diag?.signal?.throwIfAborted()
    const asset = await saveBufferAsset(projectId, output.buf, output.ext, name)
    emitGatewayEvent('media.persist_completed', '生成结果已入库', diag?.diagnostics, {
      ...(diag?.taskId ? { upstreamTaskId: diag.taskId } : {}),
      attributes: { ...mediaAttributes, mediaId: asset.id, mime: asset.mime }
    })
    return asset
  } catch (error) {
    emitGatewayEvent('media.persist_failed', '生成结果入库失败', diag?.diagnostics, {
      ...(diag?.taskId ? { upstreamTaskId: diag.taskId } : {}),
      error,
      attributes: mediaAttributes
    })
    throw error
  }
}

async function generateWithCustomHttp(
  provider: ProviderConfig,
  input: ImageGenerateInput,
  diagnostics: GatewayDiagnosticsContext,
  signal?: AbortSignal
): Promise<MediaAsset> {
  const declaration = provider.customHttp
  if (!declaration || customHttpConfigIssues(declaration).length > 0)
    throw new GatewayError('UNSUPPORTED_PROTOCOL_FEATURE', '自定义 HTTP 声明缺失或无效，请重新保存并验证该连接')
  const mediaAttributes = { operation: 'image.generate' }
  return withGenerationReceipt('image.generate', input, provider, async (journal) => {
    try {
      const result = await executeCustomHttpImage({
        declaration,
        baseUrl: provider.baseURL,
        apiKey: provider.apiKey,
        ...(provider.headers ? { headers: provider.headers } : {}),
        modelId: input.modelId,
        prompt: input.prompt,
        ...(input.size ? { size: input.size } : {}),
        ...(input.aspectRatio ? { aspectRatio: input.aspectRatio } : {}),
        ...(signal ? { signal } : {}),
        ...(journal?.original?.taskId ? { originalTaskId: journal.original.taskId } : {}),
        hooks: {
          reserve: () => journal?.reserve(),
          accepted: (taskId) => journal?.accepted({ taskId }),
          rejected: () => journal?.rejected(),
          onTaskAccepted: (taskId) => {
            emitGatewayEvent('model.request.accepted', '远端已接受自定义 HTTP 生图任务', diagnostics, {
              upstreamTaskId: taskId,
              attributes: {
                operation: 'image.generate',
                providerId: input.providerId,
                modelId: input.modelId
              }
            })
          },
          onDownloadStarted: () => {
            emitGatewayEvent('media.download_started', '开始下载自定义 HTTP 图片结果', diagnostics, {
              attributes: mediaAttributes
            })
          },
          onDownloadCompleted: (bytes, mime) => {
            emitGatewayEvent('media.download_completed', '自定义 HTTP 图片结果下载完成', diagnostics, {
              attributes: { ...mediaAttributes, byteSize: bytes, mime }
            })
          },
          onDownloadFailed: (error) => {
            emitGatewayEvent('media.download_failed', '自定义 HTTP 图片结果下载失败', diagnostics, {
              error,
              attributes: mediaAttributes
            })
          }
        }
      })
      signal?.throwIfAborted()
      emitGatewayEvent('media.persist_started', '开始写入媒体库', diagnostics, {
        ...(result.remoteTaskId ? { upstreamTaskId: result.remoteTaskId } : {}),
        attributes: { ...mediaAttributes, mime: result.mime }
      })
      try {
        const asset = await saveBufferAsset(input.projectId, result.buf, result.ext, input.prompt.trim().slice(0, 24))
        emitGatewayEvent('media.persist_completed', '自定义 HTTP 生成结果已入库', diagnostics, {
          ...(result.remoteTaskId ? { upstreamTaskId: result.remoteTaskId } : {}),
          attributes: { ...mediaAttributes, mediaId: asset.id, mime: asset.mime }
        })
        return asset
      } catch (error) {
        emitGatewayEvent('media.persist_failed', '自定义 HTTP 生成结果入库失败', diagnostics, {
          ...(result.remoteTaskId ? { upstreamTaskId: result.remoteTaskId } : {}),
          error,
          attributes: mediaAttributes
        })
        throw error
      }
    } catch (error) {
      emitGatewayEvent('model.request.attempt_failed', '自定义 HTTP 生图请求失败', diagnostics, {
        error,
        privateValues: [input.prompt, provider.apiKey],
        attributes: {
          operation: 'image.generate',
          providerId: input.providerId,
          modelId: input.modelId
        }
      })
      throw error
    }
  })
}

async function generateWithToapisTask(
  provider: ProviderConfig,
  input: ImageGenerateInput,
  capabilities: ImageCapabilities,
  diagnostics?: GatewayDiagnosticsContext,
  signal?: AbortSignal
): Promise<MediaAsset> {
  const prompt = input.prompt.trim()
  return withGenerationReceipt('image.generate', input, provider, async (journal) => {
    if (journal?.original?.taskId)
      return retrieveToapisResult(
        provider,
        input,
        journal.original.taskId,
        journal,
        diagnostics,
        signal
      )
    const referenceIds = uniqueReferenceIds(input).slice(0, capabilities.maxReferenceImages)
    const referenceMedia = await Promise.all(referenceIds.map(readReferenceMedia))
    const referenceUrls: string[] = []
    for (const media of referenceMedia) {
      referenceUrls.push(await toapisUploadReference(provider, media, signal))
    }

    // 提交体只带文档化字段：size 为比例串，resolution 与 background 由能力表放行才发送。
    const body: Record<string, unknown> = {
      model: input.modelId,
      prompt,
      n: 1,
      response_format: 'url'
    }
    if (input.size && input.size !== 'auto') body.size = input.size
    if (capabilities.resolutions.length > 0 && input.resolution) body.resolution = input.resolution
    // VIP defaults to medium upstream; quality is deliberately fixed to low, independent of 4K size.
    if (input.modelId === 'gpt-image-2-vip' || input.modelId === 'gpt-image-2-official') {
      body.quality = 'low'
    }
    if (capabilities.supportsTransparentBackground && input.background === 'transparent')
      body.background = 'transparent'
    if (referenceUrls.length > 0) body.reference_images = referenceUrls
    return submitToapis(provider, input, body, referenceUrls, journal, diagnostics, signal)
  })
}

async function submitToapis(
  provider: ProviderConfig,
  input: ImageGenerateInput | ImageEditInput,
  body: Record<string, unknown>,
  referenceUrls: string[],
  journal?: GenerationJournal,
  diagnostics?: GatewayDiagnosticsContext,
  signal?: AbortSignal,
  sourceFrame?: ImageFrame
): Promise<MediaAsset> {
  const base = provider.baseURL.replace(/\/+$/, '')
  signal?.throwIfAborted()
  journal?.reserve()
  const res = await imageFetch(base + '/images/generations', {
    method: 'POST',
    headers: {
      ...provider.headers,
      Authorization: 'Bearer ' + provider.apiKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body),
    signal: deadlineSignal(60_000, signal),
    redirect: 'error'
  }).catch((error: unknown) => {
    throw toapisNetworkError('生图提交', error)
  })
  if (!res.ok) {
    if ([401, 403, 429].includes(res.status)) journal?.rejected()
    emitGatewayEvent('model.request.attempt_failed', '生图提交失败', diagnostics, {
      error: { code: 'UPSTREAM_ERROR', status: res.status },
      attributes: { operation: 'image.generate' }
    })
    throw new GatewayError('UPSTREAM_ERROR', await errorTail(res, 'TOAPIS 生图提交失败'))
  }
  const task = parseProtocolJson(await res.text())
  const state = receiptState(task)
  if (isFailure(state)) {
    if (!hasTerminalFailure(task)) {
      const unknownId = receiptId(task)
      if (unknownId)
        journal?.accepted({ taskId: unknownId, referenceHashes: referenceUrls.map(digest) })
      throw new GatewayError('TOAPIS_SUBMIT_UNKNOWN', '提交响应异常，尚未确认任务是否受理')
    }
    journal?.rejected()
    throw new GatewayError('TOAPIS_TASK_FAILED', toapisTaskErrorMessage(task))
  }
  const taskId = receiptId(task)
  if (taskId) {
    journal?.accepted({ taskId, referenceHashes: referenceUrls.map(digest) })
    emitGatewayEvent('model.request.accepted', '远端已接受生图任务', diagnostics, {
      upstreamTaskId: taskId,
      attributes: {
        operation: 'image.generate',
        providerId: input.providerId,
        modelId: input.modelId
      }
    })
  }
  if (taskId && isComplete(state)) assertImageResultTaskIds(task, taskId)
  // A queued receipt may contain status_url and echoed inputs; it is not an image result.
  const immediate =
    isComplete(state) || (!state && !taskId)
      ? extractFirstImageValue(task, new Set(referenceUrls))
      : null
  if (immediate)
    return downloadImageAsAsset(input.projectId, immediate, input.prompt.trim().slice(0, 24), {
      diagnostics,
      signal,
      sourceFrame
    })
  if (!taskId) throw new GatewayError('EMPTY_RESULT', 'TOAPIS 未返回有效的任务 ID 或图片结果')
  return retrieveToapisResult(provider, input, taskId, journal, diagnostics, signal, referenceUrls, sourceFrame)
}

async function retrieveToapisResult(
  provider: ProviderConfig,
  input: ImageGenerateInput | ImageEditInput,
  taskId: string,
  journal?: GenerationJournal,
  diagnostics?: GatewayDiagnosticsContext,
  signal?: AbortSignal,
  referenceUrls: string[] = [],
  sourceFrame?: ImageFrame
): Promise<MediaAsset> {
  const finished = await pollToapisTask(provider, taskId, { diagnostics, taskId }, signal).catch(
    (error) => {
      if (error instanceof GatewayError && error.code === 'TOAPIS_TASK_FAILED') journal?.rejected()
      throw error
    }
  )
  const imageUrl = extractFirstImageValue(finished, new Set(referenceUrls))
  if (!imageUrl || journal?.original?.referenceHashes?.includes(digest(imageUrl)))
    throw new GatewayError('EMPTY_RESULT', 'TOAPIS 任务完成但未返回图片')
  return downloadImageAsAsset(input.projectId, imageUrl, input.prompt.trim().slice(0, 24), {
    diagnostics,
    taskId,
    signal,
    sourceFrame
  })
}

// ── 驱动三：OpenRouter chat 生图（modalities: ['image', 'text']） ──────────

interface OpenRouterImagePart {
  type?: unknown
  image_url?: { url?: unknown } | unknown
  url?: unknown
}

/**
 * Both CLI drivers use the existing batch journal: reserve immediately before
 * submission, durably save the ID, and never resubmit an ambiguous request.
 * Reconciliation does not need a second authorization to upload reference files.
 */
async function generateWithImageCli(
  provider: ProviderConfig,
  input: ImageGenerateInput | ImageEditInput,
  capabilities: ImageCapabilities,
  diagnostics?: GatewayDiagnosticsContext,
  signal?: AbortSignal,
  editReferences?: readonly Buffer[],
  framing?: ImageEditFraming
): Promise<MediaAsset> {
  const edit = 'sourceMediaId' in input
  const operation = edit ? 'image.edit' : 'image.generate'
  const vidu = provider.specId === 'vidu'
  const settings = edit ? input.config : input
  if (!edit && (input.seed !== undefined || input.background !== undefined))
    throw new GatewayError('INVALID_INPUT', '所选 CLI 不支持指定种子或透明背景')
  if (!edit && (input.referenceMediaIds !== undefined &&
      (!Array.isArray(input.referenceMediaIds) || input.referenceMediaIds.some(
        (id) => typeof id !== 'string' || !id.trim())) ||
      input.referenceMediaId !== undefined &&
        (typeof input.referenceMediaId !== 'string' || !input.referenceMediaId.trim())))
    throw new GatewayError('INVALID_INPUT', '无效的参考图片标识')
  const ids = edit ? [] : uniqueReferenceIds(input)
  const refCount = edit ? editReferences?.length ?? 0 : ids.length
  if (edit && !refCount) throw new GatewayError('INVALID_INPUT', '图片修改需要有效的原图')
  const ratio = settings.aspectRatio && settings.aspectRatio !== 'auto'
    ? settings.aspectRatio
    : input.size && input.size !== 'auto' ? input.size : framing?.ratio
  const prompt = framing?.prompt ?? input.prompt.trim()
  if (!edit && ratio && input.size && input.size !== 'auto' && input.size !== ratio)
    throw new GatewayError('INVALID_INPUT', '图片画幅和尺寸参数不一致')
  const issues = imageCapabilityIssues(capabilities, {
    prompt,
    resolution: settings.resolution,
    aspectRatio: ratio,
    referenceImageCount: refCount,
    outputFormat: settings.outputFormat,
    gifPreset: settings.gifPreset
  })
  if (issues.length) throw new GatewayError('INVALID_INPUT', issues.join('；'))
  const authorize = (p: ProviderConfig): void => {
    requireVerifiedCliOperation(p, input.modelId, operation)
    if (!edit && refCount) requireVerifiedCliOperation(p, input.modelId, 'image.edit')
  }
  return withGenerationReceipt(operation, input, provider, async (journal) => {
    const original = journal?.original?.taskId
    if (journal?.original && !original)
      throw new GatewayError('TASK_OUTCOME_UNKNOWN', '原单号不可用，未重复提交')
    if (!original) authorize(provider)
    const beforeSend = async (): Promise<void> => {
      const current = await requireProvider(input.providerId)
      if (current.id !== provider.id ||
          generationConnectionDigest(current) !== generationConnectionDigest(provider))
        throw new GatewayError('PROVIDER_DRIFTED', '供应商连接已变更，未提交图片，请重新确认配置')
      authorize(current)
      signal?.throwIfAborted()
      journal?.reserve()
    }
    const onAccepted = (taskId: string): void => {
      journal?.accepted({ taskId })
      emitGatewayEvent('model.request.accepted', '远端已接受图片任务', diagnostics, {
        upstreamTaskId: taskId,
        attributes: { operation, providerId: input.providerId, modelId: input.modelId }
      })
    }
    const onRejected = (): void => journal?.rejected()
    let directory: string | undefined
    try {
      const referencePaths: string[] = []
      if (!original && editReferences) {
        directory = await mkdtemp(join(tmpdir(), 'canvas-cli-edit-'))
        for (const [index, bytes] of editReferences.entries()) {
          const ext = bytes[0] === 0xff && bytes[1] === 0xd8 ? 'jpg'
            : bytes.subarray(0, 4).toString('ascii') === 'RIFF' ? 'webp'
            : bytes.subarray(0, 3).toString('ascii') === 'GIF' ? 'gif' : 'png'
          const path = join(directory, `reference-${index}.${ext}`)
          await writeFile(path, bytes)
          referencePaths.push(path)
        }
      } else if (!original) {
        for (const id of ids)
          referencePaths.push(vidu
            ? viduMediaPath(id, 'image', input.projectId)
            : dreaminaMediaPath(id, '参考图', input.projectId, 'image'))
      }
      const args = {
        modelId: input.modelId,
        prompt,
        ...(ratio ? { ratio } : {}),
        resolution: settings.resolution ?? capabilities.defaultResolution!,
        referencePaths
      }
      const imageUrl = vidu
        ? await generateImageWithVidu(provider, {
            ...args, outputFormat: settings.outputFormat, gifPreset: settings.gifPreset
          }, signal, onAccepted, original, beforeSend, onRejected)
        : await generateImageWithDreamina(args, signal, onAccepted, original,
            beforeSend, onRejected, provider.dreaminaAccountFingerprint)
      signal?.throwIfAborted()
      const name = (vidu ? 'Vidu' : '即梦') + (edit ? '修改图片' : '生成图片')
      return await downloadImageAsAsset(input.projectId, imageUrl, name, {
        diagnostics, signal, taskId: original,
        sourceFrame: framing?.sourceFrame,
        outputFormat: settings.outputFormat ?? (vidu && isViduImage26(input.modelId) ? 'png' : undefined),
        gifPreset: settings.gifPreset
      })
    } catch (error) {
      if (edit && error instanceof GatewayError && error.code === 'DREAMINA_CLI_FAILED')
        throw new GatewayError(error.code, '即梦图片修改失败，请检查参考图片和模型后重试。')
      throw error
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    }
  })
}

async function generateWithOpenRouterChat(
  provider: ProviderConfig,
  input: ImageGenerateInput,
  capabilities: ImageCapabilities,
  signal?: AbortSignal
): Promise<MediaAsset> {
  const prompt = input.prompt.trim()
  const referenceIds = uniqueReferenceIds(input).slice(0, capabilities.maxReferenceImages)
  const content: Array<Record<string, unknown>> = [{ type: 'text', text: prompt }]
  for (const id of referenceIds) {
    const media = await readReferenceMedia(id)
    content.push({
      type: 'image_url',
      image_url: { url: `data:${media.mime};base64,${media.buf.toString('base64')}` }
    })
  }

  signal?.throwIfAborted()
  const res = await imageFetch(`${provider.baseURL}/chat/completions`, {
    method: 'POST',
    headers: {
      ...provider.headers,
      Authorization: `Bearer ${provider.apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: input.modelId,
      modalities: ['image', 'text'],
      messages: [{ role: 'user', content }]
    }),
    signal: deadlineSignal(180_000, signal),
    redirect: 'error'
  })
  if (!res.ok) {
    throw new GatewayError('UPSTREAM_ERROR', await errorTail(res, 'OpenRouter 生图失败'))
  }
  const json: unknown = await res.json().catch(() => null)
  const message = (
    json as { choices?: Array<{ message?: { images?: OpenRouterImagePart[] } }> } | null
  )?.choices?.[0]?.message
  const imageUrl = extractFirstImageValue(message?.images ?? null, new Set())
  if (!imageUrl) throw new GatewayError('EMPTY_RESULT', '模型未返回图片')
  return downloadImageAsAsset(input.projectId, imageUrl, prompt.slice(0, 24), { signal })
}

// ── 图片修改（P图节点）：保持 OpenAI Images 兼容提交，原始图片不被覆写 ──────

/** 图片修改会同时携带原图和标注参考图，原始图片不会被覆写。 */
export async function generateImageEditToAsset(
  input: ImageEditInput,
  referenceImages: readonly Buffer[],
  maskImage?: Buffer,
  signal?: AbortSignal,
  sourceFrame?: ImageFrame
): Promise<MediaAsset> {
  return generationAdmission.run({ projectId: input.projectId, providerId: input.providerId, signal }, () =>
    generateImageEditToAssetAfterAdmission(input, referenceImages, maskImage, signal, sourceFrame))
}

async function generateImageEditToAssetAfterAdmission(
  input: ImageEditInput,
  referenceImages: readonly Buffer[],
  maskImage?: Buffer,
  signal?: AbortSignal,
  sourceFrame?: ImageFrame
): Promise<MediaAsset> {
  if (input.generation?.recoveryOnly)
    throw new GatewayError('TASK_OUTCOME_UNKNOWN', '原生图任务恢复不允许发起图片编辑请求')
  const prompt = input.prompt?.trim() ?? ''
  if (!prompt) throw new GatewayError('INVALID_INPUT', '修改说明不能为空')
  if (Array.from(prompt).length > 8000) throw new GatewayError('INVALID_INPUT', '修改说明超过 8000 字')
  if (input.size && !IMAGE_EDIT_SIZES.includes(input.size as (typeof IMAGE_EDIT_SIZES)[number])) {
    throw new GatewayError('INVALID_INPUT', '图片修改尺寸不受支持')
  }
  const provider = await requireProvider(input.providerId)
  const capabilities = imageCapabilitiesFor(isRelayImageBase(provider.baseURL) ? 'image-relay-999' : provider.specId, input.modelId, {
    hasReferences: true, outputFormat: input.config.outputFormat
  })
  if (capabilities.driver === 'relay-text-images') throw new GatewayError('INVALID_INPUT', '该连接不提供图片编辑或参考图')
  const autoFrame = sourceFrame && (!input.size || input.size === 'auto') &&
    (!input.config.aspectRatio || input.config.aspectRatio === 'auto') && input.config.outputFormat !== 'gif'
    ? sourceFrame : undefined
  const framingNote = '保留第一张原图的画幅比例、取景、主体位置和大小。按修改要求编辑所指定的内容，其余构图保持原样。'
  const promptWithFraming = `${framingNote}\n\n${prompt}`
  const framing: ImageEditFraming | undefined = autoFrame ? {
    sourceFrame: autoFrame,
    ratio: closestImageAspectRatio(capabilities.ratios, autoFrame.width / autoFrame.height),
    prompt: Array.from(promptWithFraming).length <= 8000 ? promptWithFraming : prompt
  } : undefined
  if (capabilities.referenceMode === 'local-path')
    return generateWithImageCli(provider, input, capabilities, undefined, signal, referenceImages, framing)
  if (input.config.outputFormat !== undefined || input.config.gifPreset !== undefined)
    throw new GatewayError('INVALID_INPUT', '当前图片编辑模型不支持指定输出格式')

  if (input.config.resolution === '1.5k' && !capabilities.resolutions.includes('1.5k'))
    throw new GatewayError('INVALID_INPUT', '当前图片编辑模型不支持 1.5k 分辨率')
  if (capabilities.driver === 'toapis-task') {
    return withGenerationReceipt('image.edit', input, provider, async (journal) => {
      if (journal?.original?.taskId)
        return retrieveToapisResult(provider, input, journal.original.taskId, journal, undefined, signal, [], autoFrame)
      const referenceUrls: string[] = []
      for (const buf of referenceImages) {
        referenceUrls.push(await toapisUploadReference(provider, { buf, mime: 'image/png' }, signal))
      }
      const size =
        input.config?.aspectRatio && input.config.aspectRatio !== 'auto'
          ? input.config.aspectRatio
          : input.size && input.size !== 'auto'
            ? input.size
            : framing?.ratio

      const body: Record<string, unknown> = {
        model: input.modelId,
        prompt: framing?.prompt ?? prompt,
        n: 1,
        response_format: 'url'
      }
      if (size) body.size = size
      if (capabilities.resolutions.length > 0 && input.config?.resolution) {
        body.resolution = input.config.resolution
      }
      if (input.modelId === 'gpt-image-2-vip' || input.modelId === 'gpt-image-2-official') {
        body.quality = 'low'
      }
      if (referenceUrls.length > 0) body.reference_images = referenceUrls
      return submitToapis(provider, input, body, referenceUrls, journal, undefined, signal, autoFrame)
    })
  }

  // 非 TOAPIS 通道：遮罩与画幅都要真正写进请求，否则节点上就不该出现这两个控件。
  const providerOptions: Record<string, string | number | boolean> = {}
  const ratio = framing?.ratio ?? input.config.aspectRatio
  if (capabilities.forwardsAspectRatio && ratio && ratio !== 'auto') {
    providerOptions.aspectRatio = ratio
  }
  const pixelSize = framing && !capabilities.forwardsAspectRatio
    ? capabilities.sizeOptions.find((option) => option.ratio === framing.ratio)?.value
    : undefined
  const diagnostics = { projectId: input.projectId, requestId: ensureRequestId(undefined) }
  const attributes = {
    operation: 'image.edit',
    providerId: input.providerId,
    modelId: input.modelId
  }
  const started = Date.now()
  emitGatewayEvent('model.request.started', '图片修改请求开始', diagnostics, { attributes })
  try {
    const asset = await generateImageWithReference(
      { ...input, prompt: framing?.prompt ?? prompt, size: pixelSize ?? input.size },
      referenceImages,
      Object.keys(providerOptions).length > 0 ? providerOptions : undefined,
      maskImage,
      capabilities,
      diagnostics,
      signal,
      autoFrame
    )
    emitGatewayEvent('model.request.completed', '图片修改请求完成', diagnostics, {
      status: 'success',
      durationMs: Date.now() - started,
      attributes: { ...attributes, mediaId: asset.id }
    })
    return asset
  } catch (error) {
    emitGatewayEvent('model.request.failed', '图片修改请求失败', diagnostics, {
      status: 'failed',
      durationMs: Date.now() - started,
      error,
      privateValues: [prompt],
      attributes
    })
    throw error
  }
}

/**
 * C1：只查询原供应商图片任务并取回已生成产物，绝不重新提交生图。
 * 只接受原回执 taskId；连接漂移、缺号或端点不可判定时返回 blocked/pending。
 */
export async function recoverToapisImageTask(
  gatewayTaskId: string,
  projectId: string
): Promise<GatewayRecoveryResult> {
  const row = getDb()
    .prepare(
      "SELECT * FROM tasks WHERE id=? AND project_id=? AND kind IN ('image.generate','image.edit')"
    )
    .get(gatewayTaskId, projectId) as
    | {
        id: string
        provider_id: string
        status: string
        input: string | null
        output: string | null
      }
    | undefined
  if (!row) return { status: 'blocked', errorCode: 'GATEWAY_TASK_NOT_FOUND' }
  if (row.status === 'success' && row.output) {
    try {
      const mediaId = (JSON.parse(row.output) as { mediaId?: string }).mediaId
      if (mediaId && getMediaAsset(mediaId)) return { status: 'succeeded', mediaId }
      return { status: 'blocked', errorCode: 'MEDIA_NOT_FOUND' }
    } catch {
      return { status: 'blocked', errorCode: 'MEDIA_NOT_FOUND' }
    }
  }
  let saved: { connection?: string; receipt?: { taskId?: string; referenceHashes?: string[] } }
  try {
    saved = JSON.parse(row.input ?? '{}') as typeof saved
  } catch {
    return { status: 'blocked', errorCode: 'GATEWAY_TASK_INVALID' }
  }
  const remoteTaskId = saved.receipt?.taskId
  if (!remoteTaskId) return { status: 'blocked', errorCode: 'PROVIDER_TASK_REF_MISSING' }
  const provider = await getProvider(row.provider_id)
  if (!provider) return { status: 'blocked', errorCode: 'PROVIDER_NOT_FOUND' }
  if (provider.specId !== 'toapis')
    return { status: 'blocked', errorCode: 'UNSUPPORTED_RECOVERY_KIND' }
  if (!saved.connection || generationConnectionDigest(provider) !== saved.connection)
    return { status: 'blocked', errorCode: 'PROVIDER_DRIFTED' }
  const base = provider.baseURL.replace(/\/+$/, '')
  const knownPath = toapisTaskQueryPathByProvider.get(provider.id) ?? null
  const candidates = knownPath ? [knownPath] : TOAPIS_TASK_QUERY_PATHS
  let task: Record<string, unknown> | null = null
  let notFound = 0
  for (const path of candidates) {
    let res: Response
    try {
      res = await imageFetch(`${base}${path}${remoteTaskId}`, {
        headers: { ...provider.headers, Authorization: `Bearer ${provider.apiKey}` },
        signal: AbortSignal.timeout(30_000),
        redirect: 'error'
      })
    } catch {
      return { status: 'pending' }
    }
    if (res.status === 404) {
      notFound += 1
      continue
    }
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) return { status: 'blocked', errorCode: 'UPSTREAM_AUTH' }
      if (res.status === 429 || res.status >= 500) return { status: 'pending' }
      return { status: 'blocked', errorCode: 'UPSTREAM_ERROR' }
    }
    const json: unknown = parseProtocolJson(await res.text())
    if (!json || typeof json !== 'object') return { status: 'blocked', errorCode: 'EMPTY_RESULT' }
    const candidate = json as Record<string, unknown>
    try {
      assertMatchingId(candidate, remoteTaskId)
      if (candidate.data && !Array.isArray(candidate.data) && typeof candidate.data === 'object')
        assertMatchingId(candidate.data as Record<string, unknown>, remoteTaskId)
    } catch {
      return { status: 'blocked', errorCode: 'PROVIDER_TASK_MISMATCH' }
    }
    if (!knownPath) toapisTaskQueryPathByProvider.set(provider.id, path)
    task = candidate
    break
  }
  if (!task) {
    if (notFound === candidates.length) return { status: 'blocked', errorCode: 'PROVIDER_TASK_NOT_FOUND' }
    return { status: 'pending' }
  }
  const rawStatus = receiptState(task)
  const imageUrl = extractFirstImageValue(task, new Set(saved.receipt?.referenceHashes ?? []))
  const completed = isComplete(rawStatus) || (!rawStatus && Boolean(imageUrl))
  if (!completed) {
    if (isFailure(rawStatus)) {
      if (!hasTerminalFailure(task)) return { status: 'pending' }
      getDb()
        .prepare("UPDATE tasks SET status='failed',error=?,updated_at=? WHERE id=?")
        .run('TOAPIS_TASK_FAILED', Date.now(), row.id)
      return { status: 'failed', errorCode: 'TOAPIS_TASK_FAILED' }
    }
    return { status: 'pending' }
  }
  if (!imageUrl) return { status: 'failed', errorCode: 'EMPTY_RESULT' }
  try {
    const asset = await downloadImageAsAsset(projectId, imageUrl, '恢复产物', {
      taskId: remoteTaskId,
      signal: AbortSignal.timeout(90_000)
    })
    getDb()
      .prepare("UPDATE tasks SET status='success',output=?,error=NULL,updated_at=? WHERE id=?")
      .run(JSON.stringify({ mediaId: asset.id }), Date.now(), row.id)
    return { status: 'succeeded', mediaId: asset.id }
  } catch (error) {
    const code = error instanceof GatewayError ? error.code : 'UPSTREAM_ERROR'
    if (code === 'EMPTY_RESULT' || code === 'INVALID_INPUT' || code === 'INVALID_RESPONSE')
      return { status: 'failed', errorCode: code }
    return { status: 'pending' }
  }
}
