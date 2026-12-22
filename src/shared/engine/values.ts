// 节点值类型与媒体结果集合（从 renderer/nodeValues.ts 抽出的纯函数部分）
//
// 这里只包含执行器需要的类型和函数；projectNodeOutputs 依赖 renderer 注册表，
// 留在 renderer 层。
import type { PortType } from '../types'
import type { CameraParameters } from '../camera-parameters'
import { validateNodeSchema } from '../node-schemas'

export type NodeValue =
  | { kind: 'text'; text: string }
  | { kind: 'markdown'; text: string }
  | { kind: 'json'; data: unknown }
  | { kind: 'camera'; data: Partial<CameraParameters> }
  | MediaNodeValue<'image'>
  | MediaNodeValue<'video'>
  | MediaNodeValue<'audio'>
  | MediaNodeValue<'file'>

/**
 * 媒体值统一携带可选的显示名（来源节点的标题）。它只用于产物命名与来源展示，
 * 不参与类型校验，也不能被当成“按标题猜测输入”的依据。
 */
export interface MediaNodeValue<K extends 'image' | 'video' | 'audio' | 'file'> {
  kind: K
  mediaId: string
  mediaPath: string
  mime: string
  name?: string
  contentSha256?: string
}

/**
 * 产物命名与来源展示用的人可读名。mediaId 是内部主键，写进提示词/标题会让用户
 * 看到 `media_Xxxxx` 这种无法理解的字串，因此缺标题时回退到资产类型词。
 * 仅用于展示与命名，不得作为“按标题猜测输入”的依据。
 */
export function mediaDisplayName(
  source: { name?: string } | null | undefined,
  fallback: string
): string {
  return source?.name?.trim() || fallback
}

export type RawNodeOutputs = Partial<Record<string, NodeValue>>

export interface MediaResultItem {
  /** Unique to this successful node invocation; a loop can reuse the outer workflow run ID. */
  clipRange?: {batchId:string; index:number; total:number; startMs:number; endMs:number}
  mediaId: string
  mediaPath: string
  mime: string
  createdAt: number
  modelKey?: string
  prompt?: string
  /** 生成该媒体的工作流运行 ID；旧结果可能没有此字段。 */
  runId?: string
  /**
   * 这条音频实际用的音色 ID。必须逐条记录而不是记在节点上：同一个配音节点换音色
   * 重跑会留下多条产物，只有每条各自记住音色才能区分。值取服务端真正接受/登记
   * 的那个 ID，因此 MiniMax 音色库的 preset（含空格与括号）也原样保存。
   */
  voiceId?: string
}

/** 生成参数摘要：记录本次生成使用的关键参数，用于来源摘要展示。 */
export interface GenParamSummary {
  sourceOperation?: 'edit' | 'extend'
  ratio?: string
  duration?: number
  resolution?: string
  generateAudio?: boolean
  seed?: number
}

/** 输入来源摘要：记录本次生成引用了哪些上游输入。 */
export interface SourceSummary {
  firstFrame?: boolean
  lastFrame?: boolean
  referenceImages?: number
  referenceVideo?: number
  referenceAudio?: number
}

export interface MediaResultCollection {
  kind: 'media-source'
  version: 1
  nodeId?: string
  modelKey?: string
  prompt?: string
  at?: number
  selectedMediaId?: string
  /** 生成参数摘要（Sprint 2 来源摘要） */
  genParams?: GenParamSummary
  /** 输入来源摘要（Sprint 2 来源摘要） */
  sourceSummary?: SourceSummary
  results: MediaResultItem[]
}

/** 防止长期重复生成导致 nodeResult 无限增长；最新结果优先保留。 */
export const MEDIA_RESULT_LIMIT = 12

export function parseMediaResultCollection(text: string): MediaResultCollection | null {
  if (!text) return null
  try {
    const value = JSON.parse(text) as Partial<MediaResultCollection>
    if (value.kind !== 'media-source') return null
    const results = Array.isArray(value.results)
      ? value.results.filter(
          (item): item is MediaResultItem =>
            Boolean(item) &&
            typeof item.mediaId === 'string' &&
            typeof item.mediaPath === 'string' &&
            typeof item.mime === 'string' &&
            typeof item.createdAt === 'number'
        )
      : []
    return {
      kind: 'media-source',
      version: 1,
      ...(typeof value.nodeId === 'string' ? { nodeId: value.nodeId } : {}),
      ...(typeof value.modelKey === 'string' ? { modelKey: value.modelKey } : {}),
      ...(typeof value.prompt === 'string' ? { prompt: value.prompt } : {}),
      ...(typeof value.at === 'number' ? { at: value.at } : {}),
      ...(typeof value.selectedMediaId === 'string'
        ? { selectedMediaId: value.selectedMediaId }
        : {}),
      ...(value.genParams && typeof value.genParams === 'object'
        ? { genParams: value.genParams as GenParamSummary }
        : {}),
      ...(value.sourceSummary && typeof value.sourceSummary === 'object'
        ? { sourceSummary: value.sourceSummary as SourceSummary }
        : {}),
      results
    }
  } catch {
    return null
  }
}

