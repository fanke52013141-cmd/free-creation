// 连线系统核心：创建/校验 tldraw arrow + binding，保存时派生图数据
// 端口信息存 arrow.meta（fromPort/toPort），绑定锚点按端口纵向位置计算
import { createShapeId, type Editor, type TLShapeId } from 'tldraw'
import type { CanvasEdge, CanvasNode, ExecStatus, GroupDecl, PortDecl } from '@shared/types'
import { portPairCompatible } from '@shared/port-compatibility'
export { portPairCompatible }
import { getNodePorts, getNodeType, type NodeTypeSpec } from '../nodes/registry'
import type { NodeCardShape } from './NodeCardShape'
import {
  canvasNodePortLayout,
  collectNodePortConnections,
  createNodePortLayout,
  resolveNodeCanvasPorts
} from './node-port-layout'
import { nodePageIndex } from './node-page-index'
import { BatchConnectionIndex } from './batch-connection'
import type { BatchConnectionMember, ConnectionFrom } from '../stores/connection'
import { projectNodeOutputs, type NodeValue } from '../nodes/nodeValues'
import { TEXT_MERGE_SEPARATOR } from '@shared/engine/helpers'

const EMPTY_CONNECTED_INPUTS: ConnectedNodeInput[] = Object.freeze([]) as unknown as ConnectedNodeInput[]

/**
 * resolvePorts 动态生成的端口 ID（如代码节点自定义参数、多字段输出）。
 * 这些端口由用户显式声明、每个都有独立稳定 ID（见 getNodePorts 的注册例外），
 * 端口布局必须给它们独立锚点，不能并入同类型共享锚点——否则第二个同类型
 * 参数/输出会被代表端口挡住，用户拖线永远落不到它上面。
 */
export function dynamicPortIdsForShape(shape: NodeCardShape): {
  in: Set<string>
  out: Set<string>
} {
  const spec = getNodeType(shape.props.nodeType)
  if (!spec) return { in: new Set<string>(), out: new Set<string>() }
  const resolved = getNodePorts(spec, shape)
  const staticIds = new Set<string>([...spec.ports.in, ...spec.ports.out].map((p) => p.id))
  // v1.5（2026-11-02 用户裁决）：节点每侧默认只显示一个代表端口。
  // 语音合成的 in-voice、音色设计的 out-json 都属于“按类型分组”的普通静态端口，
  // 不再 pin 成强制端口；真实连接或拖线候选时由 node-port-layout 自动展开。
  return {
    in: new Set(resolved.in.filter((p) => !staticIds.has(p.id)).map((p) => p.id)),
    out: new Set(resolved.out.filter((p) => !staticIds.has(p.id)).map((p) => p.id))
  }
}

// 默认连线保持中性灰，避免同一画布被端口类型色切成多种视觉噪声；
// 类型辨识交给端口色与详情面板，悬浮/选中/拖线则由统一蓝色交互态强调。
// 仍使用 tldraw 内置色名，确保 DefaultColorStyle 校验安全。
type ArrowColor =
  | 'black'
  | 'blue'
  | 'green'
  | 'grey'
  | 'orange'
  | 'red'
  | 'violet'
  | 'white'
  | 'yellow'
  | 'light-blue'
  | 'light-red'
  | 'light-green'
  | 'light-violet'

// 连线颜色统一；端口类型以节点端口图标/说明呈现。
export function edgeColorFor(): ArrowColor {
  return 'grey'
}

export interface EdgeEndpoint {
  shapeId: TLShapeId
  portId: string
}

interface ArrowBindings {
  start: { toId: TLShapeId } | undefined
  end: { toId: TLShapeId } | undefined
}

function getArrowBindings(editor: Editor, arrowId: TLShapeId): ArrowBindings {
  const bindings = editor.getBindingsFromShape(arrowId, 'arrow')
  const start = bindings.find((b) => b.props.terminal === 'start')
  const end = bindings.find((b) => b.props.terminal === 'end')
  return { start, end }
}

/** 现有全部连线（仅两端都是 node-card 的 arrow） */
function listEdges(editor: Editor): { arrowId: TLShapeId; from: TLShapeId; to: TLShapeId }[] {
  const result: { arrowId: TLShapeId; from: TLShapeId; to: TLShapeId }[] = []
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type !== 'arrow') continue
    const { start, end } = getArrowBindings(editor, shape.id)
    if (!start || !end) continue
    if (editor.getShape(start.toId)?.type !== 'node-card') continue
    if (editor.getShape(end.toId)?.type !== 'node-card') continue
    result.push({ arrowId: shape.id, from: start.toId, to: end.toId })
  }
  return result
}

/** from 节点沿连线能否到达 to 节点（环检测用） */
function reaches(editor: Editor, from: TLShapeId, to: TLShapeId): boolean {
  const adjacency = new Map<TLShapeId, TLShapeId[]>()
  for (const e of listEdges(editor)) {
    const list = adjacency.get(e.from) ?? []
    list.push(e.to)
    adjacency.set(e.from, list)
  }
  const visited = new Set<TLShapeId>()
  const stack = [from]
  while (stack.length > 0) {
    const cur = stack.pop()!
    if (cur === to) return true
    if (visited.has(cur)) continue
    visited.add(cur)
    for (const next of adjacency.get(cur) ?? []) stack.push(next)
  }
  return false
}

function edgeExists(editor: Editor, from: EdgeEndpoint, to: EdgeEndpoint): boolean {
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type !== 'arrow') continue
    const { start, end } = getArrowBindings(editor, shape.id)
    if (!start || !end) continue
    if (
      start.toId === from.shapeId &&
      end.toId === to.shapeId &&
      (shape.meta?.fromPort as string | undefined) === from.portId &&
      (shape.meta?.toPort as string | undefined) === to.portId
    ) {
      return true
    }
  }
  return false
}

/**
 * 单值输入端口是否被「其他源节点」占用。
 *
 * 同一源节点换一个输出端口重连同一输入口不算占用：互斥输出节点（AI 处理）切换
 * 输出类型后需要把旧端口连线换到新端口，同内容双端口（AI 对话）也不该把同一回复
 * 连两次。这种连线由 createEdge 的替换规则原子迁移，其余占用照旧拒绝。
 */
function inputPortOccupiedByOther(
  editor: Editor,
  target: EdgeEndpoint,
  sourceShapeId?: TLShapeId
): boolean {
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type !== 'arrow') continue
    const { start, end } = getArrowBindings(editor, shape.id)
    if (
      end?.toId !== target.shapeId ||
      (shape.meta?.toPort as string | undefined) !== target.portId
    ) {
      continue
    }
    if (sourceShapeId && start?.toId === sourceShapeId) continue
    return true
  }
  return false
}

/**
 * 收集同一源节点经「其他输出端口」连到同一目标输入端口的旧连线。
 * 这些边在互斥输出节点上是永远没有数据的死线，在同内容双端口节点上会重复注入；
 * createEdge 用「替换」语义移除它们，保证（源节点 → 目标输入端口）只剩一条线。
 */
