// 节点执行器共享工具（从 renderer/engine/executors/shared.ts 移入共享层）
//
// 关键变化：waitForChat / waitForVideo 通过参数注入 GatewayClient 和定时器，
// 不再直接访问 window.api 和 window.setInterval。
import type { ChatMessage, ProviderSummary, VideoGenerationMode, VideoGenParams } from '../types'
import type { GatewayClient } from './gateway-client'
import { ChatRetryFact } from './retry'
import { computeInputFingerprint, stableInputJson } from './input-fingerprint'
import { videoParamsShapeIssue } from '../video-capabilities'
import { modelsByModality, type ModelOption } from './models'
import type { CancelSignal } from './executor-types'

/** 把可能为 JSON 对象的文本解析为对象；非对象 / 解析失败返回 null。 */
export function parseJsonObj(text: string): Record<string, unknown> | null {
  if (!text) return null
  try {
    const value = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export interface ShotShape {
  id: string
  scene: string
  dialogue: string
  duration: string
  [key: string]: unknown
}

/** 把任意镜头值归一化成带稳定字段的分镜对象；缺字段补空，缺 id 的既有行以内容确定镜号，重复行需显式镜号。 */
export function normalizeShot(value: unknown): ShotShape {
  const shot = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  return {
    ...shot,
    id: typeof shot.id === 'string' ? shot.id :
      'auto-' + computeInputFingerprint({ contractVersion: 1, config: '{}', text: stableInputJson(shot), sources: [] }).slice(3),
    scene: typeof shot.scene === 'string' ? shot.scene : typeof shot.action === 'string' ? shot.action : '',
    dialogue: typeof shot.dialogue === 'string' ? shot.dialogue : '',
    duration: typeof shot.duration === 'string' ? shot.duration : typeof shot.durationMs === 'number' && Number.isFinite(shot.durationMs) ? (shot.durationMs / 1000) + 's' : ''
  }
}

/** 从模型返回的文本中尽力提取一个分镜数组；支持纯 JSON 数组或含前后文字的片段。 */
export function extractShots(raw: string): ShotShape[] | null {
  const trimmed = raw.trim()
  const candidates = [trimmed]
  const start = trimmed.indexOf('[')
  const end = trimmed.lastIndexOf(']')
  if (start >= 0 && end > start) candidates.push(trimmed.slice(start, end + 1))
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate)
      if (Array.isArray(value)) return value.map(normalizeShot)
    } catch {
      // 尝试下一个候选 JSON 块。
    }
  }
  return null
}

/** 分镜板的完整数据结构：镜头列表，外加可选的整板生图模型键。 */
export interface StoryboardData {
  shots: ShotShape[]
  imageModelKey?: string
  boards?: Array<{ id: string; layout: '2x2'; orientation: 'landscape'; slots: (string | null)[] }>
  /** JSON 字段键 → 表格列标题；不改变镜头字段或下游取值。 */
  titles?: Record<string, string>
}

/**
 * 分镜 JSON 的唯一解析出口——执行器取数与分镜板卡片渲染必须共用它。
 *
 * 卡片若自己写一份解析，就会漏掉 normalizeShot 保留下来的未知字段（剧本产出的
 * sound、批量生图模板用到的 camera），导致「卡片看得到、下游拿不到」的静默丢数据。
 * 输入既可以是镜头数组，也可以是 { shots: [...] } 对象；两者都解析不出来返回 null。
 */
