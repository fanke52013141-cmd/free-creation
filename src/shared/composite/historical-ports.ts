import { COMPOSITE_PORT_TYPES, type CompositeManifest, type CompositeGraphNode } from './manifest'
import { readCompositeInstanceRef, readCompositeManifest } from './outputs'
import { resolvedCompositeNodePorts, verifyCompositeNodeSnapshot } from './node-snapshot'
import { nodeSchemaRegistered } from '../node-schemas'
import { validateCompositeManifest } from './validate'

type Lookup = (id: string, version: string) => CompositeManifest | null

export const hasOmittedRuntimePorts = (manifest: CompositeManifest): boolean =>
  manifest.runtimeVersion === 2 && manifest.graph.nodes.some((node) => node.ports === undefined)

/** Only visit a closure that has already passed the fixed expansion/identity/budget gate.
 * Inline children must also individually retain a verified publication before recovery. */
export function historicalPortGraphs(
  root: CompositeManifest,
  resolve: Lookup
): CompositeManifest[] {
  const graphs: CompositeManifest[] = []
  const visited = new Set<CompositeManifest>()
  const visit = (manifest: CompositeManifest): void => {
    if (visited.has(manifest)) return
    visited.add(manifest)
    if (hasOmittedRuntimePorts(manifest)) graphs.push(manifest)
    for (const node of manifest.graph.nodes) {
      if (node.nodeType !== 'composite') continue
      const ref = readCompositeInstanceRef(node.config)
      const child = ref
        ? resolve(ref.capabilityId, ref.version)
        : readCompositeManifest(node.config)
      if (child) visit(child)
    }
  }
  visit(root)
  return graphs
}

/** Validate a disposable projection, never change the manifest that defines identity,
 * persistence, execution, retries or checkpoint ownership. The caller proves the
 * original publication's exact body/hash before using this compatibility path. */
export function validateRecoveredPortBoundary(
  manifest: CompositeManifest,
  resolve: Lookup
): boolean {
  if (!hasOmittedRuntimePorts(manifest)) return true
  const nodes: CompositeGraphNode[] = []
  for (const [index, node] of manifest.graph.nodes.entries()) {
    if (
      verifyCompositeNodeSnapshot(node, `graph.nodes[${index}]`, resolve, {
        allowOmittedSnapshot: true
      }).length
    )
      return false
    if (node.ports !== undefined) {
      nodes.push(node)
      continue
    }
    const ports = resolvedCompositeNodePorts(node, resolve)
    if (!ports) return false
    const declared: NonNullable<CompositeGraphNode['ports']> = []
    for (const port of ports) {
      const type = COMPOSITE_PORT_TYPES.find((kind) => kind === port.type)
      if (!type) return false
      const schema = port.schema?.match(/^(.+)@(\d+)$/)
      const schemaRef = schema ? { id: schema[1]!, version: Number(schema[2]) } : undefined
      if ((type === 'json' || port.schema) && (!schemaRef || !nodeSchemaRegistered(schemaRef)))
        return false
      declared.push({
        id: port.id,
        name: port.name || port.id,
        dir: port.dir,
        type,
        required: port.required,
        cardinality: port.cardinality,
        ...(schemaRef ? { schemaRef } : {})
      })
    }
    nodes.push({ ...node, ports: declared })
  }
  // Keep every persisted mapping, edge, order, dependency and explicit snapshot
  // assertion, so an omitted snapshot does not permit guessing invalid endpoints.
  return validateCompositeManifest({ ...manifest, graph: { ...manifest.graph, nodes } }).ok
}