function listSameSourceEdgesToTarget(
  editor: Editor,
  from: EdgeEndpoint,
  to: EdgeEndpoint
): TLShapeId[] {
  const replaced: TLShapeId[] = []
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type !== 'arrow') continue
    const { start, end } = getArrowBindings(editor, shape.id)
    if (!start || !end) continue
    if (
      start.toId !== from.shapeId ||
      end.toId !== to.shapeId ||
      (shape.meta?.toPort as string | undefined) !== to.portId
    ) {
      continue
    }
    if ((shape.meta?.fromPort as string | undefined) === from.portId) continue
    replaced.push(shape.id)
  }
  return replaced
}

function clamp01(v: number): number {
  return Math.max(0.02, Math.min(0.98, v))
}

/**
 * Node-card x/y become local coordinates after tldraw groups the node.  All
 * arrow geometry and hit-testing, however, live in page coordinates.  Keep the
 * conversion in one place so grouped and root-level nodes follow the exact
 * same connection path.
 */
function pagePortPoint(
  editor: Editor,
  shape: NodeCardShape,
  side: 'in' | 'out',
  localY: number,
  batch?: BatchConnectionIndex
): { x: number; y: number } | null {
  const bounds = batch ? batch.pageBounds(shape.id) : editor.getShapePageBounds(shape.id)
  if (!bounds) return null
  return {
    x: side === 'out' ? bounds.maxX : bounds.x,
    y: shape.props.h > 0 ? bounds.y + (bounds.height * localY) / shape.props.h : bounds.y
  }
}

/**
 * 创建连线：arrow 形状 + 两条 arrow binding（start/end 分别锚到源/目标端口位置）。
 * 绑定后连线自动跟随节点移动、可选中删除、支持撤销重做。
 */
export function createEdge(
  editor: Editor,
  from: EdgeEndpoint,
  to: EdgeEndpoint,
  markHistory = true,
  /** 模板、清单或外部调用的既有顺序；未提供时保留原始序列化语义。 */
  connectOrder?: number
): boolean {
  return createEdgeInView(editor, from, to, markHistory, connectOrder)
}

function createEdgeInView(
  editor: Editor,
  from: EdgeEndpoint,
  to: EdgeEndpoint,
  markHistory: boolean,
  connectOrder: number | 'append' | undefined,
  batch?: BatchConnectionIndex
): boolean {
  const fromShape = editor.getShape<NodeCardShape>(from.shapeId)
  const toShape = editor.getShape<NodeCardShape>(to.shapeId)
  if (!fromShape || !toShape) return false

  const fromSpec = getNodeType(fromShape.props.nodeType)
  const toSpec = getNodeType(toShape.props.nodeType)
  const fromDeclaration = batch ? resolveNodeCanvasPorts(fromShape) : undefined
  const toDeclaration = batch ? resolveNodeCanvasPorts(toShape) : undefined
  const fromPorts = fromDeclaration?.ports ?? (fromSpec ? getNodePorts(fromSpec, fromShape) : null)
  const toPorts = toDeclaration?.ports ?? (toSpec ? getNodePorts(toSpec, toShape) : null)
  const fromPort = fromPorts?.out.find((p) => p.id === from.portId)
  const toPort = toPorts?.in.find((p) => p.id === to.portId)
  if (!fromSpec || !toSpec || !fromPorts || !toPorts || !fromPort || !toPort) return false
  // createEdge 也会被模板和快捷操作直接调用；关系的唯一性必须在这里兜底。
  // 节点 ID 属于关系键的一部分，因此内容相同的两个不同节点仍可各连一条边。
  if (batch ? batch.hasExact(from, to.portId) : edgeExists(editor, from, to)) return false
  if (!portPairCompatible(fromPort, toPort)) return false
  // 同源节点换端口重连视为替换（见 listSameSourceEdgesToTarget），只有其他节点的占用才拒绝。
  if (
    toPort.cardinality === 'one' &&
    (batch
      ? batch.occupiedByOther(to.portId, from.shapeId)
      : inputPortOccupiedByOther(editor, to, from.shapeId))
  ) {
    return false
  }

  // Include the edge being created before calculating positions, so the new type
  // immediately joins the shared equal-spacing layout on both nodes.
  const connections = batch ? undefined : collectNodePortConnections(editor)
  const offset = (
    shape: NodeCardShape,
    side: 'in' | 'out',
    ports: PortDecl[],
    portId: string
  ): number => {
    const candidates = new Set([portId])
    const layout = batch
      ? canvasNodePortLayout(shape, side, batch.connectedPortIds(shape.id), candidates)
      : createNodePortLayout(
          ports,
          connections?.get(shape.id)?.[side] ?? new Set<string>(),
          shape.props.h,
          candidates,
          dynamicPortIdsForShape(shape)[side]
        )
    return layout.offsets.get(portId) ?? shape.props.h / 2
  }
  const fromY = offset(fromShape, 'out', fromPorts.out, fromPort.id)
  const toY = offset(toShape, 'in', toPorts.in, toPort.id)

  const startPage = pagePortPoint(editor, fromShape, 'out', fromY, batch)
  const endPage = pagePortPoint(editor, toShape, 'in', toY, batch)
  if (!startPage || !endPage) return false
  const arrowId = createShapeId()

  // 弧线弯曲量：按连线长度自适应（tldraw 的 bend 为弧中点在垂直方向的偏移，越大越弯）。
  // 固定写死会近处过弯/远处过直，这里取 0.16*长度并限制在 [20, 84]，形成一致的柔和弧线。
  const connDist = Math.hypot(endPage.x - startPage.x, endPage.y - startPage.y)
  const bend = Math.max(20, Math.min(84, connDist * 0.16))

  // 代码/组合节点的具名动态输出是受控例外（registry 允许同类型重复端口）：
  // 两个具名输出接进同一多值输入是合法用法，不走替换语义；只有静态声明端口
  // （AI 处理的互斥输出、AI 对话的同内容双端口）才按替换处理。
  const isDynamicSourcePort = (fromDeclaration?.forced.out ?? dynamicPortIdsForShape(fromShape).out).has(
    from.portId
  )
  const replacedArrows = isDynamicSourcePort
    ? []
    : (batch?.sameSourceToReplace(from, to.portId) ?? listSameSourceEdgesToTarget(editor, from, to))
  editor.run(() => {
    const rank = connectOrder === 'append'
      ? toPort.cardinality === 'many'
        ? (batch ?? new BatchConnectionIndex(editor, to.shapeId, [from.shapeId])).nextInputOrder(to.portId, replacedArrows)
        : undefined
      : connectOrder
    // 换输出端口重连同一输入口：先移除旧端口的旧线，再建新线，保证原子替换。
    if (replacedArrows.length > 0) editor.deleteShapes(replacedArrows)
    editor.createShape({
      id: arrowId,
      type: 'arrow',
      x: startPage.x,
      y: startPage.y,
      props: {
        kind: 'arc',
        color: edgeColorFor(),
        fill: 'none',
        dash: 'dashed',
        size: 'm',
        font: 'sans',
        arrowheadStart: 'none',
        arrowheadEnd: 'arrow',
        start: { x: 0, y: 0 },
        end: { x: endPage.x - startPage.x, y: endPage.y - startPage.y },
        bend,
        labelPosition: 0.5,
        scale: 1
      },
      meta: {
        fromPort: fromPort.id,
        toPort: toPort.id,
        ...(rank !== undefined ? { connectOrder: rank } : {})
      }
    })
    editor.createBinding({
      type: 'arrow',
      fromId: arrowId,
      toId: fromShape.id,
      props: {
        terminal: 'start',
        normalizedAnchor: { x: 0.98, y: clamp01(fromY / fromShape.props.h) },
        isExact: false,
        isPrecise: true,
        snap: 'none'
      }
    })
    editor.createBinding({
      type: 'arrow',
      fromId: arrowId,
      toId: toShape.id,
      props: {
        terminal: 'end',
        normalizedAnchor: { x: 0.02, y: clamp01(toY / toShape.props.h) },
        isExact: false,
        isPrecise: true,
        snap: 'none'
      }
    })
  })
  // 连线单独成为一个撤销步；若上一操作是「拉线到空白新建节点」，
  // 节点创建尚未打点，会与本连线合并为一步（符合直觉）
  batch?.recordCreated(arrowId, from, to.portId, replacedArrows)
  if (markHistory) editor.markHistoryStoppingPoint('create-edge')
  return true
}