export function parseStoryboardData(value: unknown): StoryboardData | null {
  const raw = Array.isArray(value)
    ? { shots: value }
    : typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : null
  if (!raw || !Array.isArray(raw.shots)) return null
  const shots = raw.shots.map(normalizeShot)
  // Board membership is a review layout, not generation scope. Recompute slots after row reorder.
  const inputBoards = raw.boards
  const boards = Array.isArray(inputBoards) ? Array.from({ length: Math.ceil(shots.length / 4) }, (_, i) => ({
    id: typeof inputBoards[i]?.id === 'string' ? inputBoards[i].id : 'board-' + (i + 1),
    layout: '2x2' as const, orientation: 'landscape' as const,
    slots: Array.from({ length: 4 }, (_, j) => shots[i * 4 + j]?.id ?? null)
  })) : undefined
  return {
    shots, ...(boards ? { boards } : {}),

    imageModelKey: typeof raw.imageModelKey === 'string' ? raw.imageModelKey : undefined,
    ...(raw.titles && typeof raw.titles === 'object' && !Array.isArray(raw.titles)
      ? {
          titles: Object.fromEntries(
            Object.entries(raw.titles).filter(([, label]) => typeof label === 'string')
          ) as Record<string, string>
        }
      : {})
  }
}

/** 分镜正文的读取结果：把「没有正文」与「正文不是分镜」分开，两者对用户的下一步完全不同。 */
export type StoryboardRead =
  | { kind: 'empty' }
  | { kind: 'not-json' }
  | { kind: 'not-shots' }
  | { kind: 'ok'; data: StoryboardData }

/** 读取一段分镜正文；卡片渲染与执行器取数共用，避免两边判断标准漂移。 */
export function readStoryboardText(text: string): StoryboardRead {
  const trimmed = (text ?? '').trim()
  if (!trimmed) return { kind: 'empty' }
  let value: unknown
  try {
    value = JSON.parse(trimmed)
  } catch {
    return { kind: 'not-json' }
  }
  const data = parseStoryboardData(value)
  return data ? { kind: 'ok', data } : { kind: 'not-shots' }
}

export type VariableValueType = 'string' | 'number' | 'boolean' | 'object' | 'array' | 'any'

/**
 * 文本节点拼接分隔符（用户 2026-09-18 拍板）。
 *
 * 为什么不是 `---`：三个减号在 Markdown 里是分隔线，而用户正文本身可能就含分隔线，
 * 拼出来的结果无法与内容区分，也无法可靠地反向拆分。
 * 三段美元符号既不会与常见正文冲突，又便于下游用代码 `split('$$$')` 还原每段来源。
 * 拼接不插入空行。
 */
export const TEXT_MERGE_DELIMITER = '$$$'
export const TEXT_MERGE_SEPARATOR = `\n${TEXT_MERGE_DELIMITER}\n`

/** 节点运行会持久化文本/脚本内容；合并提示词时去掉已存在的前缀，避免重复累积。 */
export function mergedPrompt(nodeValue: string, upstreamValue: string): string {
  if (!upstreamValue.trim()) return nodeValue
  if (!nodeValue.trim()) return upstreamValue
  const prefix = `${upstreamValue}${TEXT_MERGE_SEPARATOR}`
  return nodeValue.startsWith(prefix) ? nodeValue : `${prefix}${nodeValue}`
}

/** 从已通过 prompt.bundle@1 输入校验的 JSON 提取模型可用的正向提示词。 */
export function promptBundleText(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  const data = value as Record<string, unknown>
  return [data.prompt, data.style]
    .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    .join('\n')
}

export interface ChatInput {
  providerId: string
  modelId: string
  projectId?: string
  system?: string
  messages: ChatMessage[]
  temperature?: number
  maxTokens?: number
  reasoningEffort?: import('@free-creation/model-contracts').ReasoningEffort
  nodeAgent?: import('../engine/skill-agent').NodeAgentRequest
  imageSkill?: import('../chat-image-skill').ChatImageSkillTarget
  /** 诊断关联（L03）：renderer 生成 requestId，一次逻辑对话一个；不含正文。 */
  diagnostics?: import('../contracts').GatewayDiagnosticsContext
}

