import type { NodeShape } from '../engine/executor-types'
import { readStoredNodeRunStatus } from '../engine/run-status'
import { parseMediaResultCollection, type NodeValue } from '../engine/values'
import { validateNodeSchema } from '../node-schemas'
import { parseTimeline, TIMELINE_LIMITS } from '../timeline'
import type { FlowAssetValue } from './assets'

import {
  flowLocalMediaTarget,
  localMediaConfig,
  subtitleSchema,
  type MediaNode
} from './local-media-contract'
export {
  flowLocalMediaTarget,
  isFlowLocalMediaNode,
  type FlowLocalMediaTarget
} from './local-media-contract'

export interface FlowLocalMediaGrantedInput {
  targetPortId: string
  values: readonly FlowAssetValue[]
}
export type LocalMediaInputIssue =
  | 'FLOW_LOCAL_MEDIA_CONFIG_INVALID'
  | 'FLOW_LOCAL_MEDIA_INPUT_KIND_INVALID'
  | 'FLOW_ASR_SINGLE_SOURCE_REQUIRED'
  | 'FLOW_TIMELINE_DOCUMENT_INVALID'
  | 'FLOW_TIMELINE_VISUAL_REQUIRED'
  | 'FLOW_TIMELINE_SOURCE_UNBOUND'
  | 'FLOW_TIMELINE_INPUT_UNUSED'
  | 'FLOW_TIMELINE_SUBTITLE_INVALID'
  | 'FLOW_TIMELINE_CLIP_LIMIT'

/**
 * Validate the actual frozen values after routing / projection. The canvas text is a
 * saved timeline document, not a permission to resolve arbitrary media IDs or paths.
 * Paths come only from the immutable media grant, never from a model or the document.
 */
export function flowLocalMediaInputIssue(
  node: MediaNode,
  text: string,
  inputs: readonly FlowLocalMediaGrantedInput[],
  contextMaterial?: unknown
): LocalMediaInputIssue | null {
  const target = flowLocalMediaTarget(node)
  if (!target) return 'FLOW_LOCAL_MEDIA_CONFIG_INVALID'
  if (contextMaterial || new Set(inputs.map((input) => input.targetPortId)).size !== inputs.length)
    return 'FLOW_LOCAL_MEDIA_INPUT_KIND_INVALID'
  const sources = new Set<string>()
  let visual = 0
  let mediaCount = 0
  let subtitles = 0
  for (const input of inputs) {
    if (!target.inputs.includes(input.targetPortId) || !input.values.length)
      return 'FLOW_LOCAL_MEDIA_INPUT_KIND_INVALID'
    for (const value of input.values) {
      if (input.targetPortId === 'in-subtitle') {
        if (value.kind !== 'json' || !validateNodeSchema(subtitleSchema, value.data).ok)
          return 'FLOW_TIMELINE_SUBTITLE_INVALID'
        subtitles += (value.data as { sentences: unknown[] }).sentences.length
        continue
      }
      if (
        (value.kind !== 'audio' && value.kind !== 'image' && value.kind !== 'video') ||
        input.targetPortId !== `in-${value.kind}` ||
        !value.contentSha256 ||
        !/^[a-f0-9]{64}$/.test(value.contentSha256)
      )
        return 'FLOW_LOCAL_MEDIA_INPUT_KIND_INVALID'
      mediaCount++
      if (value.kind === 'video' || value.kind === 'image') visual++
      sources.add(`${value.kind}:${value.mediaId}`)
    }
  }
  if (node.type === 'asr-subtitle')
    return mediaCount === 1 ? null : 'FLOW_ASR_SINGLE_SOURCE_REQUIRED'
  const document = parseTimeline(text)
  if (!document.ok) return 'FLOW_TIMELINE_DOCUMENT_INVALID'
  const clips = document.data.clips
  const config = localMediaConfig(node.params.config)!
  const automatic = visual > 0 && (config.assembleMode === 'auto' || clips.length === 0)
  if (automatic)
    return mediaCount + subtitles > TIMELINE_LIMITS.maxClips ? 'FLOW_TIMELINE_CLIP_LIMIT' : null
  // Mirrors timelineExecutor: clips on a hidden track do not reach the compositor.
  const visibleTracks = new Set(
    document.data.tracks.filter((track) => track.visible).map((track) => track.id)
  )
  const used = new Set<string>()
  let visibleVisual = false
  for (const clip of clips) {
    if (!visibleTracks.has(clip.trackId) || clip.kind === 'subtitle') continue
    const source = `${clip.kind}:${clip.mediaId}`
    if (!sources.has(source)) return 'FLOW_TIMELINE_SOURCE_UNBOUND'
    used.add(source)
    if (clip.kind === 'video' || clip.kind === 'image') visibleVisual = true
  }
  if (!visibleVisual) return 'FLOW_TIMELINE_VISUAL_REQUIRED'
  const hasAuthoredSubtitles = clips.some((clip) => clip.kind === 'subtitle')
  if (sources.size !== used.size || (hasAuthoredSubtitles && subtitles > 0))
    return 'FLOW_TIMELINE_INPUT_UNUSED'
  return clips.length + subtitles > TIMELINE_LIMITS.maxClips ? 'FLOW_TIMELINE_CLIP_LIMIT' : null
}

/** A Flow receipt must never turn an earlier renderer output into the current delivery. */
export function projectCurrentFlowLocalMediaOutput(
  shape: NodeShape,
  portId: string
): NodeValue | undefined {
  const run = shape.meta?.nodeRun as { runId?: string; outputPorts?: string[] } | undefined
  if (
    readStoredNodeRunStatus(run) !== 'success' ||
    !run?.runId ||
    !run.outputPorts?.includes(portId)
  )
    return undefined
  if (shape.props.nodeType === 'timeline' && portId === 'out-video') {
    const media = parseMediaResultCollection(shape.meta?.nodeResult ?? '')?.results.at(-1)
    if (media?.runId !== run.runId) return undefined
    return { kind: 'video', mediaId: media.mediaId, mediaPath: media.mediaPath, mime: media.mime }
  }
  if (shape.props.nodeType === 'asr-subtitle' && ['out-subtitle', 'out-text'].includes(portId)) {
    try {
      const extra = JSON.parse(shape.meta?.nodeExtra ?? '{}')
      const result = JSON.parse(shape.meta?.nodeResult ?? '{}')
      const subtitle = extra['out-subtitle']
      if (
        extra.asrRunId !== run.runId ||
        result.runId !== run.runId ||
        result.kind !== 'text' ||
        typeof result.text !== 'string' ||
        !result.text.trim() ||
        !validateNodeSchema(subtitleSchema, subtitle).ok ||
        result.text.trim() !== subtitle.text.trim()
      )
        return undefined
      return portId === 'out-subtitle'
        ? { kind: 'json', data: subtitle }
        : { kind: 'text', text: result.text.trim() }
    } catch {
      return undefined
    }
  }
  return undefined
}