/**
 * 节点输出端口迁移：把从 `fromPortId` 出发的正式数据边改接到 `toPortId`。
 *
 * 供互斥输出节点（AI 处理）切换输出类型后保持下游连线有效。替换语义由
 * createEdge 兜底：新端口边与旧边指向同一目标输入端口，建新边时旧边已随
 * 替换规则移除。目标已存在同一条新边（重复画布）或目标不兼容新端口时的行为：
 * 前者移除旧边完成去重；后者保留旧边，绝不静默丢掉用户连线。
 * 返回被移除的旧边数量。调用方用 editor.run 包裹可获得单步撤销。
 */
export function migrateNodeOutputPortEdges(
  editor: Editor,
  shapeId: TLShapeId,
  fromPortId: string,
  toPortId: string
): number {
  const shape = editor.getShape<NodeCardShape>(shapeId)
  const spec = shape ? getNodeType(shape.props.nodeType) : undefined
  if (!shape || !spec) return 0
  const outPorts = getNodePorts(spec, shape).out
  if (!outPorts.some((port) => port.id === fromPortId)) return 0
  if (!outPorts.some((port) => port.id === toPortId)) return 0

  const arrows = [...editor.getCurrentPageShapes()].filter((candidate) => {
    if (candidate.type !== 'arrow') return false
    const { start } = getArrowBindings(editor, candidate.id)
    return (
      start?.toId === shapeId &&
      (candidate.meta?.fromPort as string | undefined) === fromPortId &&
      typeof candidate.meta?.toPort === 'string'
    )
  })

  let migrated = 0
  for (const arrow of arrows) {
    const { end } = getArrowBindings(editor, arrow.id)
    if (!end) continue
    const to: EdgeEndpoint = {
      shapeId: end.toId,
      portId: arrow.meta?.toPort as string
    }
    if (edgeExists(editor, { shapeId, portId: toPortId }, to)) {
      // 重复画布：新端口边已存在，旧边只是多余副本，直接去重。
      editor.deleteShape(arrow.id)
      migrated += 1
      continue
    }
    // 不兼容目标（如 JSON 输入接不了文本输出）时 createEdge 失败，旧边保留。
    if (createEdgeInView(editor, { shapeId, portId: toPortId }, to, false, 'append')) migrated += 1
  }
  return migrated
}

export interface BatchConnectionResult {
  created: number
  skipped: number
  error?: string
}

export interface HeterogeneousBatchConnectionPlan {
  sourcePortId: string
  targetPortId: string
}

/**
 * 为异构多选建立明确的端口映射，不把多种输出折叠成 `any`。
 *
 * 单值输入最多分配给一个成员且不能覆盖已有边；多值输入可接收多个成员。递归
 * 回溯保证“文本既可接 any 又可接 text、图片只能接 image”这类组合不会因为
 * 贪心顺序而错误失败。返回 null 表示不存在一个覆盖全部成员的合法映射。
 */
export function planHeterogeneousBatchConnections(
  sources: readonly BatchConnectionMember[],
  targetPorts: readonly PortDecl[],
  occupiedOnePortIds: ReadonlySet<string>,
  preferredTargetPortId?: string
): HeterogeneousBatchConnectionPlan[] | null {
  const candidatesBySource = sources.map((source, sourceIndex) => {
    const candidates = targetPorts.filter((target) => {
      if (sourceIndex === 0 && preferredTargetPortId && target.id !== preferredTargetPortId) {
        return false
      }
      if (target.cardinality === 'one' && occupiedOnePortIds.has(target.id)) return false
      return portPairCompatible({ type: source.portType, schema: source.schema }, target)
    })
    return { source, candidates }
  })
  if (candidatesBySource.some(({ candidates }) => candidates.length === 0)) return null

  // 先处理候选最少的成员，同时保持结果按原始 sources 顺序返回，提升分配成功率。
  const order = candidatesBySource
    .map((item, index) => ({ ...item, index }))
    .sort((a, b) => a.candidates.length - b.candidates.length || a.index - b.index)
  const assignments = new Map<number, string>()
  const usedOnePorts = new Set<string>(occupiedOnePortIds)

  const assign = (cursor: number): boolean => {
    if (cursor === order.length) return true
    const current = order[cursor]
    for (const target of current.candidates) {
      if (target.cardinality === 'one' && usedOnePorts.has(target.id)) continue
      assignments.set(current.index, target.id)
      if (target.cardinality === 'one') usedOnePorts.add(target.id)
      if (assign(cursor + 1)) return true
      if (target.cardinality === 'one') usedOnePorts.delete(target.id)
      assignments.delete(current.index)
    }
    return false
  }

  if (!assign(0)) return null
  return sources.map((source, index) => ({
    sourcePortId: source.portId,
    targetPortId: assignments.get(index)!
  }))
}

function sameSchemaRef(left: BatchConnectionMember['schema'], right: PortDecl['schema']): boolean {
  if (!left || !right) return left === right
  return left.id === right.id && left.version === right.version
}

/**
 * Check only the non-duplicate writes. A missing position used to leave a
 * partially connected graph and misreport the failed member as a duplicate.
 */
function batchPositionError(
  view: BatchConnectionIndex,
  targetId: TLShapeId,
  plannedIds: readonly TLShapeId[]
): BatchConnectionResult | undefined {
  if (!view.pageBounds(targetId)) return { created: 0, skipped: 0, error: '目标节点位置不可用' }
  if (plannedIds.some((id) => !view.pageBounds(id))) {
    return { created: 0, skipped: 0, error: '所选节点位置不可用，未创建任何连线' }
  }
  return undefined
}

