import { isLegacyArchivedExecutionResult } from './archived-execution-result'
import type { NodeShape } from './executor-types'
import {
  parseStoredNodeValue,
  parseMediaResultCollection,
  type MediaResultItem,
  type RawNodeOutputs
} from './values'
import { projectAgentOutputs, projectStateMachineOutputs } from '../agent-flow/agent-outputs'
import { projectReviewOutputs } from '../agent-flow/review'
import { readStoredNodeRunStatus } from './run-status'
import { validateNodeSchema } from '../node-schemas'
import { projectCompositeOutputs } from '../composite/outputs'
import { projectHumanTaskOutputs } from './executors/humanTask'

import {
  projectWebsiteOutputsShared,
  projectCodeOutputsShared,
  projectVideoFrameOutputsShared,
  projectVideoAiOutputsShared,
  projectStructuredOutputsShared,
  projectStoryboardOutputsShared,
  projectIterateOutputsShared,
  projectAiProcessOutputsShared
} from './family-projections'

// These exact functions are registered by the desktop NodeTypeSpecs.
/** 文本节点本次运行的合并结果存 nodeResult（含 runId）；
 *  仅当与当前 nodeRun 同一次运行时优先投影/呈现，历史残留回退到正文。 */
export function currentTextResult(shape: NodeShape): string | null {
  try {
    const raw = shape.meta?.nodeResult
    if (typeof raw !== 'string' || !raw) return null
    const parsed = JSON.parse(raw) as { kind?: unknown; text?: unknown; runId?: unknown }
    if (readStoredNodeRunStatus(shape.meta?.nodeRun) !== 'success') return null
    const runId = (shape.meta?.nodeRun as { runId?: unknown } | undefined)?.runId
    if (
      parsed.kind === 'text' &&
      typeof parsed.text === 'string' &&
      parsed.text.trim() &&
      typeof parsed.runId === 'string' &&
      parsed.runId === runId
    )
      return parsed.text.trim()
    return null
  } catch {
    return null
  }
}

/** 操作节点卡内结果区：只取本次成功运行的最近一条媒体结果（props 不再持久化 mediaPath）。 */
export function selectedSuccessMediaResult(shape: NodeShape): MediaResultItem | null {
  if (readStoredNodeRunStatus(shape.meta?.nodeRun) !== 'success') return null
  const collection = parseMediaResultCollection(
    typeof shape.meta?.nodeResult === 'string' ? shape.meta.nodeResult : ''
  )
  return collection?.results.find((item) => item.mediaId === collection.selectedMediaId) ??
    collection?.results.at(-1) ?? null
}
export const projectTextOutputs = (shape: NodeShape): RawNodeOutputs => {
  const result = currentTextResult(shape)
  if (result) return { 'out-text': { kind: 'text', text: result } }
  return shape.props.text.trim()
    ? { 'out-text': { kind: 'text', text: shape.props.text.trim() } }
    : {}
}

export const projectJsonOutputs = (shape: NodeShape): RawNodeOutputs => {
  try {
    return shape.props.text.trim()
      ? { 'out-json': { kind: 'json', data: JSON.parse(shape.props.text) } }
      : {}
  } catch {
    return {}
  }
}

export const projectProcessorOutputs = (shape: NodeShape): RawNodeOutputs => {
  if (isLegacyArchivedExecutionResult(shape)) return {}
  const result = parseStoredNodeValue(shape.meta?.nodeResult ?? '')
  return result ? { 'out-value': result } : {}
}

export const DETERMINISTIC_PROJECTIONS = {
  image: projectImageOutputs,
  'image-gen': projectImageGenOutputs,
  'image-edit': projectImageEditOutputs,
  // F4：裁剪与拆分与 GUI 同一投影（裁剪=最近成功产物；拆分=当前选中格）。
  'image-crop': projectImageGenOutputs,
  'image-split': projectImageSplitOutputs,
  audio: projectAudioAssetOutputs,
  speech: projectSpeechOutputs,
  tts: projectTtsOutputs,
  video: projectVideoOutputs,
  'video-asset': projectVideoAssetOutputs,
  // 轨道线成片走与视频生成相同的 out-video 投影：只认最近一次成功运行的产物。
  timeline: projectVideoOutputs,
  // F5：抽帧/截取/声音调整/深度/白模与 GUI specs 同一投影语义。
  'video-frame': projectVideoFrameOutputsShared,
  'video-clip': projectVideoClipOutputs,
  'sound-adjust': projectSoundAdjustOutputs,
  'silence-trim': projectSilenceTrimOutputs,
  'asr-subtitle': projectAsrSubtitleOutputs,
  'video-depth': projectVideoAiOutputsShared,
  'video-clay': projectVideoAiOutputsShared,
  // F6：网址节点是纯文档数据（website.link@1），投影与 GUI 同一 readWebsiteLink。
  website: projectWebsiteOutputsShared,
  code: projectCodeOutputsShared,
  structured: projectStructuredOutputsShared,
  storyboard: projectStoryboardOutputsShared,
  iterate: projectIterateOutputsShared,
  'ai-process': projectAiProcessOutputsShared,
  'ai-review': projectReviewOutputs,
  agent: projectAgentOutputs,
  // C3：状态机正式 out-state 投影（持久化实例 → flow.state@1），与 GUI specs 同源。
  'state-machine': projectStateMachineOutputs,
  // C4：人工任务正式 out-text/out-json 投影（仅 completed 的权威实例），与 GUI specs 同源。
  'human-task': projectHumanTaskOutputs,
  // W1：节点流实例只暴露本次运行的显式映射结果；旧版本继续按媒体结果兼容。
  composite: projectCompositeOutputs,
  text: projectTextOutputs,
  json: projectJsonOutputs,
  processor: projectProcessorOutputs,
  // 2026-11-20 规范审查（A-⚠6）：file 此前在 main 侧镜像表缺失，output.get 会
  // fail-closed；补齐与 GUI projectFileOutputs 同源的投影（out-file + 抽出的 out-text）。
  file: projectFileOutputs
} as const

