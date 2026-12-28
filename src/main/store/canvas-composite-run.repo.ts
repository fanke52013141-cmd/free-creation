import { createHash } from 'node:crypto'
import { canonicalCompositeJson } from '../../shared/composite/manifest'
import { readCompositeCanvasBinding } from '../../shared/composite/instance-config'
import { CompositePublishError } from '../../shared/composite/errors'
import { getDb } from './db'
import { getProject, inspectProjectForCompositeMutation } from './projects.repo'
import { getVerifiedCompositeVersion } from './composite.repo'
import { createCompositeRun } from './composite-run.repo'

/** The renderer may have captured A while a separate process commits B. Reading
 * the committed canvas binding and claiming the run must share one SQLite write
 * transaction with the competing save's final version/busy check. No network I/O. */
export function startCanvasCompositeRun(input: Parameters<typeof createCompositeRun>[0]): ReturnType<typeof createCompositeRun> {
  if (!input.instanceNodeId) return createCompositeRun(input)
  const db = getDb()
  return db.transaction(() => {
    // Only registered project identifiers may be used to locate a canvas on disk.
    const project = getProject(input.projectId) ? inspectProjectForCompositeMutation(input.projectId) : null
    const node = project?.nodes.find(n => n.id === input.instanceNodeId)
    // Nested virtual node IDs are local to a frozen, already-running parent.
    // A real canvas node always must match; an arbitrary parent string is not a grant.
    const virtualChild = !node && input.parentRunId && db.prepare(
      "SELECT 1 FROM composite_runs WHERE id=? AND project_id=? AND status='running'"
    ).get(input.parentRunId,input.projectId)
    if (virtualChild) return createCompositeRun(input)
    const binding = node?.type === 'composite'
      ? readCompositeCanvasBinding(typeof node.params?.config === 'string' ? node.params.config : undefined, node.meta)
      : null
    const fixed = binding?.kind === 'inline'
      ? {capabilityId: binding.manifest.capabilityId, version: binding.manifest.version,
         contentHash: createHash('sha256').update(canonicalCompositeJson(binding.manifest),'utf8').digest('hex')}
      : binding?.kind === 'reference' ? getVerifiedCompositeVersion(binding.ref.capabilityId,binding.ref.version,db) : null
    if (!fixed || fixed.capabilityId !== input.capabilityId || fixed.version !== input.capabilityVersion ||
        fixed.contentHash !== input.contentHash || (binding?.kind === 'reference' && binding.ref.contentHash !== undefined &&
        binding.ref.contentHash !== fixed.contentHash))
      throw new CompositePublishError('STORAGE_INCONSISTENT', '当前画布上的节点流固定版本已更改，请重新打开并运行')
    return createCompositeRun(input)
  }).immediate()
}
