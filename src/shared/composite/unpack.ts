import type { CanvasEdge, CanvasNode, PortDecl, ProjectFile } from '../types'
import { portPairCompatible } from '../port-compatibility'
import { compositeRuntimeVersion, type CompositeManifest } from './manifest'
import { planCompositeInputBindings } from './runtime'
import { compositeFanInRanks } from './fan-in-order'

type CanvasGraph = Pick<ProjectFile, 'nodes' | 'edges' | 'groups'>
type Endpoint = CanvasEdge['from']
type InputDestination = Endpoint & { afterInternal?: number }
type BoundLine = { edge: CanvasEdge; afterInternal?: number }

export class CompositeUnpackError extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}

interface UnpackInstance {
  node: CanvasNode
  manifest: CompositeManifest
}

/** Plans replacements in one graph, including edges between two removed instances. */
export function planCompositeUnpack(
  graph: CanvasGraph,
  instances: readonly UnpackInstance[],
  options: {
    nextId: () => string
    now: number
    resolvePorts: (
      nodeType: string,
      contractVersion?: number
    ) => { type: CanvasNode['type']; version: number; ports: PortDecl[] } | null
  }
): CanvasGraph & { replacements: ReadonlyMap<string, readonly CanvasNode[]> } {
  const fail = (reason: string): never => {
    throw new CompositeUnpackError(reason)
  }
  const unpacked = new Map<
    string,
    {
      nodes: CanvasNode[]
      inputs: Map<string, InputDestination[]>
      outputs: Map<string, Endpoint>
    }
  >()
  const innerEdges: CanvasEdge[] = []
  const defaultEdges: BoundLine[] = []
  const touchedIds = new Set<string>()
  const knownIds = new Set([...graph.nodes, ...graph.edges, ...graph.groups].map((item) => item.id))
  const nextId = (): string => {
    const id = options.nextId()
    if (knownIds.has(id)) return fail('duplicate-id')
    knownIds.add(id)
    return id
  }

  for (const { node, manifest } of instances) {
    if (unpacked.has(node.id) || node.type !== 'composite' || !graph.nodes.includes(node))
      return fail('invalid-instance')
    if (compositeRuntimeVersion(manifest) !== 2) return fail('legacy-runtime')
    if (manifest.executionPolicy?.requiresManualGate) return fail('manual-gate')
    const internalIds = new Map<string, string>()
    const nodes = manifest.graph.nodes.map((internal): CanvasNode => {
      const contract = options.resolvePorts(internal.nodeType, internal.contractVersion)
      if (!contract || contract.version !== internal.contractVersion)
        return fail('contract-version')
      if (internal.mediaRefs && internal.mediaRefs.length > 1) return fail('multiple-fixed-media')
      const id = nextId()
      internalIds.set(internal.id, id)
      const media = internal.mediaRefs?.[0]
      const ports: PortDecl[] =
        internal.ports?.map(({ schemaRef, ...port }) => ({
          ...port,
          description: port.name,
          ...(schemaRef ? { schema: schemaRef } : {})
        })) ?? contract.ports
      return {
        id,
        type: contract.type,
        contractVersion: contract.version,
        title: internal.title,
        x: node.x + internal.dx,
        y: node.y + internal.dy,
        w: internal.w,
        h: internal.h,
        ports,
        params: {
          ...(internal.config ? { config: internal.config } : {}),
          ...(media ? { mediaPath: media.mediaPath, mediaMime: media.mime } : {})
        },
        content: media
          ? { kind: 'media', mediaId: media.mediaId }
          : internal.text
            ? { kind: 'text', text: internal.text }
            : { kind: 'empty' },
        exec: { status: 'idle' },
        meta: { source: 'input', createdAt: options.now }
      }
    })
    const internalEndpoint = (endpoint: Endpoint): Endpoint => {
      const nodeId = internalIds.get(endpoint.nodeId)
      if (!nodeId) return fail('missing-internal-node')
      return { nodeId, portId: endpoint.portId }
    }
    for (const edge of manifest.graph.edges) {
      innerEdges.push({
        id: nextId(),
        from: internalEndpoint(edge.from),
        to: internalEndpoint(edge.to),
        ...(edge.order === undefined ? {} : { connectOrder: edge.order })
      })
    }
    const inputs = new Map(
      manifest.inputs.map((input) => ['in-' + input.id, input.targets.map((target) => ({
        ...internalEndpoint(target),
        ...(target.afterInternal !== undefined ? { afterInternal: target.afterInternal } : {})
      }))])
    )
    const outputs = new Map(
      manifest.outputs.map((output) => [`out-${output.id}`, internalEndpoint(output.source)])
    )
    const defaults = manifest.inputs.filter(
      (input) =>
        input.defaultValue !== undefined &&
        !graph.edges.some(
          (edge) => edge.to.nodeId === node.id && edge.to.portId === `in-${input.id}`
        )
    )
    const defaultPlan = planCompositeInputBindings({ ...manifest, inputs: defaults }, new Map())
    if (defaultPlan.issues.length) return fail('unsupported-default')
    const defaultSources = new Map<string, CanvasNode>()
    for (const binding of defaultPlan.bindings) {
      let source = defaultSources.get(binding.inputId)
      if (!source) {
        const contract = options.resolvePorts(binding.sourceNodeType)
        if (!contract) return fail('default-source-contract')
        const text =
          binding.value.kind === 'text' || binding.value.kind === 'markdown'
            ? binding.value.text
            : binding.value.kind === 'json'
              ? JSON.stringify(binding.value.data, null, 2)
              : undefined
        if (text === undefined) return fail('unsupported-default')
        source = {
          id: nextId(),
          type: contract.type,
          contractVersion: contract.version,
          title: binding.label,
          x: node.x - 380,
          y: node.y + defaultSources.size * 320,
          w: 340,
          h: 300,
          ports: contract.ports,
          params: {},
          content: { kind: 'text', text },
          exec: { status: 'idle' },
          meta: { source: 'input', createdAt: options.now }
        }
        nodes.push(source)
        defaultSources.set(binding.inputId, source)
      }
      defaultEdges.push({
        edge: {
          id: nextId(),
          from: { nodeId: source.id, portId: binding.sourcePortId },
          to: internalEndpoint(binding.target),
          connectOrder: binding.order
        },
        afterInternal: binding.target.afterInternal
      })
    }
    for (const child of nodes) touchedIds.add(child.id)
    unpacked.set(node.id, { nodes, inputs, outputs })
  }

  const nodes = graph.nodes.flatMap((node) => unpacked.get(node.id)?.nodes ?? [node])
  const outerEdges = graph.edges.flatMap((edge): BoundLine[] => {
    const fromInstance = unpacked.get(edge.from.nodeId)
    const toInstance = unpacked.get(edge.to.nodeId)
    if (!fromInstance && !toInstance) return [{ edge }]
    const from = fromInstance ? fromInstance.outputs.get(edge.from.portId) : edge.from
    const targets: InputDestination[] | undefined = toInstance
      ? toInstance.inputs.get(edge.to.portId)
      : [edge.to]
    if (!from || !targets?.length) return fail('missing-public-port')
    return targets.map(({ afterInternal, ...to }, index) => ({
      edge: { ...edge, id: index === 0 ? edge.id : nextId(), from, to },
      afterInternal
    }))
  })
  const supplied = [...outerEdges, ...defaultEdges]
  const ranks = compositeFanInRanks(
    innerEdges.map((edge) => ({ to: edge.to, order: edge.connectOrder })),
    supplied.map(({ edge, afterInternal }) => ({ to: edge.to, order: edge.connectOrder, afterInternal }))
  )
  const orderEdge = (edge: CanvasEdge, order: number | undefined): CanvasEdge =>
    order === undefined ? edge : { ...edge, connectOrder: order }
  const edges = [
    ...outerEdges.map(({ edge }, index) => orderEdge(edge, ranks.supplied.get(index))),
    ...innerEdges.map((edge, index) => orderEdge(edge, ranks.internal.get(index))),
    ...defaultEdges.map(({ edge }, index) => orderEdge(edge, ranks.supplied.get(outerEdges.length + index)))
  ]

  const byId = new Map(nodes.map((node) => [node.id, node]))
  const incoming = new Map<string, number>()
  const connected = new Set<string>()
  for (const edge of edges) {
    const targetKey = JSON.stringify([edge.to.nodeId, edge.to.portId])
    incoming.set(targetKey, (incoming.get(targetKey) ?? 0) + 1)
  }
  for (const edge of edges) {
    if (!touchedIds.has(edge.from.nodeId) && !touchedIds.has(edge.to.nodeId)) continue
    const from = byId
      .get(edge.from.nodeId)
      ?.ports.find((port) => port.id === edge.from.portId && port.dir === 'out')
    const to = byId
      .get(edge.to.nodeId)
      ?.ports.find((port) => port.id === edge.to.portId && port.dir === 'in')
    if (!from || !to || !portPairCompatible(from, to)) return fail('incompatible-edge')
    const targetKey = JSON.stringify([edge.to.nodeId, edge.to.portId])
    if (to.cardinality === 'one' && (incoming.get(targetKey) ?? 0) > 1)
      return fail('single-input-conflict')
    const edgeKey = JSON.stringify([edge.from.nodeId, edge.from.portId, targetKey])
    if (connected.has(edgeKey)) return fail('duplicate-edge')
    connected.add(edgeKey)
  }
  const groups = graph.groups.map((group) => ({
    ...group,
    nodeIds: group.nodeIds.flatMap((id) => unpacked.get(id)?.nodes.map((node) => node.id) ?? [id])
  }))
  return {
    nodes,
    edges,
    groups,
    replacements: new Map([...unpacked].map(([id, value]) => [id, value.nodes]))
  }
}
