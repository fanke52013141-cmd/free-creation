import {
  flowNodeCapabilityRef,
  resolveFlowNodeDimensions,
  FlowGraphSchema,
  type FlowNode
} from './flow-graph'
import { findCapability, type CapabilityDescriptor } from './capability-catalog'

/** A deliberately limited pre-export dependency inventory, NOT an executable package.
 * No source-controlled free strings enter the output. Fixed global capability/skill names
 * must be explicitly exportable by the trusted catalog, not merely installed locally.
 * Unknown/local dependencies produce rebinding slots (not guessed replacements).
 */
export type TrustedExportCatalog = {
  caps: readonly CapabilityDescriptor[]
  publicCapabilityIds: ReadonlySet<string>
  publicSkillPins: ReadonlySet<string>
}
type Inventory = {
  required: Array<{
    stage: string
    kind: FlowNode['kind']
    executor: string
    decider: string
    owner?: string
    role?: string
    requiresSpecialistBinding?: true
    requiresConfigurationBinding?: true
    requiresMethodTextBinding?: true
    requiresReviewCriteria?: true
    requiresLocalPiMethod?: true
    requiresLocalMcpBinding?: true
    capability?: { kind: 'registered'; id: string; version: string } | { kind: 'rebind-capability' }
    skills?: (
      | { kind: 'registered'; id: string; version: string; contentHash: string }
      | { kind: 'rebind-method' }
    )[]
  }>
  entry: string
  exits: string[]
  edges: { from: string; to: string }[]
}
export function inventoryMethodBindings(raw: unknown, catalog: TrustedExportCatalog): Inventory {
  const result = FlowGraphSchema.safeParse(raw)
  if (!result.success) throw Error('METHOD_SOURCE_GRAPH_INVALID')
  const graph = result.data
  const stages = new Map(graph.nodes.map((n, i) => [n.nodeId, 'n' + i] as const))
  function ref(id: string): string {
    const key = stages.get(id)
    if (!key) throw Error('METHOD_REFERENCE_UNBOUND')
    return key
  }
  if (stages.size !== graph.nodes.length) throw Error('METHOD_DUPLICATE_SOURCE_ID')
  // Project-owned roles are not globally reusable names. Represent equality, not local identity.
  const roleKeys = new Map<string, string>()
  function role(id: string): string {
    if (!roleKeys.has(id)) roleKeys.set(id, 'r' + roleKeys.size)
    return roleKeys.get(id)!
  }
  const required = graph.nodes.map((n) => {
    const stage = ref(n.nodeId)
    const cap = flowNodeCapabilityRef(n),
      match = findCapability(catalog.caps, cap)
    let capability:
      | { kind: 'registered'; id: string; version: string }
      | { kind: 'rebind-capability' }
      | undefined
    if (cap) {
      const key = JSON.stringify([cap.id, cap.version])
      capability =
        cap.kind === 'node' && match?.agentSchedulable && catalog.publicCapabilityIds.has(key)
          ? { kind: 'registered', id: match.capabilityRef.id, version: match.capabilityRef.version }
          : { kind: 'rebind-capability' }
    }
    const skills = (n.professional?.method?.skills ?? []).map((p) => {
      const key = JSON.stringify([p.id, p.version, p.contentHash])
      return catalog.publicSkillPins.has(key)
        ? { kind: 'registered' as const, id: p.id, version: p.version, contentHash: p.contentHash }
        : { kind: 'rebind-method' as const }
    })
    return {
      stage,
      kind: n.kind,
      ...resolveFlowNodeDimensions(n),
      ...(n.toolOf ? { owner: ref(n.toolOf) } : {}),
      ...(n.humanRole ? { role: role(n.humanRole) } : {}),
      ...(n.modelDefinitionId ? { requiresSpecialistBinding: true as const } : {}),
      ...(n.params ? { requiresConfigurationBinding: true as const } : {}),
      ...(n.professional?.method?.instructions ? { requiresMethodTextBinding: true as const } : {}),
      ...(n.review ? { requiresReviewCriteria: true as const } : {}),
      ...(n.piSkillMethod ? { requiresLocalPiMethod: true as const } : {}),
      ...(n.flowMcpTool ? { requiresLocalMcpBinding: true as const } : {}),
      ...(capability ? { capability } : {}),
      ...(skills.length ? { skills } : {})
    }
  })
  return {
    required,
    entry: ref(graph.entry),
    exits: graph.exits.map(ref),
    edges: graph.edges.map((e) => ({ from: ref(e.from.nodeId), to: ref(e.to.nodeId) }))
  }
}