/** 文件资产节点：out-file 永远来自 props（导入即真值）；导入时抽出的正文同时投影 out-text。 */
export function projectFileOutputs(shape: NodeShape): RawNodeOutputs {
  const base = shape.props.mediaPath
    ? {
        'out-file': {
          kind: 'file' as const,
          mediaId: shape.props.mediaId,
          mediaPath: shape.props.mediaPath,
          mime: shape.props.mediaMime,
          ...(shape.props.title ? { name: shape.props.title } : {})
        }
      }
    : {}
  const text = typeof shape.props.text === 'string' ? shape.props.text : ''
  return text.trim() ? { ...base, 'out-text': { kind: 'text' as const, text } } : base
}

function latestResultMediaOutput(
  shape: NodeShape,
  kind: 'image' | 'audio' | 'video',
  portId: string
): RawNodeOutputs {
  const item = parseMediaResultCollection(shape.meta?.nodeResult ?? '')?.results.at(-1)
  if (item)
    return {
      [portId]: {
        kind,
        mediaId: item.mediaId,
        mediaPath: item.mediaPath,
        mime: item.mime,
        ...(shape.props.title ? { name: shape.props.title } : {})
      }
    }
  if (!readStoredNodeRunStatus(shape.meta?.nodeRun) && shape.props.mediaId && shape.props.mediaPath)
    return {
      [portId]: {
        kind,
        mediaId: shape.props.mediaId,
        mediaPath: shape.props.mediaPath,
        mime: shape.props.mediaMime,
        ...(shape.props.title ? { name: shape.props.title } : {})
      }
    }
  return {}
}

export function projectImageGenOutputs(shape: NodeShape): RawNodeOutputs {
  return latestResultMediaOutput(shape, 'image', 'out-image')
}

/**
 * 拆分节点同时投影「当前选中格（out-image）」与「全部真实产物列表（out-images）」
 * （与 GUI `outputProjections.ts:projectImageSplitOutputs` 同源，避免外部 output.get 丢失 out-images）。
 */
export function projectImageSplitOutputs(shape: NodeShape): RawNodeOutputs {
  const collection = parseMediaResultCollection(shape.meta?.nodeResult ?? '')
  if (!collection || collection.results.length === 0) return {}
  let selected: string | null = collection.selectedMediaId ?? null
  if (!selected) {
    try {
      const config = JSON.parse(shape.props.config ?? '{}') as Record<string, unknown>
      if (typeof config.selectedMediaId === 'string') selected = config.selectedMediaId
    } catch {
      selected = null
    }
  }
  const item =
    collection.results.find((entry) => entry.mediaId === selected) ?? collection.results[0]
  const outputs: RawNodeOutputs = {}
  if (item) {
    outputs['out-image'] = {
      kind: 'image',
      mediaId: item.mediaId,
      mediaPath: item.mediaPath,
      mime: item.mime,
      ...(shape.props.title ? { name: shape.props.title } : {})
    }
  }
  outputs['out-images'] = {
    kind: 'json',
    data: collection.results.map((entry, index) => ({
      id: `grid-${index + 1}-${entry.mediaId}`,
      index: index + 1,
      kind: 'image',
      mediaId: entry.mediaId,
      mediaPath: entry.mediaPath,
      mime: entry.mime
    }))
  }
  return outputs
}

export function projectImageEditOutputs(shape: NodeShape): RawNodeOutputs {
  return latestResultMediaOutput(shape, 'image', 'out-image')
}

