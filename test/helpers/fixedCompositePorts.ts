import { nodeContract } from '@shared/agent-access/node-contracts'
import { compositePortTypeSchema, type CompositeGraphNode } from '@shared/composite/manifest'

// These are new v2 compositions, not historical publications. Freeze the same
// registered input/output contracts as a newly saved graph before scheduling.
export function fixedPorts(nodeType: string, version: number): NonNullable<CompositeGraphNode['ports']> {
  const contract = nodeContract(nodeType)
  if (!contract || contract.contractVersion !== version) throw Error('Unregistered fixture contract: ' + nodeType)
  return [...contract.ports.in, ...contract.ports.out].map(port => {
    const schema = port.schema?.match(/^(.+)@(\d+)$/)
    if (port.schema && !schema) throw Error('Invalid fixture schema: ' + port.schema)
    return { id: port.id, name: port.name || port.id, dir: port.dir,
      type: compositePortTypeSchema.parse(port.type), required: port.required, cardinality: port.cardinality,
      ...(schema ? { schemaRef: { id: schema[1], version: Number(schema[2]) } } : {}) }
  })
}