function tryConnectHeterogeneousBatch(
  editor: Editor,
  from: ConnectionFrom,
  targetShapeId: TLShapeId,
  preferredTargetPortId?: string
): BatchConnectionResult {
  const members = from.memberPorts ?? []
  if (members.length < 2) return { created: 0, skipped: 0, error: '批量连接至少需要两个节点' }
  if (new Set(members.map((member) => member.shapeId)).size !== members.length) {
    return { created: 0, skipped: 0, error: '批量连接包含重复源节点' }
  }
  const target = editor.getShape<NodeCardShape>(targetShapeId)
  if (!target) return { created: 0, skipped: 0, error: '目标节点不存在' }
  if (members.some((member) => member.shapeId === target.id)) {
    return { created: 0, skipped: 0, error: '批量连接不能连接到自身' }
  }

  const sources = members.map((member) => {
    const shape = editor.getShape<NodeCardShape>(member.shapeId)
    const spec = shape ? getNodeType(shape.props.nodeType) : undefined
    const port =
      shape && spec
        ? resolveNodeCanvasPorts(shape).ports.out.find((item) => item.id === member.portId)
        : undefined
    return { member, shape, port }
  })
  if (
    sources.some(
      ({ member, shape, port }) =>
        !shape ||
        !port ||
        port.type !== member.portType ||
        !sameSchemaRef(member.schema, port.schema)
    )
  ) {
    return { created: 0, skipped: 0, error: '所选节点的输出端口已变化或不可用' }
  }

  const targetSpec = getNodeType(target.props.nodeType)
  if (!targetSpec) return { created: 0, skipped: 0, error: '目标节点类型未知' }
  const view = new BatchConnectionIndex(editor, target.id, members.map((member) => member.shapeId))
  if (view.wouldCycle()) {
    return { created: 0, skipped: 0, error: '批量连接会形成循环，未创建任何连线' }
  }

  const targetPorts = resolveNodeCanvasPorts(target).ports.in
  const occupiedOnePortIds = new Set(
    targetPorts
      .filter((port) => port.cardinality === 'one')
      .filter((port) => view.occupied(port.id))
      .map((port) => port.id)
  )
  const plan = planHeterogeneousBatchConnections(
    members,
    targetPorts,
    occupiedOnePortIds,
    preferredTargetPortId
  )
  if (!plan) {
    return {
      created: 0,
      skipped: 0,
      error: `${targetSpec.label} 没有可同时接收所选节点的兼容输入端口`
    }
  }

  const edges = plan.flatMap((item, index) => {
    const source = members[index]
    const fromEndpoint: EdgeEndpoint = { shapeId: source.shapeId, portId: item.sourcePortId }
    const toEndpoint: EdgeEndpoint = { shapeId: target.id, portId: item.targetPortId }
    return view.hasExact(fromEndpoint, toEndpoint.portId)
      ? []
      : [{ from: fromEndpoint, to: toEndpoint }]
  })
  if (edges.length === 0) {
    return { created: 0, skipped: members.length, error: '所选节点均已存在相同连接' }
  }
  const positionError = batchPositionError(view, target.id, edges.map((edge) => edge.from.shapeId))
  if (positionError) return positionError
  let created = 0
  editor.run(() => {
    for (const edge of edges) {
      if (createEdgeInView(editor, edge.from, edge.to, false, 'append', view)) created += 1
    }
  })
  if (created > 0) editor.markHistoryStoppingPoint('create-batch-edges')
  return { created, skipped: members.length - created }
}

/**
 * 将多选节点作为一个临时的“共有输出”接入目标的多值输入。
 *
 * 先完整预检目标端口、每个源节点与环路，再一次性建边；不会出现只连上一半图片的状态。
 * 单值输入刻意不支持该快捷方式，避免批量动作悄悄覆盖用户已有连接。
 */
export function tryConnectBatch(
  editor: Editor,
  from: ConnectionFrom,
  targetShapeId: TLShapeId,
  dropPagePt?: { x: number; y: number },
  preferredTargetPortId?: string
): BatchConnectionResult {
  if (from.memberPorts?.length) {
    return tryConnectHeterogeneousBatch(editor, from, targetShapeId, preferredTargetPortId)
  }
  const memberIds = [...new Set(from.memberIds ?? [])]
  if (memberIds.length < 2) return { created: 0, skipped: 0, error: '批量连接至少需要两个节点' }
  const target = editor.getShape<NodeCardShape>(targetShapeId)
  if (!target) return { created: 0, skipped: 0, error: '目标节点不存在' }
  if (memberIds.includes(target.id)) {
    return { created: 0, skipped: 0, error: '批量连接不能连接到自身' }
  }
  const sources = memberIds.map((id) => {
    const shape = editor.getShape<NodeCardShape>(id)
    const spec = shape ? getNodeType(shape.props.nodeType) : undefined
    const port =
      shape && spec
        ? resolveNodeCanvasPorts(shape).ports.out.find((item) => item.id === from.portId)
        : undefined
    return { shape, spec, port }
  })
  if (
    sources.some(
      ({ shape, spec, port }) =>
        !shape ||
        !spec ||
        !port ||
        port.type !== from.portType ||
        !portPairCompatible(port, { type: from.portType, schema: from.schema })
    )
  ) {
    return { created: 0, skipped: 0, error: '所选节点没有相同且兼容的输出端口' }
  }
  const targetSpec = getNodeType(target.props.nodeType)
  if (!targetSpec) return { created: 0, skipped: 0, error: '目标节点类型未知' }
  const targetPorts = resolveNodeCanvasPorts(target).ports
  const compatible = targetPorts.in.filter(
    (port) =>
      port.cardinality === 'many' &&
      sources.every(({ port: sourcePort }) => sourcePort && portPairCompatible(sourcePort, port))
  )
  if (compatible.length === 0) {
    return {
      created: 0,
      skipped: 0,
      error: `${targetSpec.label} 没有可接收多项 ${from.portType} 的多值输入端口`
    }
  }
  let targetPort = compatible[0]
  let lazyView: BatchConnectionIndex | undefined
  const batchView = (): BatchConnectionIndex =>
    (lazyView ??= new BatchConnectionIndex(editor, target.id, memberIds))
  if (preferredTargetPortId) {
    const preferred = compatible.find((port) => port.id === preferredTargetPortId)
    if (!preferred) return { created: 0, skipped: 0, error: `${targetSpec.label} 的目标输入不可用` }
    targetPort = preferred
  } else if (dropPagePt && compatible.length > 1) {
    const targetBounds = editor.getShapePageBounds(target.id)
    if (!targetBounds) return { created: 0, skipped: 0, error: '目标节点位置不可用' }
    const layout = canvasNodePortLayout(
      target,
      'in',
      batchView().connectedPortIds(target.id),
      new Set(compatible.map((port) => port.id))
    )
    targetPort = compatible.reduce((best, port) => {
      const bestY =
        targetBounds.y +
        (targetBounds.height * (layout.offsets.get(best.id) ?? target.props.h / 2)) / target.props.h
      const y =
        targetBounds.y +
        (targetBounds.height * (layout.offsets.get(port.id) ?? target.props.h / 2)) / target.props.h
      return Math.abs(dropPagePt.y - y) < Math.abs(dropPagePt.y - bestY) ? port : best
    })
  }
  const endpoint: EdgeEndpoint = { shapeId: target.id, portId: targetPort.id }
  // 环路不是可忽略的“个别失败”：批量手势必须保持原子性，否则用户会误以为
  // 整组选中项都已接入。已存在的同一条边可安全跳过，其他项仍照常创建。
  const view = batchView()
  if (view.wouldCycle()) {
    return { created: 0, skipped: 0, error: '批量连接会形成循环，未创建任何连线' }
  }
  const plan = sources.flatMap(({ shape }) => {
    if (!shape || view.hasExact({ shapeId: shape.id, portId: from.portId }, endpoint.portId))
      return []
    return [shape.id]
  })
  if (plan.length === 0) {
    return { created: 0, skipped: memberIds.length, error: '所选节点均已存在相同连接' }
  }
  const positionError = batchPositionError(view, target.id, plan)
  if (positionError) return positionError
  let created = 0
  editor.run(() => {
    plan.forEach((sourceId) => {
      // connectOrder 记录框选/接触顺序：deriveGraph 据此决定多值端口的 图N 序
      if (
        createEdgeInView(
          editor,
          { shapeId: sourceId, portId: from.portId },
          endpoint,
          false,
          'append',
          view
        )
      )
        created += 1
    })
  })
  if (created > 0) editor.markHistoryStoppingPoint('create-batch-edges')
  return { created, skipped: memberIds.length - created }
}

