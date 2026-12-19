import type { Box, Editor, TLShapeId } from 'tldraw'
import type { PortDecl } from '@shared/types'
import { getNodePorts, getNodeType } from '../nodes/registry'
import type { NodeCardShape } from './NodeCardShape'
import type { EdgeEndpoint } from './graph'
import type { BatchConnectionMember, ConnectionFrom } from '../stores/connection'

function schemaKey(schema: PortDecl['schema']): string {
  return schema ? `${schema.id}@${schema.version}` : ''
}

function selectedNodeShapes(editor: Editor, ids: readonly TLShapeId[]): NodeCardShape[] {
  return ids
    .map((id) => editor.getShape<NodeCardShape>(id))
    .filter((shape): shape is NodeCardShape => shape?.type === 'node-card')
}

/**
 * 把多个已选节点收敛成一个可拖拽的批量输出来源。
 *
 * 优先将同名、同类型、同 Schema 输出收敛为一个多值批量来源，保留“多张图片
 * 一起拖入”这一既有行为。若没有共有输出，但每个成员都有唯一可判定的输出，则
 * 返回显式的异构成员端口表；目标节点必须再为每个成员找到声明兼容的真实输入。
 *
 * 不会创建 `any`、猜测输出或合成隐式数据：有多个候选输出的异构节点必须从其
 * 具体输出端口开始拖动，避免手势替用户作业务决定。
 */
export function batchConnectionFromSelection(
  editor: Editor,
  ids: readonly TLShapeId[],
  preferredPortId?: string
): ConnectionFrom | null {
  const members = selectedNodeShapes(editor, [...new Set(ids)])
  if (members.length < 2) return null
  const anchor = members[0]
  const anchorSpec = getNodeType(anchor.props.nodeType)
  if (!anchorSpec) return null
  const port = getNodePorts(anchorSpec, anchor).out.find((candidate) => {
    if (preferredPortId && candidate.id !== preferredPortId) return false
    return members.every((member) => {
      const spec = getNodeType(member.props.nodeType)
      const peer = spec
        ? getNodePorts(spec, member).out.find((item) => item.id === candidate.id)
        : undefined
      return peer?.type === candidate.type && schemaKey(peer.schema) === schemaKey(candidate.schema)
    })
  })
  if (port) {
    return {
      shapeId: anchor.id,
      portId: port.id,
      portType: port.type,
      ...(port.schema ? { schema: port.schema } : {}),
      memberIds: members.map((member) => member.id)
    }
  }

  const memberPorts: BatchConnectionMember[] = []
  for (const member of members) {
    const spec = getNodeType(member.props.nodeType)
    const outputs = spec ? getNodePorts(spec, member).out : []
    const explicit =
      member.id === anchor.id && preferredPortId
        ? outputs.find((candidate) => candidate.id === preferredPortId)
        : outputs.length === 1
          ? outputs[0]
          : undefined
    if (!explicit) return null
    memberPorts.push({
      shapeId: member.id,
      portId: explicit.id,
      portType: explicit.type,
      ...(explicit.schema ? { schema: explicit.schema } : {})
    })
  }

  const anchorPort = memberPorts[0]
  return {
    shapeId: anchorPort.shapeId,
    portId: anchorPort.portId,
    portType: anchorPort.portType,
    ...(anchorPort.schema ? { schema: anchorPort.schema } : {}),
    memberIds: memberPorts.map((member) => member.shapeId),
    memberPorts
  }
}

interface BatchArrow {
  id: TLShapeId
  start: TLShapeId | null
  end: TLShapeId | null
  fromPort: string | null
  toPort: string | null
}

interface SourceSlot {
  ids: Map<TLShapeId, BatchArrow>
  exact: Map<string, number>
}

interface InputSlot {
  count: number
  sources: Map<TLShapeId | null, SourceSlot>
}

const EMPTY_PORT_IDS: ReadonlySet<string> = new Set()

/**
 * One synchronous batch gesture, one page/binding scan. Three views deliberately
 * differ: raw dual-node topology for cycle checks, exact four-part connections
 * for duplicates, and even end-only legacy arrows for single-input occupation.
 * Never reuse this view beyond the surrounding editor.run transaction.
 */
export class BatchConnectionIndex {
  private readonly predecessor = new Map<TLShapeId, Set<TLShapeId>>()
  private readonly targetRows = new Map<TLShapeId, BatchArrow>()
  private readonly targetPorts = new Map<string, InputSlot>()
  // Per gesture, per target port. Initialized only after preflight succeeds.
  private readonly orderCursors = new Map<string, { last: number; byId: Map<TLShapeId, number> }>()
  private readonly currentPageCards = new Set<TLShapeId>()
  private readonly sourceIds: ReadonlySet<TLShapeId>
  private readonly bounds = new Map<TLShapeId, Box>()
  // Only the candidate sources' outputs and the target's inputs need layouts.
  // Distinct source/target IDs are guaranteed by the gesture preflight.
  private readonly active = new Map<TLShapeId, { counts: Map<string, number>; ids: Set<string> }>()

