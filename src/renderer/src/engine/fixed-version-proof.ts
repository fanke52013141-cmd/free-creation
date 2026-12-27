import { atom, type Editor } from 'tldraw'
import type { NodeCardShape } from '../canvas/NodeCardShape'
import { nodeLifetime } from './node-lifetime'
import { AgentFlowAssetRefSchema } from '@shared/agent-flow/node-contracts'
import { readPinnedOutputs } from '@shared/engine/deterministic-projections'
import { matchesPinnedAsset } from '@shared/engine/output-visibility'

type VersionProof = { ref: unknown; pin: unknown; owner: unknown; valid: boolean }
export type VersionProofs = Map<string, VersionProof>

export function sameFixedBinding(shape: NodeCardShape, proof: VersionProof | undefined): boolean {
  return Boolean(
    proof?.valid &&
    proof.ref === shape.meta.flowAssetRef &&
    proof.pin === shape.meta.pinnedOutput &&
    proof.owner === shape.meta.flowAssetProjectId
  )
}
export async function verifyFixedVersion(
  projectId: string,
  shape: NodeCardShape
): Promise<VersionProof> {
  const { flowAssetRef: ref, pinnedOutput: pin, flowAssetProjectId: owner } = shape.meta
  const result = { ref, pin, owner, valid: false }
  if (typeof ref !== 'string' || (owner && owner !== projectId)) return result
  try {
    const parsed = AgentFlowAssetRefSchema.parse(JSON.parse(ref))
    const snapshot = readPinnedOutputs(pin)
    if (!snapshot || typeof window.api?.readFlowAsset !== 'function') return result
    const r = await window.api.readFlowAsset({ projectId, versionId: parsed.versionId })
    if (r.ok) result.valid = matchesPinnedAsset(projectId, parsed, snapshot, r.data)
  } catch {
    /* Missing data means this exact reference is unavailable. */
  }
  return result
}

type Preview = {
  editor: Editor
  projectId: string
  pin: unknown
  ref: unknown
  owner: unknown
  live: () => boolean
  get: () => boolean
}
const previewByShape = new WeakMap<NodeCardShape, Preview>()
/** Only display reads may cache an immutable proof, scoped to the active shape incarnation.
 * A task always revalidates pins through the main process before admitting a consumer. */
export function previewFixedVersion(
  editor: Editor,
  projectId: string | undefined,
  shape: NodeCardShape
): boolean {
  if (!projectId) return false
  const { flowAssetRef: ref, pinnedOutput: pin, flowAssetProjectId: owner } = shape.meta
  const existing = previewByShape.get(shape)
  if (
    existing &&
    existing.editor === editor &&
    existing.projectId === projectId &&
    existing.ref === ref &&
    existing.pin === pin &&
    existing.owner === owner &&
    existing.live()
  )
    return existing.get()
  const live = nodeLifetime(editor, shape.id),
    state = atom<boolean>('fixed asset version proof', false)
  const entry = { editor, projectId, ref, pin, owner, live, get: () => state.get() }
  previewByShape.set(shape, entry)
  void Promise.resolve()
    .then(async () => {
      const proof = await verifyFixedVersion(projectId, shape)
      if (previewByShape.get(shape) === entry && live()) state.set(sameFixedBinding(shape, proof))
    })
    .catch(() => {})
  return state.get()
}