/**
 * 尝试连接：选目标节点上最合适的输入端口（类型兼容 + 距离落点最近），
 * 校验重复/环后建边。返回错误信息（null = 成功）。
 */
interface ResolvedTargetPort {
  port: PortDecl
  /** 离落点最近的输入端口（不论兼容性）；用于解释"磁吸改连"。 */
  aimed: PortDecl | null
}

/**
 * 解析单条连线应接入的目标输入端口。
 * 在兼容且可用的端口里取离落点最近者；`aimed` 记录落点最近的端口（可能不兼容或被占用），
 * 供 `connectionRetargetNotice` 向用户解释实际接入端口与意图不一致的情况。
 */
function resolveTargetInputPort(
  editor: Editor,
  target: NodeCardShape,
  targetSpec: NodeTypeSpec,
  sourcePort: PortDecl,
  dropPagePt?: { x: number; y: number },
  preferredTargetPortId?: string,
  /** 拖线来源节点；同源节点换端口重连可替换旧线，不算端口被占用。 */
  sourceShapeId?: TLShapeId
): ResolvedTargetPort | { error: string } {
  const targetPorts = getNodePorts(targetSpec, target)
  const compatible = targetPorts.in.filter((port) => portPairCompatible(sourcePort, port))
  if (compatible.length === 0) {
    return {
      error: `输入和输出格式不匹配，无法连接到「${targetSpec.label}」。`
    }
  }
  const usable = compatible.filter(
    (port) =>
      port.cardinality === 'many' ||
      !inputPortOccupiedByOther(editor, { shapeId: target.id, portId: port.id }, sourceShapeId)
  )
  if (usable.length === 0) {
    return { error: `「${targetSpec.label}」能接收这份内容的连接点已被占用。请先断开原连线。` }
  }

  // 落点最近端口（不限兼容性）：仅用于解释改连，不影响选口结果。
  let aimed: PortDecl | null = null
  const inputLayout = createNodePortLayout(
    targetPorts.in,
    collectNodePortConnections(editor).get(target.id)?.in ?? new Set<string>(),
    target.props.h,
    new Set(compatible.map((port) => port.id)),
    dynamicPortIdsForShape(target).in
  )
  const targetBounds = dropPagePt ? editor.getShapePageBounds(target.id) : null
  if (dropPagePt && targetBounds) {
    let bestDist = Infinity
    for (const p of targetPorts.in) {
      const y = inputLayout.offsets.get(p.id)
      if (y === undefined) continue
      const pageY =
        target.props.h > 0
          ? targetBounds.y + (targetBounds.height * y) / target.props.h
          : targetBounds.y
      const d = Math.hypot(dropPagePt.x - targetBounds.x, dropPagePt.y - pageY)
      if (d < bestDist) {
        bestDist = d
        aimed = p
      }
    }
  }

  let port: PortDecl = usable[0]
  if (preferredTargetPortId) {
    const preferredPort = usable.find((candidate) => candidate.id === preferredTargetPortId)
    if (!preferredPort) return { error: `${targetSpec.label} 的目标输入不可用` }
    port = preferredPort
  } else if (dropPagePt && usable.length > 1) {
    const targetBounds = editor.getShapePageBounds(target.id)
    if (!targetBounds) return { error: '目标节点位置不可用' }
    let bestDist = Infinity
    for (const p of usable) {
      const y = inputLayout.offsets.get(p.id) ?? target.props.h / 2
      const pageY =
        target.props.h > 0
          ? targetBounds.y + (targetBounds.height * y) / target.props.h
          : targetBounds.y
      const d = Math.hypot(dropPagePt.x - targetBounds.x, dropPagePt.y - pageY)
      if (d < bestDist) {
        bestDist = d
        port = p
      }
    }
  }
  return { port, aimed }
}

/**
 * 连线成功后的改连解释：用户把线落在一个不兼容（dim）或已被占用的端口上，
 * 而边实际接入了另一个端口时，返回需要 toast 的说明；无差异返回 null。
 */
export function connectionRetargetNotice(
  editor: Editor,
  from: ConnectionFrom,
  targetShapeId: TLShapeId,
  dropPagePt?: { x: number; y: number }
): string | null {
  if (!dropPagePt || (from.memberIds?.length ?? 0) > 1) return null
  const target = editor.getShape<NodeCardShape>(targetShapeId)
  const targetSpec = target ? getNodeType(target.props.nodeType) : undefined
  if (!target || !targetSpec) return null
  const source = editor.getShape<NodeCardShape>(from.shapeId)
  const sourceSpec = source ? getNodeType(source.props.nodeType) : undefined
  const sourcePort =
    source && sourceSpec
      ? getNodePorts(sourceSpec, source).out.find((port) => port.id === from.portId)
      : undefined
  if (!sourcePort) return null

  const resolved = resolveTargetInputPort(
    editor,
    target,
    targetSpec,
    sourcePort,
    dropPagePt,
    undefined,
    from.shapeId
  )
  if ('error' in resolved || !resolved.aimed || resolved.aimed.id === resolved.port.id) {
    return null
  }
  const aimed = resolved.aimed
  const aimedCompatible = portPairCompatible(sourcePort, aimed)
  const reason = aimedCompatible ? '端口已被占用' : `端口不接收 ${sourcePort.type}`
  return `已改连「${resolved.port.name}」：落点「${aimed.name}」${reason}`
}

export function tryConnect(
  editor: Editor,
  from: ConnectionFrom,
  targetShapeId: TLShapeId,
  dropPagePt?: { x: number; y: number },
  preferredTargetPortId?: string
): string | null {
  if ((from.memberIds?.length ?? 0) > 1) {
    const result = tryConnectBatch(editor, from, targetShapeId, dropPagePt, preferredTargetPortId)
    if (result.error) return result.error
    return result.skipped > 0
      ? `已批量连接 ${result.created} 个节点；${result.skipped} 个已存在相同连接`
      : null
  }
  const target = editor.getShape<NodeCardShape>(targetShapeId)
  if (!target) return '目标节点不存在'
  if (target.id === from.shapeId) return '不能连接到自身'

  const targetSpec = getNodeType(target.props.nodeType)
  if (!targetSpec) return '目标节点类型未知'

  const source = editor.getShape<NodeCardShape>(from.shapeId)
  const sourceSpec = source ? getNodeType(source.props.nodeType) : undefined
  const sourcePorts = source && sourceSpec ? getNodePorts(sourceSpec, source) : null
  const sourcePort = sourcePorts?.out.find((port) => port.id === from.portId)
  if (!source || !sourceSpec || !sourcePort) return '源节点或输出端口不存在'

  const resolved = resolveTargetInputPort(
    editor,
    target,
    targetSpec,
    sourcePort,
    dropPagePt,
    preferredTargetPortId,
    from.shapeId
  )
  if ('error' in resolved) return resolved.error
  const port = resolved.port

  const endpoint: EdgeEndpoint = { shapeId: targetShapeId, portId: port.id }
  if (edgeExists(editor, { shapeId: from.shapeId, portId: from.portId }, endpoint)) {
    return '已存在相同连线'
  }
  if (reaches(editor, targetShapeId, from.shapeId)) {
    return '不能创建循环连线'
  }

  if (!createEdgeInView(editor, { shapeId: from.shapeId, portId: from.portId }, endpoint, true, 'append')) {
    return '创建连线失败'
  }
  return null
}