/**
 * 视频截取的一次运行可物化画面、声音和完整有序集合。带运行号的结果按本次运行圈定；
 * 整个旧集合确无任何 runId 时保留既有兼容读，不能把明确标有别次运行的媒体回退为本次。
 */
export function projectVideoClipOutputs(shape: NodeShape): RawNodeOutputs {
  const collection = parseMediaResultCollection(shape.meta?.nodeResult ?? '')
  const results = collection?.results
  if (!results?.length) return latestResultMediaOutput(shape, 'video', 'out-video')
  // 与 GUI readNodeRunRecord 同一识别规则：合法运行记录才可作为圈定依据。
  const runMeta = shape.meta?.nodeRun
  const run =
    runMeta && typeof runMeta === 'object' && readStoredNodeRunStatus(runMeta)
      ? (runMeta as { runId?: unknown; status?: unknown })
      : null
  if (run && run.status !== 'success') return {}
  const currentRunResults =
    run && typeof run.runId === 'string' ? results.filter((item) => item.runId === run.runId) : []
  const effective = run && results.some(item => !!item.runId) ? currentRunResults : results
  const byKind = (kind: 'video' | 'audio'): (typeof results)[number] | undefined =>
    effective.filter((item) => (item.mime ?? '').startsWith(`${kind}/`)).at(-1)
  const output: RawNodeOutputs = {}
  const name = shape.props.title ? { name: shape.props.title } : {}
  for (const [kind, portId] of [
    ['video', 'out-video'],
    ['audio', 'out-audio']
  ] as const) {
    const item = byKind(kind)
    if (item)
      output[portId] = {
        kind,
        mediaId: item.mediaId,
        mediaPath: item.mediaPath,
        mime: item.mime,
        ...name
      }
  }
  // Only a complete run with the batch tag should ever be fed to iterate, never previous outputs.
  const last = effective.at(-1)
  const activeRun = run && typeof run.runId === 'string' ? run.runId : last?.runId
  const batchId=last?.clipRange?.batchId
  const batch = activeRun && batchId
    ? effective.filter(v => v.runId === activeRun && v.clipRange?.batchId===batchId)
    : []
  if (batch.length && new Set(batch.map(v=>v.mediaId)).size===batch.length && batch.every((v,i)=>
    v.clipRange?.index===i+1 && v.clipRange.total===batch.length &&
    Number.isFinite(v.clipRange.startMs) && Number.isFinite(v.clipRange.endMs) &&
    v.clipRange.startMs>=0 && v.clipRange.endMs>v.clipRange.startMs &&
    (v.mime?.startsWith('video/') || v.mime?.startsWith('audio/'))))
    output['out-items'] = {
      kind: 'json',
      data: batch.map((v, index) => ({
        id: v.mediaId,
        index: index + 1,
        startMs:v.clipRange!.startMs,endMs:v.clipRange!.endMs,
        kind: v.mime?.startsWith('audio/') ? 'audio' : 'video',
        mediaId: v.mediaId,
        mediaPath: v.mediaPath,
        mime: v.mime ?? ''
      }))
    }
  return output
}

/** 声音调整一次只处理一种源媒体；按产物 MIME 决定投给 out-audio 还是 out-video。 */
export function projectSoundAdjustOutputs(shape: NodeShape): RawNodeOutputs {
  const result = parseMediaResultCollection(shape.meta?.nodeResult ?? '')?.results.at(-1)
  if (!result) return {}
  const kind = result.mime.startsWith('video/')
    ? 'video'
    : result.mime.startsWith('audio/')
      ? 'audio'
      : null
  if (!kind) return {}
  const portId = kind === 'audio' ? 'out-audio' : 'out-video'
  return {
    [portId]: {
      kind,
      mediaId: result.mediaId,
      mediaPath: result.mediaPath,
      mime: result.mime,
      ...(shape.props.title ? { name: shape.props.title } : {})
    }
  }
}

/** 去气口只处理音频；取最近一次成功运行的音频产物投给 out-audio。 */
export function projectSilenceTrimOutputs(shape: NodeShape): RawNodeOutputs {
  const result = parseMediaResultCollection(shape.meta?.nodeResult ?? '')?.results.at(-1)
  if (!result) return {}
  if (!result.mime.startsWith('audio/')) return {}
  return {
    'out-audio': {
      kind: 'audio',
      mediaId: result.mediaId,
      mediaPath: result.mediaPath,
      mime: result.mime,
      ...(shape.props.title ? { name: shape.props.title } : {})
    }
  }
}

