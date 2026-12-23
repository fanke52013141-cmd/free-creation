import { creativeFlows } from './creative'
import { complementaryFlows } from './complementary'
import type { OfficialFlowDefinition, OfficialFlowTemplate } from './types'

export type { OfficialFlowDefinition, OfficialFlowTemplate } from './types'

const catalog = [...creativeFlows, ...complementaryFlows]
const byId = new Map(catalog.map((definition) => [definition.id, definition]))

/** Official entries are versioned blueprints, not user records or published composite capabilities. */
export function isOfficialFlowId(id: string): boolean {
  return byId.has(id)
}

function copyDefinition(definition: OfficialFlowDefinition): OfficialFlowTemplate {
  return {
    ...definition,
    createdAt: 0, // built in, not created on the user's machine
    nodeCount: definition.nodes.length,
    nodes: definition.nodes.map(node => ({ ...node })),
    edges: definition.edges.map(edge => ({ ...edge }))
  }
}

export function getOfficialFlowTemplate(id: string): OfficialFlowTemplate | undefined {
  const definition = byId.get(id)
  return definition && copyDefinition(definition)
}

export function listOfficialFlowTemplates(): OfficialFlowTemplate[] {
  return catalog.map(copyDefinition)
}