interface ResolvedSourcePort {
  port: PortDecl
}

/**
 * 解析反向拖线（从输入端口拖出）应使用的源输出端口：
 * 在目标节点兼容输出口里取离落点最近者；`preferredSourcePortId` 来自创建菜单
 * 的显式选择（新建节点的具体输出端口）。
 */
function resolveSourceOutputPort(
  editor: Editor,
  source: NodeCardShape,
  sourceSpec: NodeTypeSpec,
  inputPort: PortDecl,
  dropPagePt?: { x: number; y: number },
  preferredSourcePortId?: string
): ResolvedSourcePort | { error: string } {
  const sourcePorts = getNodePorts(sourceSpec, source)
  const compatible = sourcePorts.out.filter((port) => portPairCompatible(port, inputPort))
  if (compatible.length === 0) {
    return { error: `「${sourceSpec.label}」无法提供「${inputPort.name}」需要的内容，请换一个来源节点。` }
  }
  let port: PortDecl = compatible[0]
  if (preferredSourcePortId) {
    const preferred = compatible.find((candidate) => candidate.id === preferredSourcePortId)
    if (!preferred) return { error: `${sourceSpec.label} 的指定输出端口不可用` }
    port = preferred
  } else if (dropPagePt && compatible.length > 1) {
    const bounds = editor.getShapePageBounds(source.id)
    if (!bounds) return { error: '源节点位置不可用' }
    const layout = createNodePortLayout(
      sourcePorts.out,
      collectNodePortConnections(editor).get(source.id)?.out ?? new Set<string>(),
      source.props.h,
      new Set(compatible.map((port) => port.id)),
      dynamicPortIdsForShape(source).out
    )
    let bestDist = Infinity
    for (const candidate of compatible) {
      const y = layout.offsets.get(candidate.id) ?? source.props.h / 2
      const pageY = source.props.h > 0 ? bounds.y + (bounds.height * y) / source.props.h : bounds.y
      // 输出端口位于卡片右侧；距离按 (右缘, 端口纵向位置) 计算。
      const d = Math.hypot(dropPagePt.x - bounds.maxX, dropPagePt.y - pageY)
      if (d < bestDist) {
        bestDist = d
        port = candidate
      }
    }
  }
  return { port }
}

/**
 * 反向拖线：从输入端口拖出，落到上游节点的输出侧建立正向边。
 *
 * 与 tryConnect 共用同一套校验语义（类型/Schema、单值占用、重复、环路），
 * 只是把“解析目标输入端口”换成“解析源输出端口”；建出的边永远是
 * source.out → target.in，与正向拖线同构，不存在反向数据流。
 */
export function tryConnectFromInput(
  editor: Editor,
  from: ConnectionFrom,
  upstreamShapeId: TLShapeId,
  dropPagePt?: { x: number; y: number },
  preferredSourcePortId?: string
): string | null {
  if (from.direction !== 'in') return '连线方向错误'
  if ((from.memberIds?.length ?? 0) > 1) return '输入端口拖线不支持批量'
  const target = editor.getShape<NodeCardShape>(from.shapeId)
  if (!target) return '目标节点不存在'
  if (target.id === upstreamShapeId) return '不能连接到自身'
  const targetSpec = getNodeType(target.props.nodeType)
  if (!targetSpec) return '目标节点类型未知'
  const targetPorts = getNodePorts(targetSpec, target)
  const inputPort = targetPorts.in.find((port) => port.id === from.portId)
  if (!inputPort) return '目标输入端口不存在'
  if (
    inputPort.cardinality === 'one' &&
    inputPortOccupiedByOther(editor, { shapeId: target.id, portId: inputPort.id }, upstreamShapeId)
  ) {
    return `「${inputPort.name}」已有连线，单值输入请先断开原连线`
  }

  const upstream = editor.getShape<NodeCardShape>(upstreamShapeId)
  const upstreamSpec = upstream ? getNodeType(upstream.props.nodeType) : undefined
  if (!upstream || !upstreamSpec) return '源节点不存在'

  const resolved = resolveSourceOutputPort(
    editor,
    upstream,
    upstreamSpec,
    inputPort,
    dropPagePt,
    preferredSourcePortId
  )
  if ('error' in resolved) return resolved.error

  const fromEndpoint: EdgeEndpoint = { shapeId: upstreamShapeId, portId: resolved.port.id }
  const toEndpoint: EdgeEndpoint = { shapeId: target.id, portId: inputPort.id }
  if (edgeExists(editor, fromEndpoint, toEndpoint)) return '已存在相同连线'
  // 新边是 upstream → target；成环当且仅当 target 已能沿连线到达 upstream。
  if (reaches(editor, target.id, upstreamShapeId)) return '不能创建循环连线'
  if (!createEdgeInView(editor, fromEndpoint, toEndpoint, true, 'append')) return '创建连线失败'
  return null
}

/**
 * 两个节点被同时选中后拖近时的便捷连接。
 *
 * 只在左右相邻、垂直距离合理的情况下尝试，并始终复用 tryConnect 的端口、Schema、
 * 单值占用和环路校验；因此它不会把“靠近”误变成绕过契约的连线。
 */
export function tryAutoConnectNearby(
  editor: Editor,
  firstId: TLShapeId,
  secondId: TLShapeId
): boolean {
  const first = editor.getShape<NodeCardShape>(firstId)
  const second = editor.getShape<NodeCardShape>(secondId)
  if (!first || !second || first.id === second.id) return false

  const firstBounds = editor.getShapePageBounds(first.id)
  const secondBounds = editor.getShapePageBounds(second.id)
  if (!firstBounds || !secondBounds) return false

  const firstCenter = firstBounds.center
  const secondCenter = secondBounds.center
  const left = firstCenter.x <= secondCenter.x ? first : second
  const right = left.id === first.id ? second : first
  const leftBounds = left.id === first.id ? firstBounds : secondBounds
  const rightBounds = right.id === first.id ? firstBounds : secondBounds
  const gap = Math.max(0, rightBounds.x - leftBounds.maxX)
  const verticalDistance = Math.abs(firstCenter.y - secondCenter.y)
  // 只有确实在“拖近对方输入侧”时才触发，避免普通框选时产生意外连线。
  if (gap > 140 || verticalDistance > 180) return false

  const sourceSpec = getNodeType(left.props.nodeType)
  if (!sourceSpec) return false
  const outputs = getNodePorts(sourceSpec, left).out
  for (const output of outputs) {
    if (
      tryConnect(
        editor,
        { shapeId: left.id, portId: output.id, portType: output.type, schema: output.schema },
        right.id,
        { x: rightBounds.x, y: rightBounds.y + rightBounds.height / 2 }
      ) === null
    ) {
      return true
    }
  }
  return false
}

