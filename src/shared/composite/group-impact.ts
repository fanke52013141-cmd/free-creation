import type { CompositeManifest } from './manifest'
import { resolvedCompositeNodePorts } from './node-snapshot'
import { readCompositeInstanceConfig } from './instance-config'
import { compositeDefaultInputValue } from './public-values'
import { fixedCompositeInput } from './effective-inputs'

type Lookup = (id: string, version: string) => CompositeManifest | null
type Supply = { roots: string[]; alternative: boolean }
interface Group extends Supply { nodeId: string }

/** Map public inputs to group memberships at each fixed occurrence, not per capability ID.
 * A possibly-producing internal edge is deliberately not evidence that an empty assignment fails. */
function groups(manifest: CompositeManifest, lookup?: Lookup): Group[] {
  const result: Group[] = []
  function visit(m: CompositeManifest, origins: Map<string, Supply>, path: string[], seen: Set<string>): void {
    const key = JSON.stringify([m.capabilityId,m.version])
    if (m.runtimeVersion !== 2 || seen.has(key) || seen.size >= 32) return // admission and expansion guards diagnose these
    const ancestors = new Set(seen).add(key)
    for (const node of m.graph.nodes) {
      const incoming = new Map<string, Supply>()
      for (const input of m.inputs) {
        const origin = origins.get('in-' + input.id)
        for (const target of input.targets.filter(t => t.nodeId === node.id)) {
          const supply = incoming.get(target.portId) ?? { roots: [], alternative: false }
          supply.roots.push(...(origin?.roots ?? []))
          supply.alternative ||= !!origin?.alternative || compositeDefaultInputValue(input) !== null
          incoming.set(target.portId, supply)
        }
      }
      for (const edge of m.graph.edges.filter(e => e.to.nodeId === node.id)) {
        const supply = incoming.get(edge.to.portId) ?? { roots: [], alternative: false }
        supply.alternative = true
        incoming.set(edge.to.portId, supply)
      }
      const here = [...path, node.id]
      if (node.nodeType === 'composite') {
        const binding = readCompositeInstanceConfig(node.config)
        const child = binding?.kind === 'inline' ? binding.manifest :
          binding?.kind === 'reference' ? lookup?.(binding.ref.capabilityId,binding.ref.version) : null
        if (child) visit(child, incoming, here, ancestors)
        continue
      }
      const local = new Map<string, Group>()
      for (const port of resolvedCompositeNodePorts(node) ?? []) {
        if (port.dir !== 'in' || !port.exclusiveGroup) continue
        const group = local.get(port.exclusiveGroup) ?? { nodeId: here[0]!, roots: [], alternative: false }
        const supply = incoming.get(port.id)
        group.roots.push(...(supply?.roots ?? []))
        group.alternative ||= !!supply?.alternative || fixedCompositeInput(node,port)
        local.set(port.exclusiveGroup,group)
      }
      for (const group of local.values()) if (group.roots.length) result.push(group)
    }
  }
  visit(manifest,new Map(manifest.inputs.map(input => ['in-' + input.id, { roots: ['in-' + input.id], alternative: false }])),[],new Set())
  return result
}

function pairForbidden(group: Group, left: string, right: string): boolean {
  return left === right ? group.roots.filter(id => id === left).length > 1 :
    group.roots.includes(left) && group.roots.includes(right)
}

/** Return new *old-call* obligations only. A new optional alias in a group is not by itself breaking. */
export function narrowedExclusiveGroups(previous: CompositeManifest, next: CompositeManifest, lookup?: Lookup): Group[] {
  const old = groups(previous,lookup)
  const oldIds = new Set(previous.inputs.map(input=>'in-'+input.id))
  return groups(next,lookup).filter(group => {
    const members = group.roots.filter(id => oldIds.has(id))
    for (let i=0; i<members.length; i++) for (let j=i+1; j<members.length; j++) {
      const left=members[i]!, right=members[j]!
      if (!old.some(item=>pairForbidden(item,left,right))) return true
    }
    // An empty group can be a new caller obligation even when only one existing port is exposed.
    return !group.alternative &&
      !previous.inputs.some(input=>members.includes('in-'+input.id) && (input.required || compositeDefaultInputValue(input)!==null)) &&
      !old.some(item=>!item.alternative && item.roots.every(id=>group.roots.includes(id)))
  })
}