export function serializeMediaResultCollection(value: MediaResultCollection): string {
  return JSON.stringify(value)
}

export function appendMediaResult(
  previous: string,
  item: Omit<MediaResultItem, 'createdAt'> & { createdAt?: number },
  meta: Pick<MediaResultCollection, 'nodeId' | 'modelKey' | 'prompt'> & {
    runId?: string
    voiceId?: string
    genParams?: GenParamSummary
    sourceSummary?: SourceSummary
  } = {}
): MediaResultCollection {
  const current = parseMediaResultCollection(previous)
  const results = current?.results.filter((result) => result.mediaId !== item.mediaId) ?? []
  const nextItem: MediaResultItem = {
    ...item,
    createdAt: item.createdAt ?? Date.now(),
    ...(meta.runId ? { runId: meta.runId } : {}),
    ...(meta.voiceId?.trim() ? { voiceId: meta.voiceId.trim() } : {})
  }
  return {
    kind: 'media-source',
    version: 1,
    ...(current?.nodeId || meta.nodeId ? { nodeId: meta.nodeId || current?.nodeId } : {}),
    ...(meta.modelKey || current?.modelKey ? { modelKey: meta.modelKey || current?.modelKey } : {}),
    ...(meta.prompt || current?.prompt ? { prompt: meta.prompt || current?.prompt } : {}),
    at: nextItem.createdAt,
    selectedMediaId: nextItem.mediaId,
    // 来源摘要：新结果优先，回退到已有值
    ...(meta.genParams || current?.genParams
      ? { genParams: meta.genParams ?? current?.genParams }
      : {}),
    ...(meta.sourceSummary || current?.sourceSummary
      ? { sourceSummary: meta.sourceSummary ?? current?.sourceSummary }
      : {}),
    results: [...results, nextItem].slice(-MEDIA_RESULT_LIMIT)
  }
}

export function parseStoredNodeValue(text: string): NodeValue | null {
  if (!text) return null
  try {
    const value = JSON.parse(text) as Record<string, unknown>
    if ((value.kind === 'text' || value.kind === 'markdown') && typeof value.text === 'string') {
      return { kind: value.kind, text: value.text }
    }
    if (value.kind === 'json' && 'data' in value) return { kind: 'json', data: value.data }
    if (
      value.kind === 'camera' &&
      'data' in value &&
      validateNodeSchema({ id: 'previs.camera', version: 1 }, value.data).ok
    ) {
      return { kind: 'camera', data: value.data as Partial<CameraParameters> }
    }
    if (
      (value.kind === 'image' ||
        value.kind === 'video' ||
        value.kind === 'audio' ||
        value.kind === 'file') &&
      typeof value.mediaId === 'string' &&
      typeof value.mediaPath === 'string' &&
      typeof value.mime === 'string'
    ) {
      return {
        kind: value.kind,
        mediaId: value.mediaId,
        mediaPath: value.mediaPath,
        mime: value.mime,
        ...((value.kind === 'image' || value.kind === 'video' || value.kind === 'audio') &&
        typeof value.contentSha256 === 'string'
          ? { contentSha256: value.contentSha256 }
          : {})
      }
    }
  } catch {
    // 未产生过有效运行结果。
  }
  return null
}

export function parseNodeRecord(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** 解析 AI 处理节点存在 meta.nodeResult 的运行结果。 */
export function parseStoredAiResult(
  stored: string
): { kind: 'text' | 'markdown' | 'json'; text?: string; data?: unknown } | null {
  if (!stored) return null
  try {
    const value = JSON.parse(stored) as Record<string, unknown>
    if (value.kind === 'text' || value.kind === 'markdown' || value.kind === 'json') {
      return {
        kind: value.kind,
        ...(typeof value.text === 'string' ? { text: value.text } : {}),
        ...('data' in value ? { data: value.data } : {})
      }
    }
  } catch {
    // 未产生过有效运行结果。
  }
  return null
}

/** 解析迭代节点存在 meta.nodeResult 的运行结果 { items: [...] }。 */
export function parseStoredIterateResult(stored: string): { items: unknown[] } | null {
  if (!stored) return null
  try {
    const value = JSON.parse(stored) as { items?: unknown }
    if (Array.isArray(value.items)) {
      // A failed branch may keep partial packets for a later retry. Never make
      // those uncommitted results or internal fingerprints downstream inputs.
      for (const entry of value.items) {
        if (!entry || typeof entry !== 'object') continue
        delete entry.partialOutputs
        delete entry.bodyFingerprint
      }
      return { items: value.items }
    }
  } catch {
    // 未产生过有效运行结果。
  }
  return null
}

export function storyboardSummary(shots: unknown[]): string {
  return shots
    .map((shot, index) => {
      if (typeof shot !== 'object' || shot === null) return ''
      const item = shot as Record<string, unknown>
      const detail = [item.scene, item.dialogue, item.duration]
        .filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
        .join('｜')
      return detail ? `${index + 1}. ${detail}` : ''
    })
    .filter(Boolean)
    .join('\n')
}

export function nodeValueKind(value: NodeValue): PortType {
  return value.kind
}