/** 画布保存和隔离运行共用同一份节点派生，运行时不复用旧正文或固定配置。 */
export function deriveCanvasNode(s: NodeCardShape): CanvasNode {
  const spec = getNodeType(s.props.nodeType)
  const resolved = spec
    ? getNodePorts(spec, s)
    : { in: [] as PortDecl[], out: [] as PortDecl[] }
  const ports: PortDecl[] = [...resolved.in, ...resolved.out]
  return {
    id: s.id,
    type: s.props.nodeType as CanvasNode['type'],
    contractVersion: spec?.contractVersion ?? 1,
    title: s.props.title,
    x: s.x,
    y: s.y,
    w: s.props.w,
    h: s.props.h,
    ports,
    // 图数据中保留固定配置，但不再把它混入用户正文 content。
    // 媒体的"位置"必须随节点走 params（F-IMG-02）：headless toShape 与画布
    // nodeCardProps 都从 params.mediaPath/mediaMime 恢复媒体，缺了它
    // 桌面建的项目无法 headless 运行，headless 产出也无法在画布恢复。
    params: {
      ...(s.props.config ? { config: s.props.config } : {}),
      ...(s.props.mediaPath ? { mediaPath: s.props.mediaPath } : {}),
      ...(s.props.mediaMime ? { mediaMime: s.props.mediaMime } : {})
    },
    content: s.props.mediaId
      ? { kind: 'media', mediaId: s.props.mediaId }
      : s.props.text
        ? { kind: 'text', text: s.props.text }
        : { kind: 'empty' },
    exec: { status: (s.props.exec as ExecStatus) ?? 'idle' },
    meta: {
      source: 'input',
      createdAt: Date.now(),
      ...((s.meta as Record<string, unknown> | undefined)?.compositeManifest
        ? { compositeManifest: (s.meta as Record<string, unknown>).compositeManifest }
        : {})
    }
  }
}

/** 保存时从画布 shapes 派生图数据（node-card → CanvasNode，arrow+binding → CanvasEdge） */
export function deriveGraph(editor: Editor): {
  nodes: CanvasNode[]
  edges: CanvasEdge[]
  groups: GroupDecl[]
} {
  const nodes: CanvasNode[] = []
  const edges: CanvasEdge[] = []
  const groups: GroupDecl[] = []

  for (const shape of editor
    .getCurrentPageShapes()
    .sort((a, b) => String(a.index ?? '').localeCompare(String(b.index ?? '')))) {
    if (shape.type === 'node-card') {
      nodes.push(deriveCanvasNode(shape as NodeCardShape))
    } else if (shape.type === 'arrow') {
      // 循环分支的视觉溯源箭头只有绑定、没有端口 meta，不是数据边，不进语义图。
      if (typeof shape.meta?.iterationProvenance === 'string') continue
      const { start, end } = getArrowBindings(editor, shape.id)
      if (!start || !end) continue
      if (editor.getShape(start.toId)?.type !== 'node-card') continue
      if (editor.getShape(end.toId)?.type !== 'node-card') continue
      edges.push({
        id: shape.id,
        from: { nodeId: start.toId, portId: (shape.meta?.fromPort as string) ?? '' },
        to: { nodeId: end.toId, portId: (shape.meta?.toPort as string) ?? '' },
        ...(typeof shape.meta?.connectOrder === 'number'
          ? { connectOrder: shape.meta.connectOrder as number }
          : {})
      })
    } else if (shape.type === 'group') {
      const nodeIds = editor
        .getSortedChildIdsForParent(shape.id)
        .filter((id) => editor.getShape(id)?.type === 'node-card')
      if (nodeIds.length >= 2) {
        groups.push({ id: shape.id, name: '分组', nodeIds, kind: 'plain' })
      }
    }
  }

  return { nodes, edges, groups }
}

/**
 * 画布卡片使用的已连接输入快照。
 *
 * 此处刻意从 Arrow binding + `fromPort` / `toPort` 读取关系，再经来源节点的
 * `projectOutputs` 取得当前已持久化输出。它既不扫描上游节点标题，也不按节点类型
 * 猜测数据；失效输出仍保留为 `null`，让 UI 可以如实提示“已连接，等待上游输出”。
 */
export interface ConnectedNodeInput {
  targetPortId: string
  targetPortName: string
  targetPortCardinality: PortDecl['cardinality']
  sourceNodeId: TLShapeId
  sourceNodeName: string
  sourcePortId: string
  sourcePortName: string
  sourcePortType: PortDecl['type']
  sourcePortSchema?: PortDecl['schema']
  /** 同一目标输入端口内的真实边顺序，从 1 开始。 */
  order: number
  value: NodeValue | null
}

export function readConnectedNodeInputs(
  editor: Editor,
  targetNodeId: TLShapeId
): ConnectedNodeInput[] {
  const incoming = nodePageIndex(editor).orderedIncomingByNode.get(targetNodeId)
  if (!incoming || incoming.length === 0) return EMPTY_CONNECTED_INPUTS

  const target = editor.getShape<NodeCardShape>(targetNodeId)
  const targetSpec = target ? getNodeType(target.props.nodeType) : undefined
  if (!target || !targetSpec) return EMPTY_CONNECTED_INPUTS

  const targetPorts = getNodePorts(targetSpec, target).in
  const perPortOrder = new Map<string, number>()
  const seenConnections = new Set<string>()
  const connected: ConnectedNodeInput[] = []

  for (const edge of incoming) {
    const { startId, endId, fromPort: sourcePortId, toPort: targetPortId } = edge
    if (!startId || !endId || !sourcePortId || !targetPortId || endId !== targetNodeId) continue
    const connectionKey = `${startId}:${sourcePortId}->${endId}:${targetPortId}`
    if (seenConnections.has(connectionKey)) continue
    seenConnections.add(connectionKey)

    const targetPort = targetPorts.find((port) => port.id === targetPortId)
    const source = editor.getShape<NodeCardShape>(startId)
    const sourceSpec = source ? getNodeType(source.props.nodeType) : undefined
    if (!targetPort || !source || !sourceSpec) continue
    const sourcePort = getNodePorts(sourceSpec, source).out.find((port) => port.id === sourcePortId)
    if (!sourcePort) continue

    const order = (perPortOrder.get(targetPort.id) ?? 0) + 1
    perPortOrder.set(targetPort.id, order)
    connected.push({
      targetPortId: targetPort.id,
      targetPortName: targetPort.name,
      targetPortCardinality: targetPort.cardinality,
      sourceNodeId: source.id,
      sourceNodeName: source.props.title,
      sourcePortId: sourcePort.id,
      sourcePortName: sourcePort.name,
      sourcePortType: sourcePort.type,
      sourcePortSchema: sourcePort.schema,
      order,
      value: projectNodeOutputs(source)[sourcePort.id] ?? null
    })
  }
  if (connected.length === 0) return EMPTY_CONNECTED_INPUTS
  return connected.sort(
    (left, right) =>
      targetPorts.findIndex((port) => port.id === left.targetPortId) -
        targetPorts.findIndex((port) => port.id === right.targetPortId) || left.order - right.order
  )
}

/** Move just this target port's current slot. Read ranks again at click time;
 * stale rows, running/readonly canvases and unavailable neighbors are no-ops. */
