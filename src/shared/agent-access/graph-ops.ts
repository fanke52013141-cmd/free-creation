import { z } from 'zod'
import { TimelineEditPlanSchema } from '../timeline-edit-plan'
import { ACTIVE_NODE_TYPE_IDS } from '../types'
import { ChatPatchOpsSchema } from './chat-ops'

// 图编辑公共契约（F1/F2）：main 预检、renderer 权威应用、CLI/MCP 输入共用同一 Schema。
// graph.patch 只接收有限的 typed 操作；不接收整份 tldraw 快照或任意 meta 覆盖。
// 渲染侧 planGraphPatch 用同一 Schema 与节点 Spec 做整体校验后原子应用。

export const GRAPH_PATCH_MAX_OPS = 200
export const GRAPH_NODE_TEXT_MAX_CHARS = 200_000
export const GRAPH_NODE_CONFIG_MAX_BYTES = 64 * 1024
export const GRAPH_NODE_TITLE_MAX_CHARS = 200
export const GRAPH_VIEW_MAX_NODES = 200
export const GRAPH_VIEW_MAX_EDGES = 2000
export const GRAPH_NODE_COORD_LIMIT = 100_000
export const GRAPH_NODE_SIZE_LIMIT = 4000

export const accessNodeId = z.string().regex(/^shape:[a-zA-Z0-9_-]{1,160}$/)
export const accessClientRef = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
export const accessPortId = z
  .string()
  .regex(/^(in|out)-[a-zA-Z0-9-]{1,80}$/)
  .max(100)

const coord = z.number().finite().min(-GRAPH_NODE_COORD_LIMIT).max(GRAPH_NODE_COORD_LIMIT)

const nodeCreate = z
  .object({
    action: z.literal('node.create'),
    /** 客户端临时引用：同批 edge.create 端口与回执 created 映射用它寻址。 */
    ref: accessClientRef.optional(),
    /**
     * 可创建节点 + 内部节点流实例。`composite` 不从节点面板新建，
     * 但外部插入固定版本实例必须与 GUI「节点库 → 插入」走同一条图编辑路径。
     */
    nodeType: z.union([z.enum(ACTIVE_NODE_TYPE_IDS), z.literal('composite')]),
    title: z.string().max(GRAPH_NODE_TITLE_MAX_CHARS).optional(),
    x: coord,
    y: coord,
    w: z.number().finite().min(40).max(GRAPH_NODE_SIZE_LIMIT).optional(),
    h: z.number().finite().min(40).max(GRAPH_NODE_SIZE_LIMIT).optional(),
    text: z.string().max(GRAPH_NODE_TEXT_MAX_CHARS).optional(),
    /** 固定配置键值合并到该类型 GUI 初始配置之上；null 值删除键。 */
    config: z.record(z.string(), z.unknown()).optional(),
    /** 素材引用：mediaId 必须已经 media.import 登记到同一项目，main 预检解析归属。 */
    media: z.object({ mediaId: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/) }).strict().optional()
  })
  .strict()

const nodeUpdate = z
  .object({
    action: z.literal('node.update'),
    nodeId: z.string().min(1).max(180),
    title: z.string().max(GRAPH_NODE_TITLE_MAX_CHARS).optional(),
    x: coord.optional(),
    y: coord.optional(),
    w: z.number().finite().min(40).max(GRAPH_NODE_SIZE_LIMIT).optional(),
    h: z.number().finite().min(40).max(GRAPH_NODE_SIZE_LIMIT).optional(),
    text: z.string().max(GRAPH_NODE_TEXT_MAX_CHARS).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    /** 替换素材引用（null 清除素材字段）。 */
    media: z.object({ mediaId: z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/) }).strict().optional(),
    timelineEditPlan: TimelineEditPlanSchema.optional(),
    videoMarker: z.object({
      action: z.enum(['add', 'remove']),
      mediaId: z.string().min(1).max(200),
      timeMs: z.number().int().nonnegative()
    }).strict().optional(),
    order: z.enum(['front', 'back']).optional()
  })
  .strict()

const nodeDelete = z
  .object({ action: z.literal('node.delete'), nodeId: z.string().min(1).max(180) })
  .strict()

const edgeEndpoint = z.object({ nodeId: z.string().min(1).max(180), portId: accessPortId }).strict()

