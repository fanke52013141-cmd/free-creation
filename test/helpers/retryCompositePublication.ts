// Current V2 retry fixtures must not borrow the historical omission exception.
// Build the exact registered contract and exercise the real durable publisher.
import { expect } from 'vitest'
import { nodeContract } from '@shared/agent-access/node-contracts'
import { COMPOSITE_PORT_TYPES, type CompositeManifest } from '@shared/composite/manifest'
import { getVerifiedCompositeVersion, publishCompositeVersion } from '../../src/main/store/composite.repo'

export async function publishCurrentRetryComposite(template: CompositeManifest) {
  const manifest=structuredClone(template)
  const node=manifest.graph.nodes[0]!
  const contract=nodeContract(node.nodeType)!
  expect(contract.contractVersion).toBe(node.contractVersion)
  node.ports=[...contract.ports.in,...contract.ports.out].map(port=>{
    const type=COMPOSITE_PORT_TYPES.find(entry=>entry===port.type)
    if(!type)throw Error('Fixture node port is not publishable')
    const schema=port.schema?.match(/^(.+)@(\d+)$/)
    if(port.schema&&!schema)throw Error('Fixture node port lacks registered schema identity')
    return {id:port.id,name:port.name||port.id,dir:port.dir,type,required:port.required,cardinality:port.cardinality,
      ...(schema?{schemaRef:{id:schema[1],version:Number(schema[2])}}:{})}
  })
  manifest.dependencies=[{kind:'node',id:node.nodeType,contractVersion:node.contractVersion}]
  for(const port of [...manifest.inputs,...manifest.outputs])if(port.type==='json'){
    port.schemaRef={id:'json.any',version:1}
  }
  const published=await publishCompositeVersion(manifest)
  expect(published.created).toBe(true)
  const fixed=getVerifiedCompositeVersion(manifest.capabilityId,manifest.version)!
  expect(fixed).toEqual(published.record)
  expect(fixed.manifest.graph.nodes[0]!.ports).toEqual(node.ports)
  return {manifest:fixed.manifest,ref:{capabilityId:fixed.capabilityId,version:fixed.version,contentHash:fixed.contentHash}}
}