/** 仅在本地运行期使用的流式回调，不会经过 IPC 序列化。 */
export interface ChatStreamProgress {
  agentSteps?: ChatMessage['agentSteps']
  text: string
  reasoning: string
  images?: import('../types').ChatImageAttachment[]
}

export const CHAT_CANCEL_SETTLEMENT_MS = 3000

/**
 * 发起一轮流式对话并等待完成；持有取消令牌，取消时主动 chatCancel。
 * 通过参数注入 GatewayClient，不再直接访问 window.api。
 */
export function waitForChat(
  gateway: GatewayClient,
  input: ChatInput,
  signal: CancelSignal,
  onProgress?: (progress: ChatStreamProgress) => void
): Promise<string> {
  if (signal.cancelled) return Promise.reject(new Error('已取消'))
  return new Promise((resolve, reject) => {
    let taskId = ''
    let text = ''
    let reasoning = ''
    let sawUpstream = false
    const steps: NonNullable<ChatMessage['agentSteps']> = []
    const images: import('../types').ChatImageAttachment[] = []
    // Electron events may reach the renderer before the invoke reply. Keep only
    // a small bounded pre-ack buffer; never expose events for a different task.
    type Event = import('../contracts').GatewayEvent
    const early: Event[] = []
    let bufferedChars = 0
    let done = false
    let stopRequested = false
    const cancelTask = (): Promise<unknown> | undefined => {
      if (!taskId || stopRequested) return
      stopRequested = true
      return Promise.resolve().then(() => gateway.chatCancel(taskId)).catch(() => undefined)
    }
    let idle: ReturnType<typeof setTimeout>
    let started = false
    let settleStop: (() => void) | undefined
    const handles: {
      total?: ReturnType<typeof setTimeout>
      cancel?: ReturnType<typeof setInterval>
      off?: () => void
      unsubscribe?: () => void
    } = {}
    const finish = (error?: Error, cancel = false, waitForLocalReceipt = false): void => {
      if (done) return
      done = true
      early.length = 0
      clearTimeout(idle)
      clearTimeout(handles.total)
      clearInterval(handles.cancel)
      handles.off?.()
      handles.unsubscribe?.()
      const cancellation = cancel ? cancelTask() : undefined
      if (error && waitForLocalReceipt && started) {
        // Do not lend this provider slot immediately while this request is still
        // awaiting its task ID / local abort. A lost IPC reply cannot hold it
        // forever; any ID that arrives after the bound still gets one abort.
        const deadline = setTimeout(() => settleStop?.(), CHAT_CANCEL_SETTLEMENT_MS)
        settleStop = () => {
          clearTimeout(deadline)
          settleStop = undefined
          reject(error)
        }
        if (cancellation) void cancellation.then(() => settleStop?.())
        return
      }
      if (error) reject(error)
      else resolve(text)
    }
    const armIdle = (first = false): void => {
      clearTimeout(idle)
      // An image tool may legitimately wait for a 20 min queue and a 5 min download.
      const limit = input.imageSkill ? 30 * 60_000 : first ? 2 * 60_000 : 5 * 60_000
      idle = setTimeout(
        () => finish(new Error(first ? '等待对话首条响应超时' : '对话长时间没有响应'), true),
        limit
      )
    }
    const receive = (event: Event): void => {
      if (done || event.taskId !== taskId) return
      if (signal.cancelled) return finish(new Error('已取消'), true, true)
      // Local admission wait is not an upstream first-token stall. Cancellation and the
      // overall safety deadline still apply before the first provider attempt.
      if (event.kind === 'chat-queue') {
        if (event.phase === 'queued') clearTimeout(idle)
        else armIdle(true)
        return
      }
      if (event.kind === 'chat-done') return finish()
      if (event.kind === 'chat-error') return finish(!sawUpstream && event.dispatchEvidence === 'local-not-sent'
        ? new ChatRetryFact('local-not-sent', event.error) : new Error(event.error))
      if (event.kind === 'chat-delta') text += event.text
      else if (event.kind === 'chat-reasoning') reasoning += event.text
      else if (event.kind === 'chat-next-turn') {
        text = ''
        reasoning = ''
      } else if (event.kind === 'chat-tool') {
        const last = steps.at(-1)
        const step = { name: event.name, status: event.status }
        if (last?.status === 'running' && last.name === step.name) steps[steps.length - 1] = step
        else if (steps.length < 64) steps.push(step)
      } else if (event.kind === 'chat-image') {
        if (!images.some((image) => image.mediaId === event.image.mediaId)) images.push(event.image)
      } else return
      // A matching streamed frame is monotonic evidence: no later event can un-send it.
      sawUpstream = true
      armIdle()
      try {
        onProgress?.({
          text, reasoning,
          ...(steps.length ? { agentSteps: [...steps] } : {}),
          ...(images.length ? { images: [...images] } : {})
        })
      } catch (error) {
        finish(error instanceof Error ? error : new Error('对话进度更新失败'), true)
      }
    }
    handles.off = gateway.onEvent((event) => {
      if (done || !event.kind.startsWith('chat-')) return
      if (taskId) return receive(event)
      bufferedChars += 'text' in event ? event.text.length : 'error' in event ? event.error.length : 0
      if (early.length >= 512 || bufferedChars > 1_000_000) {
        finish(new Error('对话启动回执延迟，事件缓存已满'), true)
        return
      }
      early.push(event)
    })
    if (done) return handles.off()
    const stop = (): void => finish(new Error('已取消'), true, true)
    handles.unsubscribe = signal.onCancel?.(stop)
    if (done) {
      handles.unsubscribe?.()
      return
    }
    handles.cancel = setInterval(() => {
      if (signal.cancelled) stop()
    }, 400)
    handles.total = setTimeout(() => finish(new Error('对话等待超时'), true), 45 * 60_000)
    armIdle(true)
    const start = async (): Promise<void> => {
      try {
        started = true
        const result = await gateway.chatStart(input)
        if (!result.ok) {
          if (done) return settleStop?.()
          return finish(new Error(result.error.message))
        }
        taskId = result.data.taskId
        if (done) {
          const cancellation = cancelTask()
          if (cancellation) void cancellation.then(() => settleStop?.())
          return
        }
        if (signal.cancelled) return finish(new Error('已取消'), true, true)
        for (const event of early) receive(event)
        early.length = 0
      } catch (error) {
        if (done) settleStop?.()
        else finish(error instanceof Error ? error : new Error(String(error)))
      }
    }
    void start()
  })
}