const edgeCreate = z
  .object({
    action: z.literal('edge.create'),
    ref: accessClientRef.optional(),
    from: edgeEndpoint,
    to: edgeEndpoint,
    /** 多值输入的接入顺序（1 起）；缺省按画布连线记录顺序。 */
    connectOrder: z.number().int().min(1).max(999).optional()
  })
  .strict()

const edgeDelete = z
  .object({ action: z.literal('edge.delete'), edgeId: accessNodeId })
  .strict()

// chat.* 操作：只针对对话节点（main 预检校验 nodeId 为 chat 类型）；
// 结构编辑走权威宿主同一 chat-data 解析，不绕过会话语义。
const chatNodeOp = z
  .object({ action: z.literal('chat.patch'), nodeId: z.string().min(1).max(180), ops: ChatPatchOpsSchema })
  .strict()

/** 对齐/均分模式：与 GUI 多选工具栏（MultiSelectToolbar）的 AlignMode 完全一致。 */
export const GRAPH_ALIGN_MODES = [
  'left',
  'right',
  'center-h',
  'center-v',
  'distribute-h',
  'distribute-v'
] as const
export type GraphAlignMode = (typeof GRAPH_ALIGN_MODES)[number]

/** 复制节点：可选偏移与原引用；复制只带结构（配置/正文/素材引用），不带运行结果。 */
const nodeDuplicate = z
  .object({
    action: z.literal('node.duplicate'),
    nodeId: z.string().min(1).max(180),
    dx: coord.optional(),
    dy: coord.optional(),
    /** 新节点标题；省略则沿用原标题。 */
    title: z.string().max(GRAPH_NODE_TITLE_MAX_CHARS).optional(),
    /** 为复制出的节点登记客户端引用，供同批后续 op 使用。 */
    ref: accessClientRef.optional()
  })
  .strict()

/** 对齐/均分：至少两个节点；坐标由与 GUI 相同的算法计算。 */
const layoutAlign = z
  .object({
    action: z.literal('layout.align'),
    mode: z.enum(GRAPH_ALIGN_MODES),
    nodeIds: z.array(z.string().min(1).max(180)).min(2).max(GRAPH_PATCH_MAX_OPS)
  })
  .strict()

/** 组合：把若干节点归入一个新的 tldraw group（与 GUI「组合」同一 groupShapes）。 */
const groupCreate = z
  .object({
    action: z.literal('group.create'),
    nodeIds: z.array(z.string().min(1).max(180)).min(2).max(GRAPH_PATCH_MAX_OPS),
    ref: accessClientRef.optional()
  })
  .strict()

/** 解组：取消一个既有 group（与 GUI「拆分」同一 ungroupShapes）。 */
const groupDelete = z
  .object({ action: z.literal('group.delete'), groupId: z.string().min(1).max(180) })
  .strict()

const backdropCreate = z.object({
  action: z.literal('backdrop.create'),
  backdropId: accessNodeId,
  nodeIds: z.array(z.union([accessNodeId, accessClientRef])).min(2).max(GRAPH_PATCH_MAX_OPS)
}).strict()

const backdropDelete = z.object({
  action: z.literal('backdrop.delete'),
  backdropId: accessNodeId
}).strict()

const backdropUpdate = z.object({
  action: z.literal('backdrop.update'),
  backdropId: accessNodeId,
  title: z.string().trim().max(100).optional(),
  addNodeIds: z.array(z.union([accessNodeId, accessClientRef])).min(1).max(GRAPH_PATCH_MAX_OPS).optional(),
  removeNodeIds: z.array(z.union([accessNodeId, accessClientRef])).min(1).max(GRAPH_PATCH_MAX_OPS).optional(),
  color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  fillOpacity: z.number().min(0).max(1).optional()
}).strict()

const backdropArrange = z.object({
  action: z.literal('backdrop.arrange'),
  backdropId: accessNodeId,
  layout: z.enum(['grid', 'horizontal', 'vertical']).optional(),
  gapX: z.number().int().min(0).max(1000).optional(),
  gapY: z.number().int().min(0).max(1000).optional()
}).strict()

const backdropMove = z.object({
  action: z.literal('backdrop.move'),
  backdropId: accessNodeId,
  dx: coord,
  dy: coord
}).strict()

