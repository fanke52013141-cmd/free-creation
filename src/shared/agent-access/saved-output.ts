import type { ProjectFile } from '../types'
import type { NodeShape } from '../engine/executor-types'
import type { RawNodeOutputs } from '../engine/values'
import type { FlowAssetVersion } from '../agent-flow/assets'
import { computeInputFingerprint, packetFingerprintSources } from '../engine/input-fingerprint'
import { readStoredNodeRunStatus } from '../engine/run-status'
import { DETERMINISTIC_PROJECTIONS } from '../engine/deterministic-projections'
import {
  visibleOutputs,
  checksPublishedInputFingerprint,
  matchesPinnedAsset
} from '../engine/output-visibility'
import { buildProjectionShape, DETERMINISTIC_OUTPUT_SOURCES } from './run-ops'

export function savedNodeOutputs(
  file: ProjectFile,
  id: string,
  asset: (version: string) => FlowAssetVersion | undefined,
  routed?: (
    node: string,
    receipt: Record<string, unknown>,
    candidate: RawNodeOutputs
  ) => readonly string[] | undefined,
  isCurrent?: (nodeId: string) => boolean
): RawNodeOutputs {
  const seen = new Set<string>(),
    cache = new Map<string, RawNodeOutputs>()
  function read(nodeId: string): RawNodeOutputs {
    if (isCurrent && !isCurrent(nodeId)) return {}
    if (cache.has(nodeId)) return cache.get(nodeId)!
    if (seen.has(nodeId)) return {}
    const n = file.nodes.find((p) => p.id === nodeId),
      raw = buildProjectionShape(file, nodeId)
    if (!n || !raw) return {}
    const project = DETERMINISTIC_PROJECTIONS[n.type]
    if (!project) return {}
    const shape = raw as unknown as NodeShape
    seen.add(nodeId)
    try {
      const view = visibleOutputs(
        shape,
        DETERMINISTIC_OUTPUT_SOURCES[n.type],
        () => project(shape),
        { projectId: file.meta.id }
      )
      let result = view.outputs
      if (view.kind === 'pinned' && raw.meta.flowAssetRef != null) {
        try {
          const ref = JSON.parse(String(raw.meta.flowAssetRef))
          if (!matchesPinnedAsset(file.meta.id, ref, result, asset(ref.versionId))) result = {}
        } catch {
          result = {}
        }
      } else if (
        view.kind === 'normal' &&
        checksPublishedInputFingerprint(n.type) &&
        readStoredNodeRunStatus(raw.meta.nodeRun) === 'success'
      ) {
        const r = raw.meta.nodeRun as Record<string, unknown>
        let edges = file.edges.filter((e) => e.to.nodeId === nodeId)
        const fields = {
          contractVersion: n.contractVersion ?? 0,
          config: shape.props.config,
          text: shape.props.text
        }
        let stale = false
        if (
          r.effectiveInputPlanHash &&
          typeof r.frozenInputTopologyHash === 'string' &&
          Array.isArray(r.frozenInputEdgeIds)
        ) {
          const map = new Map(edges.map((e) => [e.id, e]))
          const sources = r.frozenInputEdgeIds.map((id) => {
            const e = map.get(id)
            return {
              nodeId: e?.from.nodeId ?? '',
              sourcePortId: e?.from.portId ?? '',
              portId: e?.to.portId ?? '',
              value: id
            }
          })
          stale = computeInputFingerprint({ ...fields, sources }) !== r.frozenInputTopologyHash
        } else if (typeof r.inputFingerprint === 'string') {
          const ids = routed?.(nodeId, r, result)
          if (ids) {
            const chosen = new Set(ids)
            edges = edges.filter((e) => chosen.has(e.id))
            stale = chosen.size !== edges.length || chosen.size !== ids.length
          }
          const packets = new Map<
              string,
              Array<{ source: { nodeId: string; portId: string }; value: unknown }>
            >(),
            used = new Set<string>()
          for (const e of edges.sort(
            (a, b) => (a.connectOrder ?? Infinity) - (b.connectOrder ?? Infinity)
          )) {
            const tag = JSON.stringify([e.from.nodeId, e.from.portId, e.to.portId])
            if (used.has(tag)) continue
            used.add(tag)
            const group = packets.get(e.to.portId) ?? []
            group.push({ source: e.from, value: read(e.from.nodeId)[e.from.portId] })
            packets.set(e.to.portId, group)
          }
          stale ||=
            computeInputFingerprint({ ...fields, sources: packetFingerprintSources(packets) }) !==
            r.inputFingerprint
        }
        if (stale)
          result =
            n.type === 'text' && shape.props.text.trim()
              ? { 'out-text': { kind: 'text', text: shape.props.text.trim() } }
              : {}
      }
      cache.set(nodeId, result)
      return result
    } finally {
      seen.delete(nodeId)
    }
  }
  return read(id)
}