export interface VideoMedia {
  mediaId: string
  mediaPath: string
  name: string
  mime: string
}

/** A disconnected observer cannot cancel a paid job. The outer budget includes
 * submission/backoff, up to 30 min polling, four 15 min downloads and local persistence. */
export const VIDEO_OBSERVER_TIMEOUT_MS = 105 * 60 * 1000

export function waitForVideo(
  gateway: GatewayClient,
  taskId: string,
  signal: CancelSignal,
  traceId?: string
): Promise<VideoMedia> {
  return new Promise((resolve, reject) => {
    let stopped = false
    let polling = false
    let failures = 0
    const stop = (): void => {
      stopped = true
      clearInterval(timer)
      clearTimeout(timeout)
    }
    const cancelRemote = (): void => {
      void Promise.resolve()
        .then(() => gateway.videoCancel(taskId, traceId))
        .catch(() => undefined)
    }
    const fail = (error: Error, cancel = false): void => {
      if (stopped) return
      stop()
      if (cancel) cancelRemote()
      reject(error)
    }
    const timer = setInterval(() => {
      if (stopped) return
      if (signal.cancelled) return fail(new Error('已取消'), true)
      if (polling) return
      polling = true
      void (async () => {
        try {
          const result = await gateway.videoTask(taskId, traceId)
          if (stopped) return
          if (signal.cancelled) return fail(new Error('已取消'), true)
          if (!result.ok || !result.data) {
            if (++failures >= 3) fail(new Error('视频任务状态连续查询失败，请核对原任务；后台任务未主动取消'))
            return
          }
          failures = 0
          if (result.data.status === 'success' && result.data.mediaPath) {
            stop()
            resolve({
              mediaId: result.data.mediaId ?? '',
              mediaPath: result.data.mediaPath,
              name: 'video',
              mime: 'video/mp4'
            })
          } else if (
            result.data.status === 'unknown' ||
            result.data.status === 'failed' ||
            result.data.status === 'cancelled'
          ) {
            fail(new Error(result.data.error ?? '视频生成失败'), false)
          }
        } catch {
          if (!stopped && ++failures >= 3) fail(new Error('视频任务状态连续查询失败，请核对原任务；后台任务未主动取消'))
        } finally {
          polling = false
        }
      })()
    }, 3_000)
    const timeout = setTimeout(
      () => fail(new Error('视频生成等待超时，请核对原任务；后台任务未主动取消')),
      VIDEO_OBSERVER_TIMEOUT_MS
    )
  })
}