/**
 * 切换结果版本：把节点当前引用切换到它自己结果集合里的另一条产物
 * （与 GUI 资产节点"选择结果版本"同一 selectMediaResult）。
 * 只允许在本节点已有的结果集合里选——不能指向任意 mediaId，否则等于换掉了产物来源。
 */
const nodeSelectResult = z
  .object({
    action: z.literal('node.select-result'),
    nodeId: z.string().min(1).max(180),
    mediaId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
  })
  .strict()

export const GraphPatchOpSchema = z.discriminatedUnion('action', [
  nodeCreate,
  nodeUpdate,
  nodeDelete,
  edgeCreate,
  edgeDelete,
  chatNodeOp,
  nodeDuplicate,
  layoutAlign,
  groupCreate,
  groupDelete,
  backdropCreate,
  backdropDelete,
  backdropUpdate,
  backdropArrange,
  backdropMove,
  nodeSelectResult
])
export type GraphPatchOp = z.infer<typeof GraphPatchOpSchema>

export const GraphPatchOpsSchema = z.array(GraphPatchOpSchema).min(1).max(GRAPH_PATCH_MAX_OPS)

/** 图读取 DTO（persisted 与 latest 两种视图同构；config/text 走 node.get 显式读取）。 */
export const graphNodeDto = z
  .object({
    nodeId: z.string(),
    type: z.string(),
    contractVersion: z.number().int().nonnegative(),
    title: z.string().max(GRAPH_NODE_TITLE_MAX_CHARS),
    x: z.number(),
    y: z.number(),
    w: z.number(),
    h: z.number(),
    ports: z.array(
      z
        .object({
          id: z.string(),
          dir: z.enum(['in', 'out']),
          type: z.string(),
          required: z.boolean(),
          cardinality: z.enum(['one', 'many']),
          name: z.string().max(80),
          schema: z.object({ id: z.string(), version: z.number() }).optional()
        })
        .strict()
    ),
    contentKind: z.enum(['text', 'media', 'empty']),
    mediaId: z.string().optional()
  })
  .strict()

export const graphEdgeDto = z
  .object({
    edgeId: z.string(),
    from: z.object({ nodeId: z.string(), portId: z.string() }).strict(),
    to: z.object({ nodeId: z.string(), portId: z.string() }).strict(),
    connectOrder: z.number().int().optional()
  })
  .strict()

export const graphGroupDto = z
  .object({ groupId: z.string(), name: z.string().max(120), nodeIds: z.array(z.string()) })
  .strict()