  constructor(
    private readonly editor: Editor,
    private readonly targetId: TLShapeId,
    sourceIds: readonly TLShapeId[]
  ) {
    this.sourceIds = new Set(sourceIds)
    const shapes = editor.getCurrentPageShapes()
    for (const shape of shapes) {
      if (shape.type === 'node-card') this.currentPageCards.add(shape.id)
    }
    const nodeLookup = new Map<TLShapeId, boolean>()
    const isNode = (id: TLShapeId): boolean => {
      if (this.currentPageCards.has(id)) return true
      const cached = nodeLookup.get(id)
      if (cached !== undefined) return cached
      // Preserve old raw reachability for imported cross-page/residual bindings.
      const node = editor.getShape(id)?.type === 'node-card'
      nodeLookup.set(id, node)
      return node
    }

    for (const shape of shapes) {
      if (shape.type === 'node-card') {
        const { artifactProducerId, artifactLinkHidden, artifactProducerPortId } = shape.meta ?? {}
        if (
          typeof artifactProducerId === 'string' &&
          artifactLinkHidden !== true &&
          typeof artifactProducerPortId === 'string'
        ) {
          this.changePortCount(artifactProducerId as TLShapeId, 'out', artifactProducerPortId, 1)
        }
        continue
      }
      if (shape.type !== 'arrow') continue
      const bindings = editor.getBindingsFromShape(shape.id, 'arrow')
      const row: BatchArrow = {
        id: shape.id,
        start: bindings.find((binding) => binding.props.terminal === 'start')?.toId ?? null,
        end: bindings.find((binding) => binding.props.terminal === 'end')?.toId ?? null,
        fromPort: typeof shape.meta?.fromPort === 'string' ? shape.meta.fromPort : null,
        toPort: typeof shape.meta?.toPort === 'string' ? shape.meta.toPort : null
      }
      if (row.start && row.end && isNode(row.start) && isNode(row.end)) {
        let sources = this.predecessor.get(row.end)
        if (!sources) this.predecessor.set(row.end, (sources = new Set()))
        sources.add(row.start)
      }
      this.changeConnected(row, 1)
      this.addTargetRow(row)
    }
  }

  /** Freeze valid page coordinates for this gesture, not across editor updates. */
  pageBounds(id: TLShapeId): Box | undefined {
    const cached = this.bounds.get(id)
    if (cached) return cached
    const box = this.editor.getShapePageBounds(id)
    if (box) this.bounds.set(id, box)
    return box
  }

  /** Backwards traversal from every source once: target => any source in the old graph. */
  wouldCycle(): boolean {
    const visited = new Set(this.sourceIds)
    const frontier = [...visited]
    while (frontier.length) {
      const id = frontier.pop()!
      if (id === this.targetId) return true
      for (const previous of this.predecessor.get(id) ?? []) {
        if (!visited.has(previous)) {
          visited.add(previous)
          frontier.push(previous)
        }
      }
    }
    return false
  }

  hasExact(source: EdgeEndpoint, inputId: string): boolean {
    return (
      (this.targetPorts.get(inputId)?.sources.get(source.shapeId)?.exact.get(source.portId) ?? 0) >
      0
    )
  }

  occupied(inputId: string): boolean {
    return (this.targetPorts.get(inputId)?.count ?? 0) > 0
  }

  occupiedByOther(inputId: string, sourceId: TLShapeId): boolean {
    const input = this.targetPorts.get(inputId)
    return Boolean(input && input.count > (input.sources.get(sourceId)?.ids.size ?? 0))
  }

  sameSourceToReplace(source: EdgeEndpoint, inputId: string): TLShapeId[] {
    const rows = this.targetPorts.get(inputId)?.sources.get(source.shapeId)?.ids
    if (!rows) return []
    // Map insertion order here is the original page scan order.
    return [...rows.values()].filter((row) => row.fromPort !== source.portId).map((row) => row.id)
  }

