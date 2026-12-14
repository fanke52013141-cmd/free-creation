import type { ContractOutputs } from '@shared/engine/inputs'
import { computeInputFingerprint } from '@shared/engine/input-fingerprint'
import type { IterationGraphPlan } from './topology'

/**
 * Only stable business inputs matter. Do not include layout, transient run IDs,
 * timestamps, or the item list (each item is checked separately for safe reuse).
 */
export function iterationBodyFingerprint(
  plan: IterationGraphPlan,
  loopId: string,
  outputs: ReadonlyMap<string, ContractOutputs>
): string {
  const body = plan.bodies.get(loopId)
  const nodes = [...(body?.members ?? [])].sort().map((id) => {
    const node = plan.byId.get(id)!
    let config: unknown = node.params.config ?? ''
    if (typeof config === 'string' && config) {
      try {
        config = JSON.parse(config)
      } catch {
        /* retain unfinished config verbatim */
      }
    }
    const edges = (plan.incoming.get(id) ?? [])
      .slice()
      .sort(
        (a, b) =>
          a.to.portId.localeCompare(b.to.portId) ||
          (a.connectOrder ?? Infinity) - (b.connectOrder ?? Infinity)
      )
    const inputs = edges.map(({ from, to }) => {
      const external = from.nodeId !== loopId && !body!.members.has(from.nodeId)
      const packet = external ? outputs.get(from.nodeId)?.[from.portId] : undefined
      return {
        from,
        port: to.portId,
        ...(external
          ? {
              value: packet?.value,
              schema: packet?.schema,
              assetId: packet?.source.assetId,
              versionId: packet?.source.versionId
            }
          : {})
      }
    })
    return {
      id,
      type: node.type,
      contract: node.contractVersion,
      config,
      content: node.content,
      ports: node.ports.map(({ id, dir, type, schema, cardinality }) => ({
        id,
        dir,
        type,
        schema,
        cardinality
      })),
      inputs
    }
  })
  return (
    'iter2:' +
    computeInputFingerprint({
      contractVersion: 2,
      config: JSON.stringify({ loopId, nodes }),
      text: '',
      sources: []
    })
  )
}