export const graphBackdropDto = z.object({
  backdropId: z.string(), title: z.string().max(100), nodeIds: z.array(z.string()),
  x: z.number(), y: z.number(), w: z.number(), h: z.number(),
  color: z.string().regex(/^#[0-9a-f]{6}$/i), fillOpacity: z.number().min(0).max(1)
}).strict()

type GraphBackdrop = z.infer<typeof graphBackdropDto>
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** Select known public board fields only; no raw tldraw record, meta, or file contents leave the host. */
export function projectBackdrops(shapes: readonly unknown[]): GraphBackdrop[] {
  const out: GraphBackdrop[] = []
  for (const shape of shapes) {
    if (!record(shape) || shape.type !== 'backdrop' || !record(shape.props)) continue
    const { title, memberIds, w, h, color, fillOpacity } = shape.props
    const parsed = graphBackdropDto.safeParse({
      backdropId: shape.id, title: typeof title === 'string' ? title.slice(0, 100) : '',
      nodeIds: memberIds ?? [], x: shape.x, y: shape.y, w, h, color, fillOpacity
    })
    if (parsed.success) out.push(parsed.data)
  }
  return out
}

/** Legacy projects keep the board in the visual snapshot, not in semantic nodes or groups. */
export function persistedBackdrops(snapshot: unknown): GraphBackdrop[] {
  if (!record(snapshot) || !record(snapshot.store)) return []
  return projectBackdrops(Object.values(snapshot.store).filter((item) => record(item) && item.typeName === 'shape'))
}

const relationPage = z.object({
  offset: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(GRAPH_VIEW_MAX_NODES)
}).strict()
export const graphRelationPages = z.object({
  edges: relationPage.extend({ limit: z.number().int().min(1).max(GRAPH_VIEW_MAX_EDGES) }).optional(),
  groups: relationPage.optional(),
  backdrops: relationPage.optional()
}).strict()
export type GraphRelationPages = z.infer<typeof graphRelationPages>
const pageInfo = z.object({
  total: z.number().int().nonnegative(), offset: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable()
}).strict()
export const graphPageInfo = z.object({
  nodes: pageInfo, edges: pageInfo, groups: pageInfo, backdrops: pageInfo
}).strict()
const position = (total: number, offset: number, limit: number): z.infer<typeof pageInfo> => ({
  total, offset, nextOffset: offset + limit < total ? offset + limit : null
})
export interface GraphViewSource {
  backdrops?: readonly GraphBackdrop[]
  nodes: ReadonlyArray<{
    id: string
    type: string
    contractVersion: number
    title: string
    x: number
    y: number
    w: number
    h: number
    ports: ReadonlyArray<PortDeclLike>
    content: { kind: string; mediaId?: string }
  }>
  edges: ReadonlyArray<{
    id: string
    from: { nodeId: string; portId: string }
    to: { nodeId: string; portId: string }
    connectOrder?: number
  }>
  groups: ReadonlyArray<{ id: string; name: string; nodeIds: string[] }>
}

interface PortDeclLike {
  id: string
  dir: 'in' | 'out'
  type: string
  required: boolean
  cardinality: 'one' | 'many'
  name?: string
  description?: string
  schema?: { id: string; version: number }
}

/** persisted/latest 两种视图共用的 DTO 投影；config 与正文不进入目录视图，走 node.get。 */
export function toGraphView(
  source: GraphViewSource,
  offset: number,
  limit: number,
  pages: GraphRelationPages = {}
): {
  total: number; offset: number
  nodes: z.infer<typeof graphNodeDto>[]; edges: z.infer<typeof graphEdgeDto>[]
  groups: z.infer<typeof graphGroupDto>[]; backdrops: GraphBackdrop[]
  pages: z.infer<typeof graphPageInfo>
} {
  const sorted = [...source.nodes].sort((a, b) => a.id.localeCompare(b.id))
  const page = sorted.slice(offset, offset + limit)
  const nodeIds = new Set(sorted.map((n) => n.id))
  const edges = [...source.edges]
    .filter((edge) => nodeIds.has(edge.from.nodeId) && nodeIds.has(edge.to.nodeId))
    .sort((a, b) => a.id.localeCompare(b.id))
  const groups = [...source.groups].sort((a, b) => a.id.localeCompare(b.id))
  const boards = [...(source.backdrops ?? [])].sort((a, b) => a.backdropId.localeCompare(b.backdropId))
  const ep = pages.edges ?? { offset: 0, limit: GRAPH_VIEW_MAX_EDGES }
  const gp = pages.groups ?? { offset: 0, limit: GRAPH_VIEW_MAX_NODES }
  const bp = pages.backdrops ?? { offset: 0, limit: GRAPH_VIEW_MAX_NODES }
  return {
    pages: {
      nodes: position(sorted.length, offset, limit),
      edges: position(edges.length, ep.offset, ep.limit),
      groups: position(groups.length, gp.offset, gp.limit),
      backdrops: position(boards.length, bp.offset, bp.limit)
    },
    backdrops: boards.slice(bp.offset, bp.offset + bp.limit).map((board) => ({
      ...board, nodeIds: board.nodeIds.filter((id) => nodeIds.has(id))
    })),
    total: sorted.length,
    offset,
    nodes: page.map((node) => ({
      nodeId: node.id,
      type: node.type,
      contractVersion: node.contractVersion,
      title: node.title.slice(0, GRAPH_NODE_TITLE_MAX_CHARS),
      x: node.x,
      y: node.y,
      w: node.w,
      h: node.h,
      ports: node.ports.map((port) => ({
        id: port.id,
        dir: port.dir,
        type: port.type,
        required: port.required,
        cardinality: port.cardinality,
        name: (port.name ?? port.id).slice(0, 80),
        ...(port.schema ? { schema: port.schema } : {})
      })),
      contentKind:
        node.content.kind === 'media' ? 'media' : node.content.kind === 'text' ? 'text' : 'empty',
      ...(node.content.kind === 'media' && node.content.mediaId
        ? { mediaId: node.content.mediaId }
        : {})
    })),
    edges: edges.slice(ep.offset, ep.offset + ep.limit).map((edge) => ({
      edgeId: edge.id,
      from: edge.from,
      to: edge.to,
      ...(edge.connectOrder !== undefined ? { connectOrder: edge.connectOrder } : {})
    })),
    groups: groups.slice(gp.offset, gp.offset + gp.limit).map((group) => ({
      groupId: group.id,
      name: group.name.slice(0, 120),
      nodeIds: group.nodeIds
    }))
  }
}

export interface GraphPatchReferenceError {
  index: number
  code: string
}

/** 寻址约定：`shape:` 前缀为已存在/持久化节点 ID；无前缀为同批 node.create 声明的 ref。 */
export function isExistingNodeId(id: string): boolean {
  return id.startsWith('shape:')
}

/** main 预检解析出的素材事实（相对路径与 MIME），桌面载荷按 mediaId 注入。 */
export const mediaResolutionSchema = z
  .object({
    mediaId: z.string(),
    mediaPath: z.string().max(300),
    mediaMime: z.string().max(120),
    name: z.string().max(200).optional()
  })
  .strict()
export type MediaResolution = z.infer<typeof mediaResolutionSchema>
export type MediaResolutionMap = Record<string, MediaResolution>

/**
 * W3 组合固定版本引用解析：外部 op 只携带 {capabilityId, version, contentHash?}，
 * main 从发布仓库解析快照并按 key 注入宿主载荷（create: ref:<ref>/index:<i>；
 * update: node:<nodeId>）。快照存实例 meta，不占 config 64KiB 配额。
 */
export interface CompositeResolution {
  manifest: import('../composite/manifest').CompositeManifest
  contentHash: string
}
export type CompositeResolutionMap = Record<string, CompositeResolution>

/** main 侧结构预检：引用可解析、ref 唯一、目标存在。类型/端口/兼容校验由权威宿主做。 */
export function resolvePatchReferences(
  ops: readonly GraphPatchOp[],
  existing: { nodes: ReadonlyArray<{ id: string }>; edges: ReadonlyArray<{ id: string }> }
): { ok: true } | { ok: false; errors: GraphPatchReferenceError[] } {
  const errors: GraphPatchReferenceError[] = []
  const existingNodeIds = new Set(existing.nodes.map((n) => n.id))
  const existingEdgeIds = new Set(existing.edges.map((e) => e.id))
  const refs = new Set<string>()
  const resolveTarget = (id: string): boolean =>
    isExistingNodeId(id) ? existingNodeIds.has(id) : refs.has(id)
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index]
    if (op.action === 'node.create') {
      if (op.ref) {
        if (refs.has(op.ref)) errors.push({ index, code: 'REF_CONFLICT' })
        else refs.add(op.ref)
      }
      continue
    }
    if (op.action === 'node.duplicate') {
      if (!resolveTarget(op.nodeId)) errors.push({ index, code: 'NODE_NOT_FOUND' })
      if (op.ref) {
        if (refs.has(op.ref)) errors.push({ index, code: 'REF_CONFLICT' })
        else refs.add(op.ref)
      }
      continue
    }
    if (
      op.action === 'node.delete' ||
      op.action === 'node.update' ||
      op.action === 'node.select-result'
    ) {
      if (!resolveTarget(op.nodeId)) errors.push({ index, code: 'NODE_NOT_FOUND' })
      continue
    }
    if (
      op.action === 'backdrop.create' ||
      op.action === 'group.create' ||
      op.action === 'layout.align'
    ) {
      if (op.nodeIds.some((id) => !resolveTarget(id))) errors.push({ index, code: 'NODE_NOT_FOUND' })
      continue
    }
    if (op.action === 'backdrop.update' &&
        [...(op.addNodeIds ?? []), ...(op.removeNodeIds ?? [])].some((id) => !resolveTarget(id))) {
      errors.push({ index, code: 'NODE_NOT_FOUND' })
      continue
    }
    if (op.action === 'edge.delete') {
      if (!existingEdgeIds.has(op.edgeId)) errors.push({ index, code: 'EDGE_NOT_FOUND' })
      continue
    }
    if (op.action === 'edge.create') {
      for (const endpoint of [op.from, op.to]) {
        if (!resolveTarget(endpoint.nodeId)) errors.push({ index, code: 'NODE_NOT_FOUND' })
      }
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true }
}