  /** Preserve each old slot's *actual* execution order on its first edit. Reading
   * an imported canvas never rewrites it. A successful same-source replacement
   * inherits its slot rather than moving other references. No second page scan. */
  nextInputOrder(portId: string, replaced: readonly TLShapeId[]): number {
    let cursor = this.orderCursors.get(portId)
    if (!cursor) {
      const rows = [...this.targetRows.values()]
        .filter(row => row.toPort === portId && row.start && row.fromPort && this.currentPageCards.has(row.start))
        .map(row => this.editor.getShape(row.id))
        .filter(shape => shape?.type === 'arrow' && typeof shape.meta?.iterationProvenance !== 'string')
        .map(shape => ({
          shape: shape!,
          rank: typeof shape!.meta?.connectOrder === 'number' ? shape!.meta.connectOrder : Infinity
        }))
        .sort((a, b) => a.rank - b.rank ||
          String(a.shape.index ?? '').localeCompare(String(b.shape.index ?? '')))
      const byId = new Map<TLShapeId, number>()
      const needsRanks = rows.some(({ rank }, i) => !Number.isSafeInteger(rank) || rank < 1 ||
        rank === Number.MAX_SAFE_INTEGER || (i > 0 && rows[i - 1].rank === rank))
      rows.forEach(({ shape, rank }, i) => {
        const effectiveRank = needsRanks ? i + 1 : rank
        byId.set(shape.id, effectiveRank)
        if (rank !== effectiveRank && !replaced.includes(shape.id))
          this.editor.updateShape({ id: shape.id, type: 'arrow', meta: { ...shape.meta, connectOrder: effectiveRank } })
      })
      cursor = { last: rows.length ? byId.get(rows[rows.length - 1].shape.id)! : 0, byId }
      this.orderCursors.set(portId, cursor)
    }
    for (const id of replaced) {
      const rank = cursor.byId.get(id)
      if (rank !== undefined) return rank
    }
    return ++cursor.last
  }

  connectedPortIds(id: TLShapeId): ReadonlySet<string> {
    return this.active.get(id)?.ids ?? EMPTY_PORT_IDS
  }

  /**
   * Update the layout/uniqueness views only after the actual arrow/binding writes.
   * Cycles are preflighted before any writes, so the raw predecessor view stays frozen.
   */
  recordCreated(
    id: TLShapeId,
    source: EdgeEndpoint,
    inputId: string,
    replaced: readonly TLShapeId[]
  ): void {
    for (const deleted of replaced) this.removeTargetRow(deleted)
    const row = {
      id,
      start: source.shapeId,
      end: this.targetId,
      fromPort: source.portId,
      toPort: inputId
    }
    this.changeConnected(row, 1)
    this.addTargetRow(row)
  }

  private changePortCount(
    id: TLShapeId,
    direction: 'in' | 'out',
    portId: string,
    delta: 1 | -1
  ): void {
    if (direction === 'in' ? id !== this.targetId : !this.sourceIds.has(id)) return
    let ports = this.active.get(id)
    if (!ports) {
      if (delta === -1) return
      ports = { counts: new Map(), ids: new Set() }
      this.active.set(id, ports)
    }
    const value = (ports.counts.get(portId) ?? 0) + delta
    if (value > 0) {
      ports.counts.set(portId, value)
      ports.ids.add(portId)
    } else {
      ports.counts.delete(portId)
      ports.ids.delete(portId)
    }
  }

  private changeConnected(row: BatchArrow, delta: 1 | -1): void {
    // Matches the visual port census, not the cycle or occupation view.
    if (!row.start || !row.end || !row.fromPort || !row.toPort) return
    if (this.currentPageCards.has(row.start))
      this.changePortCount(row.start, 'out', row.fromPort, delta)
    if (this.currentPageCards.has(row.end)) this.changePortCount(row.end, 'in', row.toPort, delta)
  }

  private addTargetRow(row: BatchArrow): void {
    if (row.end !== this.targetId || row.toPort === null) return
    this.targetRows.set(row.id, row)
    let input = this.targetPorts.get(row.toPort)
    if (!input) this.targetPorts.set(row.toPort, (input = { count: 0, sources: new Map() }))
    let source = input.sources.get(row.start)
    if (!source) input.sources.set(row.start, (source = { ids: new Map(), exact: new Map() }))
    input.count += 1
    source.ids.set(row.id, row)
    if (row.start && row.fromPort !== null) {
      source.exact.set(row.fromPort, (source.exact.get(row.fromPort) ?? 0) + 1)
    }
  }

  private removeTargetRow(id: TLShapeId): void {
    const row = this.targetRows.get(id)
    if (!row || row.toPort === null) return
    this.targetRows.delete(id)
    const input = this.targetPorts.get(row.toPort)!
    const source = input.sources.get(row.start)!
    input.count -= 1
    source.ids.delete(id)
    if (row.start && row.fromPort !== null) {
      const count = (source.exact.get(row.fromPort) ?? 0) - 1
      if (count <= 0) source.exact.delete(row.fromPort)
      else source.exact.set(row.fromPort, count)
    }
    if (source.ids.size === 0) input.sources.delete(row.start)
    if (input.count === 0) this.targetPorts.delete(row.toPort)
    this.changeConnected(row, -1)
  }
}
