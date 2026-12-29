import { canonicalCompositeJson } from '../../shared/composite/manifest'
import { compositeVersionKey, validateCompositeExpansion } from '../../shared/composite/expansion'
import {
  hasOmittedRuntimePorts,
  historicalPortGraphs,
  validateRecoveredPortBoundary
} from '../../shared/composite/historical-ports'
import { validateCompositeManifest } from '../../shared/composite/validate'
import type { CompositeVersionRecord } from '../../shared/composite/types'
import { compositeVersionIntact, getVerifiedCompositeVersion } from '../store/composite.repo'

/** External read/execute/retry/resume can recover only the same verified fixed data
 * the renderer will admit. Normal complete snapshots keep existing read semantics;
 * a missing reference still fails closed at the execution dependency gate. */
export function validateStoredCompositeRuntime(record: CompositeVersionRecord): boolean {
  if (!compositeVersionIntact(record)) return false
  const { manifest } = record
  const omitted = hasOmittedRuntimePorts(manifest)
  if (!omitted && !validateCompositeManifest(manifest).ok) return false
  const expansion = validateCompositeExpansion(manifest, (ref) =>
    getVerifiedCompositeVersion(ref.capabilityId, ref.version)
  )
  if (!expansion.ok) return !omitted
  const lookup = (id: string, version: string): CompositeManifestOrNull =>
    expansion.versions.get(compositeVersionKey(id, version))?.manifest ?? null
  for (const graph of historicalPortGraphs(manifest, lookup)) {
    const evidence =
      graph === manifest
        ? record
        : (expansion.versions.get(compositeVersionKey(graph.capabilityId, graph.version)) ??
          getVerifiedCompositeVersion(graph.capabilityId, graph.version))
    if (
      !evidence ||
      canonicalCompositeJson(evidence.manifest) !== canonicalCompositeJson(graph) ||
      !validateRecoveredPortBoundary(graph, lookup)
    )
      return false
  }
  return true
}
type CompositeManifestOrNull = CompositeVersionRecord['manifest'] | null
