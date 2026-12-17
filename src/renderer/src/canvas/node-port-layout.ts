import type { Editor } from 'tldraw'
import type { PortDecl } from '@shared/types'
import { getNodePorts, getNodeType, portOffsets, type NodeTypeSpec } from '../nodes/registry'
import type { NodeCardShape } from './NodeCardShape'
import { nodePageIndex } from './node-page-index'

export interface NodePortConnections {
  in: Set<string>
  out: Set<string>
}

export interface NodePortLayout {
  /** One representative contract port per visible type group, plus every forced port. */
  ports: PortDecl[]
  /** Every contract port in a visible type group shares its visual anchor. */
  offsets: Map<string, number>
}

/**
 * Collect formal data connections and artifact provenance connections by node/port.
 * Provenance remains visual-only but occupies the producer's output connector.
 * Directly reuses the shared incremental nodePageIndex (O(1) lookup, zero full-page scan).
 */
export function collectNodePortConnections(editor: Editor): Map<string, NodePortConnections> {
  return nodePageIndex(editor).portConnections
}

/**
 * Build the visual connector layout for one side of a node.
 * Ports are grouped by PortType; duplicate same-type ports share one anchor. In the idle
 * state only the first declared type is shown. Connecting another distinct type (or
 * temporarily highlighting a compatible candidate) reveals that type's connector too.
 * Forced ports (user-declared dynamic ports such as code-node params and output fields)
 * are exempt from grouping: they always render and each keeps an independent anchor, so
 * every declared port stays individually droppable and reachable.
 * Connected/default groups own primary slots; candidates use spare slots without moving anchors.
 */
export function createNodePortLayout(
  ports: PortDecl[],
  connectedPortIds: ReadonlySet<string>,
  cardHeight: number,
  candidatePortIds: ReadonlySet<string> = new Set(),
  forcedPortIds: ReadonlySet<string> = new Set()
): NodePortLayout {
  if (ports.length === 0) return { ports: [], offsets: new Map() }
  const forced = ports.filter((port) => forcedPortIds.has(port.id))
  const grouped = ports.filter((port) => !forcedPortIds.has(port.id))

  const groupTypes = [...new Set(grouped.map((port) => port.type))]
  const candidateTypes = groupTypes.filter((type) =>
    grouped.some((port) => port.type === type && candidatePortIds.has(port.id))
  )
  // 任意类型可匹配多个输入：沿用已有/默认连接点，不能因此展开全部类型。
  const candidateType =
    candidateTypes.find((type) =>
      grouped.some((port) => port.type === type && connectedPortIds.has(port.id))
    ) ?? candidateTypes[0]
  const activeIds = new Set([
    ...connectedPortIds,
    ...grouped
      .filter((port) => port.type === candidateType && candidatePortIds.has(port.id))
      .map((port) => port.id)
  ])
  const activeTypes = new Set(
    grouped.filter((port) => activeIds.has(port.id)).map((port) => port.type)
  )
  // Every side has a usable default connector, including nodes with several optional types.
  if (activeTypes.size === 0 && groupTypes.length > 0) activeTypes.add(groupTypes[0])
  const visibleTypes = groupTypes.filter((type) => activeTypes.has(type))
  const connectedTypes = groupTypes.filter((type) =>
    grouped.some((port) => port.type === type && connectedPortIds.has(port.id))
  )
  const anchorTypes = connectedTypes.length ? connectedTypes : groupTypes.slice(0, 1)
  const positions = portOffsets(anchorTypes.length + forced.length, cardHeight)
  const sparePositions = portOffsets(groupTypes.length + forced.length + 1, cardHeight).filter(
    (position) => !positions.some((anchor) => Math.abs(anchor - position) < 0.01)
  )
  let spareIndex = 0
  const visiblePorts: PortDecl[] = []
  const offsets = new Map<string, number>()

  groupTypes.forEach((type) => {
    const sameType = grouped.filter((port) => port.type === type)
    const representative =
      sameType.find((port) => candidatePortIds.has(port.id)) ??
      sameType.find((port) => connectedPortIds.has(port.id)) ??
      sameType[0]
    if (representative && visibleTypes.includes(type)) visiblePorts.push(representative)
    const anchorIndex = anchorTypes.indexOf(type)
    const position = anchorIndex >= 0 ? positions[anchorIndex] : sparePositions[spareIndex++]
    for (const port of sameType) offsets.set(port.id, position)
  })
  forced.forEach((port, index) => {
    visiblePorts.push(port)
    offsets.set(port.id, positions[anchorTypes.length + index])
  })

  return { ports: visiblePorts, offsets }
}

