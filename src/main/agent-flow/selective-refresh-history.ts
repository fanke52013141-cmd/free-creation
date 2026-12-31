import { z } from 'zod'
import { AgentFlowAssetRefSchema } from '../../shared/agent-flow/asset-ref'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { StageDeliveryRecordSchema } from '../../shared/agent-flow/stage-contracts'
import { HostedEffectiveInputPlanReceiptSchema } from '../../shared/agent-flow/host-effective-input-contract'
import { flowBusinessGraph } from '../../shared/agent-flow/scoped-graph-contract'
import { readHostedInputProjections } from './host-effective-input-plan'
import type { CoordinationRun } from './coordination-store'
import type { FlowAssetStore } from './asset-store'
import type { ProjectFile } from '../../shared/types'
import { projectSemanticRevision } from './command-intent'

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
export const HistoricalRefreshInputRefsSchema = z
  .object({
    nodeId: id,
    stageKey: id,
    taskId: id,
    refs: z
      .array(
        z.object({ sourceStageKey: id, sourceNodeId: id, ref: AgentFlowAssetRefSchema }).strict()
      )
      .max(128)
  })
  .strict()
export type HistoricalRefreshInputRefs = z.infer<typeof HistoricalRefreshInputRefsSchema>
const same = (a: unknown, b: unknown): boolean => canonicalFlowJson(a) === canonicalFlowJson(b)

/** The logical stage and the physical tool which owns its immutable ref may differ. */
export function ownsHistoricalRefreshSource(
  run: CoordinationRun,
  sourceNodeId: string,
  physicalNodeId: string
): boolean {
  const graph = run.config.graph
  return (
    !!graph &&
    run.scopeIds.includes(sourceNodeId) &&
    run.scopeIds.includes(physicalNodeId) &&
    flowBusinessGraph(graph).nodes.some((n) => n.nodeId === sourceNodeId) &&
    (sourceNodeId === physicalNodeId ||
      graph.nodes.some((n) => n.nodeId === physicalNodeId && n.toolOf === sourceNodeId))
  )
}

/** Freeze only already-authoritative version identities before removing stale child routing bindings.
 * Never persist the historical context manifest, prompts, projected input text, or recipient grants.
 * Missing or damaged evidence stays absent; no partial list is presented as complete.
 */
export function captureHistoricalRefreshInputs(
  run: CoordinationRun,
  approved: readonly string[],
  assets: FlowAssetStore,
  file: ProjectFile
): HistoricalRefreshInputRefs[] {
  const result: HistoricalRefreshInputRefs[] = []
  let total = 0
  if (
    file.meta.id !== run.projectId ||
    !run.config.graph ||
    run.config.graph.inputProtocol !== 'scoped-v2'
  )
    return result
  const semanticRevision = projectSemanticRevision(file)
  for (const nodeId of approved) {
    try {
      if (!run.stageRefreshRequired?.includes(nodeId) || !run.scopeIds.includes(nodeId)) continue
      const records = (run.stageDeliveries ?? []).filter(
        (r) => r.nodeId === nodeId && r.stale && r.staleReason === 'upstream_revision'
      )
      if (records.length !== 1) continue
      const record = StageDeliveryRecordSchema.parse(records[0])
      if (record.definitionRevision !== `sha256:${run.scopeRevision}`) continue
      const children = run.children.filter((c) => c.nodeId === nodeId && c.taskId === record.taskId)
      if (
        children.length !== 1 ||
        children[0].state !== 'completed' ||
        !same(children[0].outputs, record.outputRefs)
      )
        continue
      assets.resolveInputs(run.projectId, record.outputRefs)
      const hosted = HostedEffectiveInputPlanReceiptSchema.parse(children[0].effectiveInputPlan)
      if (hosted.receipt.scope.stageKey !== record.stageKey) continue
      // Verify the original plan and each fixed source/content hash using the actual host reader.
      readHostedInputProjections(
        hosted,
        {
          projectId: run.projectId,
          runId: run.taskId,
          taskId: record.taskId,
          definitionRevision: semanticRevision
        },
        (ref) => assets.resolveInputs(run.projectId, [ref])[0].value
      )
      const refs: HistoricalRefreshInputRefs['refs'] = []
      for (const [i, e] of hosted.receipt.entries.entries()) {
        const owner = hosted.bindings[i].sourceNodeId
        if (!ownsHistoricalRefreshSource(run, owner, e.ref.sourceNodeId))
          throw Error('UNVERIFIED_REFRESH_HISTORY')
        const source = { sourceStageKey: e.sourceStageKey, sourceNodeId: owner, ref: e.ref }
        if (!refs.some((r) => same(r, source))) refs.push(source)
      }
      if (total + refs.length > 128) continue
      result.push(
        HistoricalRefreshInputRefsSchema.parse({
          nodeId,
          stageKey: record.stageKey,
          taskId: record.taskId,
          refs
        })
      )
      total += refs.length
    } catch {
      // Nothing here authorizes refresh or changes execution. The UI can show that input history
      // is not verified while retaining the separately proven formal output.
    }
  }
  return result
}