/** 视频生成解析出的配置（来自视频节点的持久化文本）。 */
export interface VideoGenData {
  featureKey?: string
  modelKey: string
  mode?: VideoGenerationMode
  params: VideoGenParams
  taskId: string
}

export function parseVideoGen(text: string): VideoGenData {
  const value = parseJsonObj(text)
  if (value) {
    const rawParams = parseJsonObj(JSON.stringify(value.params ?? {})) ?? {}
    return {
      ...(typeof value.featureKey === 'string' && value.featureKey.trim()
        ? { featureKey: value.featureKey.trim() }
        : {}),
      modelKey: typeof value.modelKey === 'string' ? value.modelKey : '',
      mode:
        value.mode === 'text' ||
        value.mode === 'first-frame' ||
        value.mode === 'first-last-frame' ||
        value.mode === 'reference'
          ? value.mode
          : undefined,
      params: {
        ...(rawParams.sourceOperation !== undefined ? { sourceOperation: rawParams.sourceOperation as VideoGenParams['sourceOperation'] } : {}),
        ratio: typeof rawParams.ratio === 'string' ? rawParams.ratio : undefined,
        duration: typeof rawParams.duration === 'number' ? rawParams.duration : undefined,
        resolution: typeof rawParams.resolution === 'string' ? rawParams.resolution : undefined,
        generateAudio:
          typeof rawParams.generateAudio === 'boolean' ? rawParams.generateAudio : undefined,
        seed: typeof rawParams.seed === 'number' ? rawParams.seed : undefined,
        watermark: typeof rawParams.watermark === 'boolean' ? rawParams.watermark : undefined
      },
      taskId: typeof value.taskId === 'string' ? value.taskId : ''
    }
  }
  return { modelKey: '', params: {}, taskId: '' }
}

export function videoConfigIssue(rawConfig: string, data: VideoGenData): string | undefined {
  // Parsed config may omit malformed values. Do not pay for a substituted default.
  const raw = parseJsonObj(rawConfig)
  if (!raw && rawConfig.trim()) return '视频配置不是有效的 JSON 对象'
  if (raw?.mode !== undefined && raw.mode !== data.mode)
    return '未知视频模式，请重新选择多参考或首尾帧'
  return videoParamsShapeIssue(raw?.params)
}

/** 在全部供应商里按 key 查文本模型；allowDefault 为真时可回落到第一个可用选项。 */
export function findTextModelShared(
  providers: ProviderSummary[],
  modelKey: string,
  allowDefault = false
): ModelOption | undefined {
  const options = modelsByModality(providers, 'text')
  return (
    options.find((option) => option.key === modelKey) ?? (allowDefault ? options[0] : undefined)
  )
}