export function moveInputSlot(editor: Editor, id: TLShapeId, portId: string, arrowId: TLShapeId, delta: -1 | 1): boolean {
  const target = editor.getShape<NodeCardShape>(id)
  const spec = target?.type === 'node-card' ? getNodeType(target.props.nodeType) : undefined
  if (!target || !spec || editor.getIsReadonly() || editor.isShapeOrAncestorLocked(id) ||
      ['pending', 'queued', 'running'].includes(target.props.exec) ||
      !getNodePorts(spec, target).in.some(port => port.id === portId && port.cardinality === 'many')) return false
  const edges = (nodePageIndex(editor).orderedIncomingByNode.get(id) ?? [])
    .filter(row => row.startId && row.fromPort && !row.iterationProvenance && row.toPort === portId)
  const index = edges.findIndex(row => row.arrowId === arrowId)
  const next = index + delta
  if (index < 0 || next < 0 || next >= edges.length) return false
  ;[edges[index], edges[next]] = [edges[next], edges[index]]
  editor.markHistoryStoppingPoint('before-input-order')
  editor.run(() => {
    for (const [i, edge] of edges.entries())
      if (edge.connectOrder !== i + 1)
        editor.updateShape({ id: edge.arrowId, type: 'arrow', meta: { ...edge.arrow.meta, connectOrder: i + 1 } })
  })
  editor.markHistoryStoppingPoint('input-order')
  return true
}

/**
 * 实时收集连入某节点的上游文本内容（用于对话/图片等节点手动触发时自动注入上下文）。
 * 遍历画布上的 arrow bindings，找到所有 → targetNodeId 的边，取源节点的文本输出。
 */
export function gatherUpstreamText(
  editor: Editor,
  targetNodeId: TLShapeId,
  targetPortId = 'in-text'
): string {
  const incoming = nodePageIndex(editor).orderedIncomingByNode.get(targetNodeId)
  if (!incoming || incoming.length === 0) return ''
  const parts: string[] = []
  const seenConnections = new Set<string>()
  const seenTextsBySource = new Map<TLShapeId, Set<string>>()
  for (const edge of incoming) {
    if (!edge.startId || edge.endId !== targetNodeId || edge.toPort !== targetPortId) continue
    const src = editor.getShape<NodeCardShape>(edge.startId)
    if (!src || src.type !== 'node-card') continue
    const fromPort = edge.fromPort
    if (!fromPort) continue
    const connectionKey = `${edge.startId}:${fromPort}->${edge.endId}:${targetPortId}`
    if (seenConnections.has(connectionKey)) continue
    seenConnections.add(connectionKey)
    const output = projectNodeOutputs(src)[fromPort]
    if ((output?.kind === 'text' || output?.kind === 'markdown') && output.text.trim()) {
      const text = output.text.trim()
      const seen = seenTextsBySource.get(edge.startId) ?? new Set<string>()
      if (seen.has(text)) continue
      seen.add(text)
      seenTextsBySource.set(edge.startId, seen)
      parts.push(text)
    }
  }
  return parts.join(TEXT_MERGE_SEPARATOR)
}

/**
 * 收集进入目标节点的第一个结构化 JSON 输出。
 * 手动操作与工作流使用同一端口约定：脚本/分镜板输出 { shots }，JSON 输出自身内容，
 * 代码节点输出其最近一次运行结果。解析失败返回 null，不把普通文本伪装成 JSON。
 */
export function gatherUpstreamJson(
  editor: Editor,
  targetNodeId: TLShapeId,
  targetPortId = 'in-json'
): unknown | null {
  const incoming = nodePageIndex(editor).incomingByNode.get(targetNodeId)
  if (!incoming || incoming.length === 0) return null
  for (const edge of incoming) {
    if (!edge.startId || edge.endId !== targetNodeId || edge.toPort !== targetPortId || !edge.fromPort)
      continue
    const source = editor.getShape<NodeCardShape>(edge.startId)
    if (!source || source.type !== 'node-card') continue
    const output = projectNodeOutputs(source)[edge.fromPort]
    if (output?.kind === 'json' || output?.kind === 'camera') return output.data
  }
  return null
}

/** 读取指定媒体输入端口的第一个真实资产输出；图片资产与生图节点使用相同协议。 */
export function gatherUpstreamMedia<K extends 'image' | 'video' | 'audio' | 'file'>(
  editor: Editor,
  targetNodeId: TLShapeId,
  targetPortId: string,
  kind: K
): Extract<NodeValue, { kind: K }> | null {
  const incoming = nodePageIndex(editor).incomingByNode.get(targetNodeId)
  if (!incoming || incoming.length === 0) return null
  for (const edge of incoming) {
    if (
      !edge.startId ||
      edge.endId !== targetNodeId ||
      edge.toPort !== targetPortId ||
      !edge.fromPort
    )
      continue
    const source = editor.getShape<NodeCardShape>(edge.startId)
    if (!source || source.type !== 'node-card') continue
    const output = projectNodeOutputs(source)[edge.fromPort]
    if (output?.kind === kind) return output as Extract<NodeValue, { kind: K }>
  }
  return null
}

/**
 * 收集某个 many 媒体端口的所有真实资产输出，顺序遵循画布边的保存顺序。
 * 交互式节点（如导演台）可把它显示为资源列表，但不得通过节点类型或标题猜测来源。
 */
export function gatherUpstreamMediaList<K extends 'image' | 'video' | 'audio' | 'file'>(
  editor: Editor,
  targetNodeId: TLShapeId,
  targetPortId: string,
  kind: K
): Extract<NodeValue, { kind: K }>[] {
  return gatherUpstreamMediaSources(editor, targetNodeId, targetPortId, kind).map(
    (item) => item.value
  )
}

export function gatherUpstreamMediaSources<K extends 'image' | 'video' | 'audio' | 'file'>(
  editor: Editor,
  targetNodeId: TLShapeId,
  targetPortId: string,
  kind: K
): { source: NodeCardShape; value: Extract<NodeValue, { kind: K }> }[] {
  const ordered = nodePageIndex(editor).orderedIncomingByNode.get(targetNodeId)
  if (!ordered || ordered.length === 0) return []
  const assets: { source: NodeCardShape; value: Extract<NodeValue, { kind: K }> }[] = []
  for (const edge of ordered) {
    if (
      !edge.startId ||
      edge.endId !== targetNodeId ||
      edge.toPort !== targetPortId ||
      !edge.fromPort
    )
      continue
    const source = editor.getShape<NodeCardShape>(edge.startId)
    if (!source || source.type !== 'node-card') continue
    const output = projectNodeOutputs(source)[edge.fromPort]
    if (output?.kind === kind)
      assets.push({ source, value: output as Extract<NodeValue, { kind: K }> })
  }
  return assets
}

export function hasIncomingConnection(
  editor: Editor,
  targetNodeId: TLShapeId,
  targetPortId: string
): boolean {
  return countIncomingConnections(editor, targetNodeId, targetPortId) > 0
}

/**
 * 多值输入端口上的连线数量。结构数据节点用它决定 {{input[n]}} 的可用下标，
 * 因此 UI 不必再让用户猜测「第几个输入」对应哪条边。
 */
export function countIncomingConnections(
  editor: Editor,
  targetNodeId: TLShapeId,
  targetPortId: string
): number {
  const incoming = nodePageIndex(editor).incomingByNode.get(targetNodeId)
  if (!incoming || incoming.length === 0) return 0
  let count = 0
  for (const edge of incoming) {
    if (edge.toPort === targetPortId && edge.endId === targetNodeId) count += 1
  }
  return count
}
