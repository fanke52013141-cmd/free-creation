import type { NodeShape } from './executor-types'
import type { RawNodeOutputs } from './values'
import type { FlowAssetVersion } from '../agent-flow/assets'
import { AgentFlowAssetRefSchema } from '../agent-flow/node-contracts'
import { canonicalFlowJson } from '../agent-flow/semantic-revision'
import { readStoredNodeRunStatus } from './run-status'
import { readPinnedOutputs } from './deterministic-projections'
import { isLegacyArchivedExecutionResult } from './archived-execution-result'

export function checksPublishedInputFingerprint(type: string): boolean {
  return type === 'processor' || type === 'ai-process' || type === 'text'
}
export function matchesPinnedAsset(
  projectId: string,
  raw: unknown,
  outputs: RawNodeOutputs,
  version?: FlowAssetVersion
): boolean {
  const ref = AgentFlowAssetRefSchema.safeParse(raw)
  if (
    !ref.success ||
    !version ||
    version.projectId !== projectId ||
    canonicalFlowJson(version.ref) !== canonicalFlowJson(ref.data)
  )
    return false
  const entries = Object.entries(outputs)
  if (entries.length !== 1) return false
  const pinned = entries[0][1],
    value = version.value
  if (!pinned || pinned.kind !== value.kind) return false
  if ('mediaId' in value && 'mediaId' in pinned)
    return (
      value.mediaId === pinned.mediaId &&
      value.mediaPath === pinned.mediaPath &&
      value.mime === pinned.mime &&
      value.contentSha256 === pinned.contentSha256
    )
  return canonicalFlowJson(pinned) === canonicalFlowJson(value)
}
// A detached composite explicitly clears both fields to ''. That is not a Flow asset.
export function hasFixedFlowAssetMarker(meta: Record<string, unknown> | undefined): boolean {
  return (meta?.flowAssetRef != null && meta.flowAssetRef !== '') ||
    (meta?.flowAssetProjectId != null && meta.flowAssetProjectId !== '')
}
const FIXED_PORTS: Readonly<Record<string, string>> = {
  text: 'out-text', json: 'out-json', image: 'out-image', 'video-asset': 'out-video', audio: 'out-audio'
}
export function visibleOutputs(
  shape: NodeShape,
  source: string | undefined,
  project: () => RawNodeOutputs,
  options: { stale?: boolean; projectId?: string; committedHistory?: boolean } = {}
): { outputs: RawNodeOutputs; kind: 'pinned' | 'normal' | 'blocked' } {
  const meta = shape.meta as Record<string, unknown> | undefined
  const fixed = hasFixedFlowAssetMarker(meta)
  if (fixed && (typeof meta?.flowAssetRef !== 'string' || !meta.flowAssetRef || !meta.pinnedOutput))
    return { outputs: {}, kind: 'blocked' }
  if (meta?.pinnedOutput != null) {
    const pinned = readPinnedOutputs(meta.pinnedOutput)
    if (!pinned && meta.pinnedOutput !== '') return { outputs: {}, kind: 'blocked' }
    if (pinned) {
      if (fixed) {
        try {
          const ref = AgentFlowAssetRefSchema.safeParse(JSON.parse(String(meta.flowAssetRef)))
          if (
            !ref.success ||
            Object.keys(pinned).length !== 1 ||
            !pinned[FIXED_PORTS[shape.props.nodeType]] ||
            (options.projectId &&
              meta.flowAssetProjectId != null &&
              meta.flowAssetProjectId !== options.projectId)
          )
            return { outputs: {}, kind: 'blocked' }
        } catch {
          return { outputs: {}, kind: 'blocked' }
        }
      }
      return { outputs: pinned, kind: 'pinned' }
    }
  }
  if (isLegacyArchivedExecutionResult(shape)) return { outputs: {}, kind: 'blocked' }
  if (options.committedHistory) return { outputs: project(), kind: 'normal' }
  const raw = meta?.nodeRun,
    status = readStoredNodeRunStatus(raw)
  if (shape.props.nodeType === 'text' && (status !== 'success' || options.stale)) {
    const text = shape.props.text.trim()
    return { outputs: text ? { 'out-text': { kind: 'text', text } } : {}, kind: 'normal' }
  }
  if ((source !== 'document' && raw != null && status !== 'success') || options.stale)
    return { outputs: {}, kind: 'blocked' }
  const outputs = project()
  // A retained successful AI result may no longer match the selected mode or schema;
  // it is not evidence that the formerly connected port is legitimately absent.
  if (
    shape.props.nodeType === 'ai-process' &&
    status === 'success' &&
    meta?.nodeResult &&
    !Object.keys(outputs).length
  )
    return { outputs: {}, kind: 'blocked' }
  return { outputs, kind: 'normal' }
}