/** 语音转字幕：投影本次运行的 out-subtitle（voice.subtitle@1）与 out-text（全文）。 */
export function projectAsrSubtitleOutputs(shape: NodeShape): RawNodeOutputs {
  const outputs: RawNodeOutputs = {}
  try {
    const extra = JSON.parse(shape.meta?.nodeExtra ?? '{}')
    if (
      extra &&
      typeof extra === 'object' &&
      !Array.isArray(extra) &&
      validateNodeSchema({ id: 'voice.subtitle', version: 1 }, extra['out-subtitle']).ok
    ) {
      outputs['out-subtitle'] = { kind: 'json', data: extra['out-subtitle'] }
      const text = (extra['out-subtitle'] as { text?: unknown }).text
      if (typeof text === 'string' && text.trim()) {
        outputs['out-text'] = { kind: 'text', text: text.trim() }
      }
    }
  } catch {
    // 损坏元数据不伪造输出
  }
  if (!outputs['out-text']) {
    const text = currentTextResult(shape)
    if (text) outputs['out-text'] = { kind: 'text', text }
  }
  return outputs
}

export function projectTtsOutputs(shape: NodeShape): RawNodeOutputs {
  try {
    const extra = JSON.parse(shape.meta?.nodeExtra ?? '{}')
    if (
      extra &&
      typeof extra === 'object' &&
      !Array.isArray(extra) &&
      validateNodeSchema({ id: 'voice.profile', version: 1 }, extra['out-json']).ok
    )
      return { 'out-json': { kind: 'json', data: extra['out-json'] } }
  } catch {
    // Malformed voice metadata does not create a usable Agent output.
  }
  return {}
}

export function projectSpeechOutputs(shape: NodeShape): RawNodeOutputs {
  const outputs = latestResultMediaOutput(shape, 'audio', 'out-audio')
  try {
    const extra = JSON.parse(shape.meta?.nodeExtra ?? '{}')
    if (
      extra &&
      typeof extra === 'object' &&
      !Array.isArray(extra) &&
      extra['out-subtitle'] !== undefined
    )
      outputs['out-subtitle'] = { kind: 'json', data: extra['out-subtitle'] }
  } catch {
    // Malformed optional subtitle metadata does not invalidate the audio result.
  }
  return outputs
}

export function readPinnedOutputs(stored: unknown): RawNodeOutputs | null {
  if (typeof stored !== 'string') return null
  try {
    const parsed = JSON.parse(stored)
    if (
      parsed?.version !== 1 ||
      !parsed.outputs ||
      typeof parsed.outputs !== 'object' ||
      Array.isArray(parsed.outputs)
    )
      return null
    const outputs: RawNodeOutputs = {}
    for (const [portId, value] of Object.entries(parsed.outputs)) {
      const validated = parseStoredNodeValue(JSON.stringify(value))
      if (!validated) return null
      outputs[portId] = validated
    }
    return Object.keys(outputs).length ? outputs : null
  } catch {
    return null
  }
}
export function projectVideoOutputs(shape: NodeShape): RawNodeOutputs {
  const item = parseMediaResultCollection(shape.meta?.nodeResult ?? '')?.results.at(-1)
  if (
    !item &&
    !readStoredNodeRunStatus(shape.meta?.nodeRun) &&
    shape.props.mediaId &&
    shape.props.mediaPath
  )
    return {
      'out-video': {
        kind: 'video',
        mediaId: shape.props.mediaId,
        mediaPath: shape.props.mediaPath,
        mime: shape.props.mediaMime || 'video/mp4',
        ...(shape.props.title ? { name: shape.props.title } : {})
      }
    }
  return item
    ? {
        'out-video': {
          kind: 'video',
          mediaId: item.mediaId,
          mediaPath: item.mediaPath,
          mime: item.mime,
          ...(shape.props.title ? { name: shape.props.title } : {})
        }
      }
    : {}
}

export function projectImageOutputs(shape: NodeShape): RawNodeOutputs {
  return shape.props.mediaPath
    ? {
        'out-image': {
          kind: 'image',
          mediaId: shape.props.mediaId,
          mediaPath: shape.props.mediaPath,
          mime: shape.props.mediaMime,
          ...(shape.props.title ? { name: shape.props.title } : {})
        }
      }
    : {}
}

export function projectVideoAssetOutputs(shape: NodeShape): RawNodeOutputs {
  return shape.props.mediaPath
    ? {
        'out-video': {
          kind: 'video',
          mediaId: shape.props.mediaId,
          mediaPath: shape.props.mediaPath,
          mime: shape.props.mediaMime,
          ...(shape.props.title ? { name: shape.props.title } : {})
        }
      }
    : {}
}

export function projectAudioAssetOutputs(shape: NodeShape): RawNodeOutputs {
  return shape.props.mediaPath
    ? {
        'out-audio': {
          kind: 'audio',
          mediaId: shape.props.mediaId,
          mediaPath: shape.props.mediaPath,
          mime: shape.props.mediaMime,
          ...(shape.props.title ? { name: shape.props.title } : {})
        }
      }
    : {}
}