interface NodeCanvasPorts {
  ports: ReturnType<typeof getNodePorts>
  forced: { in: ReadonlySet<string>; out: ReadonlySet<string> }
}

const emptyPortIds: ReadonlySet<string> = new Set()
const noCanvasPorts: NodeCanvasPorts = {
  ports: { in: [], out: [] },
  forced: { in: emptyPortIds, out: emptyPortIds }
}

interface CanvasPortResolution {
  spec: NodeTypeSpec
  config: string
  compositeManifest: unknown
  result: NodeCanvasPorts
}
const resolvedPorts = new WeakMap<NodeCardShape, CanvasPortResolution>()

/** Share one validated resolution per immutable tldraw card record. */
export function resolveNodeCanvasPorts(shape: NodeCardShape): NodeCanvasPorts {
  const spec = getNodeType(shape.props.nodeType)
  if (!spec) return noCanvasPorts
  const { config } = shape.props
  const compositeManifest = shape.meta?.compositeManifest
  const cached = resolvedPorts.get(shape)
  if (
    cached?.spec === spec &&
    cached.config === config &&
    cached.compositeManifest === compositeManifest
  ) {
    return cached.result
  }
  const ports = getNodePorts(spec, shape)
  const staticIds = new Set([...spec.ports.in, ...spec.ports.out].map((port) => port.id))
  const result = {
    ports,
    forced: {
      in: new Set(ports.in.filter((port) => !staticIds.has(port.id)).map((port) => port.id)),
      out: new Set(ports.out.filter((port) => !staticIds.has(port.id)).map((port) => port.id))
    }
  }
  resolvedPorts.set(shape, { spec, config, compositeManifest, result })
  return result
}

interface VisualLayoutEntry {
  ports: PortDecl[]
  cardHeight: number
  connected: ReadonlySet<string>
  candidates: ReadonlySet<string>
  forced: ReadonlySet<string>
  layout: NodePortLayout
}
const visualLayouts = new WeakMap<NodeCardShape, Map<string, VisualLayoutEntry>>()

function sameIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false
  for (const id of left) if (!right.has(id)) return false
  return true
}

/**
 * Shared anchors for visible, occluded and hit-tested ports. Candidate and idle
 * layouts are separate so dragging never replaces the normal layout cache.
 */
export function canvasNodePortLayout(
  shape: NodeCardShape,
  direction: 'in' | 'out',
  connected: ReadonlySet<string> = emptyPortIds,
  candidates: ReadonlySet<string> = emptyPortIds
): NodePortLayout {
  const declaration = resolveNodeCanvasPorts(shape)
  const ports = declaration.ports[direction]
  const forced = declaration.forced[direction]
  const cardHeight = shape.props.h
  const key = direction + (candidates.size ? ':candidate' : ':normal')
  let byMode = visualLayouts.get(shape)
  if (!byMode) {
    byMode = new Map()
    visualLayouts.set(shape, byMode)
  }
  const cached = byMode.get(key)
  if (
    cached?.ports === ports &&
    cached.cardHeight === cardHeight &&
    sameIds(cached.connected, connected) &&
    sameIds(cached.candidates, candidates) &&
    sameIds(cached.forced, forced)
  )
    return cached.layout
  const layout = createNodePortLayout(ports, connected, cardHeight, candidates, forced)
  byMode.set(key, {
    ports,
    cardHeight,
    connected: new Set(connected),
    candidates: new Set(candidates),
    forced,
    layout
  })
  return layout
}
