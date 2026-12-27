import type { CanvasEdge, CanvasNode, PortDecl } from '@shared/types'
import { COMPOSITE_PORT_TYPES } from './manifest'
import type {
  CompositeInput, CompositeInputTarget, CompositeManifest, CompositeManifestIssue, CompositePort
} from './manifest'

/**
 * 节点流公开输入的显式定义（NF-5.1，2026-11-30 用户裁决，取代 2026-11-11/11-13 的「禁止挑选」）。
 *
 * 核心原则：常量在流内，变量在流外。
 * - 留在内部图里的资产/文本源节点 = 固定常量，不再被自动推导成公开输入；
 * - 公开输入在框选封装与编辑页由「推荐默认 + 用户确认」产生，并固化为 manifest.inputs；
 *   剥离的源节点从内部图移除，其出边目标直接成为公开输入的 targets（一对多即广播）。
 *
 * 本模块只做结构推导：纯函数，不依赖 React / tldraw / 注册表；框选弹窗、编辑页弹层与单测共用。
 * 端口存在性、类型兼容、基数与环仍由 validateCompositeManifest 负责。
 */

/** 内容型源节点：在流内是常量，剥离后由同类型公开输入替代。 */
export const PEELABLE_SOURCE_TYPES = ['image', 'audio', 'video-asset', 'file', 'text'] as const
export type PeelableSourceType = (typeof PEELABLE_SOURCE_TYPES)[number]

export type SourceDisposition = 'expose-as-input' | 'keep-fixed'
export type InputDraftOrigin = 'peeled-source' | 'external-edge' | 'node-port'

export const COMPOSITE_PORT_TYPE_LABELS: Record<CompositePort['type'], string> = {
  text: '文本',
  markdown: 'Markdown',
  json: 'JSON',
  image: '图片',
  video: '视频',
  audio: '音频',
  file: '文件',
  any: '任意'
}

export const PEELABLE_SOURCE_TYPE_LABELS: Record<PeelableSourceType, string> = {
  image: '图片',
  audio: '音频',
  'video-asset': '视频',
  file: '文件',
  text: '文本'
}

// ---------------------------------------------------------------------------
// 与宿主无关的图视图
// ---------------------------------------------------------------------------

export interface InputPlanPort {
  id: string
  name: string
  dir: 'in' | 'out'
  type: string
  required: boolean
  cardinality: 'one' | 'many'
  schema?: { id: string; version: number }
}

export interface InputPlanNode {
  id: string
  nodeType: string
  title: string
  ports: readonly InputPlanPort[]
  /** 文本源正文。 */
  text?: string
  /** 已导入媒体的 MIME 列表（资产源固定素材）。 */
  mediaMimes?: readonly string[]
}

export interface InputPlanEdge {
  from: { nodeId: string; portId: string }
  to: { nodeId: string; portId: string }
  order?: number
  sequence?: number
}

export interface InputPlanGraph {
  nodes: readonly InputPlanNode[]
  /** 图内连线（封装期 = 选区内连线）。 */
  edges: readonly InputPlanEdge[]
  /** 从图外进入的连线（封装期 = 跨选区边界）：来源在图外，目标在图内。 */
  externalEdges: readonly Pick<InputPlanEdge, 'to' | 'order' | 'sequence'>[]
  /** 从图内离开的连线（封装期 = 连向选区外）。 */
  leavingEdges: readonly { from: { nodeId: string; portId: string } }[]
}

function toPlanPort(port: PortDecl): InputPlanPort {
  return {
    id: port.id,
    name: port.name,
    dir: port.dir,
    type: port.type,
    required: port.required,
    cardinality: port.cardinality,
    ...(port.schema ? { schema: { id: port.schema.id, version: port.schema.version } } : {})
  }
}

/** 封装期：把画布选区映射为输入计划图；选区外进入/离开的连线分别记录。 */
export function inputPlanGraphFromCanvas(options: {
  nodes: readonly CanvasNode[]
  edges: readonly CanvasEdge[]
  selectedNodeIds: readonly string[]
}): InputPlanGraph {
  const selected = new Set(options.selectedNodeIds)
  const nodes = options.nodes
    .filter((node) => selected.has(node.id))
    .map((node) => ({
      id: node.id,
      nodeType: node.type,
      title: node.title,
      ports: node.ports.map(toPlanPort),
      ...(node.content.kind === 'text' ? { text: node.content.text } : {}),
      ...(node.content.kind === 'media' && node.content.mediaId && node.params.mediaPath
        ? { mediaMimes: [String(node.params.mediaMime ?? '')] }
        : {})
    }))
  const withOrder = options.edges.map((edge, sequence) => ({
    from: edge.from, to: edge.to, ...(edge.connectOrder !== undefined ? { order: edge.connectOrder } : {}), sequence
  }))
  const edges = withOrder.filter((edge) => selected.has(edge.from.nodeId) && selected.has(edge.to.nodeId))
  const externalEdges = withOrder
    .filter((edge) => !selected.has(edge.from.nodeId) && selected.has(edge.to.nodeId))
    .map(({ to, order, sequence }) => ({ to, ...(order !== undefined ? { order } : {}), sequence }))
  const leavingEdges = options.edges
    .filter((edge) => selected.has(edge.from.nodeId) && !selected.has(edge.to.nodeId))
    .map((edge) => ({ from: edge.from }))
  return { nodes, edges, externalEdges, leavingEdges }
}

/** 编辑期：把画布形状 ID 换成节点流内部稳定 ID，让公开输入 targets 与保存后的内部图一致。 */
export function remapInputPlanGraph(
  graph: InputPlanGraph,
  mapId: (id: string) => string
): InputPlanGraph {
  const target = (ref: { nodeId: string; portId: string }): { nodeId: string; portId: string } => ({
    ...ref,
    nodeId: mapId(ref.nodeId)
  })
  return {
    nodes: graph.nodes.map((node) => ({ ...node, id: mapId(node.id) })),
    edges: graph.edges.map((edge) => ({ ...edge, from: target(edge.from), to: target(edge.to) })),
    externalEdges: graph.externalEdges.map((edge) => ({ ...edge, to: target(edge.to) })),
    leavingEdges: graph.leavingEdges.map((edge) => ({ from: target(edge.from) }))
  }
}

/** 把计划草稿项收敛为可进 manifest 的公开输入（去掉 draftKey 等过程字段，schema 为 strict）。 */
export function toCompositeInput(draft: CompositeInputDraftItem): CompositeInput {
  const input: CompositeInput = {
    id: draft.id,
    label: draft.label,
    type: draft.type,
    required: draft.required,
    cardinality: draft.cardinality,
    targets: draft.targets.map((target) => ({ ...target }))
  }
  if (draft.description !== undefined) input.description = draft.description
  if (draft.schemaRef) input.schemaRef = { ...draft.schemaRef }
  if (draft.defaultValue !== undefined) input.defaultValue = draft.defaultValue
  return input
}

/** 编辑期：把 manifest 内部图映射为输入计划图（没有跨界连线）。 */
export function inputPlanGraphFromManifest(graph: CompositeManifest['graph']): InputPlanGraph {
  const nodes = graph.nodes.map((node) => ({
    id: node.id,
    nodeType: node.nodeType,
    title: node.title,
    ports: (node.ports ?? []).map((port) => ({
      id: port.id,
      name: port.name,
      dir: port.dir,
      type: port.type,
      required: port.required,
      cardinality: port.cardinality,
      ...(port.schemaRef ? { schema: port.schemaRef } : {})
    })),
    ...(node.text !== undefined ? { text: node.text } : {}),
    ...(node.mediaRefs?.length ? { mediaMimes: node.mediaRefs.map((ref) => ref.mime) } : {})
  }))
  return {
    nodes,
    edges: graph.edges.map((edge) => ({ from: edge.from, to: edge.to, order: edge.order })),
    externalEdges: [],
    leavingEdges: []
  }
}

// ---------------------------------------------------------------------------
// 公开端口 ID
// ---------------------------------------------------------------------------

/** 与 manifest.publicPortIdSchema 同口径：小写字母开头，只允许小写字母/数字/短横线。 */
export function toPublicPortId(value: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return (normalized || 'port').slice(0, 64)
}

export function uniquePublicPortId(base: string, used: Set<string>): string {
  let candidate = toPublicPortId(base)
  let index = 2
  while (used.has(candidate)) {
    candidate = `${toPublicPortId(base).slice(0, 60)}-${index}`
    index += 1
  }
  used.add(candidate)
  return candidate
}

// ---------------------------------------------------------------------------
// 候选分析
// ---------------------------------------------------------------------------

export interface PeelableSourceTarget {
  nodeId: string
  nodeTitle: string
  portId: string
  portName: string
  portType: CompositePort['type']
  cardinality: 'one' | 'many'
  schemaRef?: { id: string; version: number }
}

export interface PeelableSourceCandidate {
  nodeId: string
  nodeType: PeelableSourceType
  title: string
  /** 是否已有实际内容（已导入媒体 / 非空正文）。 */
  hasContent: boolean
  /** 推荐处置：资产源与空文本默认作为外部输入；非空文本默认固定内置。 */
  defaultDisposition: SourceDisposition
  /** 剥离后接管的下游目标；blockedReason 非空时为空。 */
  targets: PeelableSourceTarget[]
  inferredType: CompositePort['type']
  defaultLabel: string
  /** 非空表示当前不能剥离，只能固定内置（UI 禁用切换并显示原因）。 */
  blockedReason?: string
}

export interface PortExposureCandidate {
  /** `nodeId:portId` */
  key: string
  nodeId: string
  nodeTitle: string
  portId: string
  portName: string
  type: CompositePort['type']
  required: boolean
  cardinality: 'one' | 'many'
  schemaRef?: { id: string; version: number }
  /** 来自跨选区边界的连线。 */
  fromExternalEdge: boolean
  /** 必填且无固定来源，或来自跨界连线：必须公开，不可取消。 */
  mustExpose: boolean
  defaultExposed: boolean
  /** 单值口已有内部入边：不能同时绑定公开输入（NF-6.3）。 */
  blockedByInternalEdge: boolean
  defaultLabel: string
}

export interface CompositeInputCandidates {
  peelableSources: PeelableSourceCandidate[]
  portCandidates: PortExposureCandidate[]
}

function portTypeAllowed(type: string): type is CompositePort['type'] {
  return (COMPOSITE_PORT_TYPES as readonly string[]).includes(type)
}

/** 与 validate.ts hasContractFixedInput 严格同口径：仅文本节点的正文可替代 in-text；固定媒体按 MIME 替代同类型媒体口。 */
function fixedInputSatisfied(node: InputPlanNode, port: InputPlanPort): boolean {
  if (node.nodeType === 'text' && node.text?.trim() && port.id === 'in-text') return true
  const sourceType = node.nodeType === 'video-asset' ? 'video' : node.nodeType
  if (!['image','video-asset','audio','file'].includes(node.nodeType) ||
      port.id !== 'in-'+sourceType || port.type !== sourceType) return false
  return (node.mediaMimes ?? []).slice(0,1).some((mime) => {
    if (port.type === 'file') return true
    if (port.type === 'image' || port.type === 'video' || port.type === 'audio') {
      return mime.toLowerCase().startsWith(`${port.type}/`)
    }
    return false
  })
}

function isPeelableType(nodeType: string): nodeType is PeelableSourceType {
  return (PEELABLE_SOURCE_TYPES as readonly string[]).includes(nodeType)
}

function portKey(nodeId: string, portId: string): string {
  return `${nodeId}:${portId}`
}

/**
 * 分析一张图可以显式定义哪些公开输入（只做候选，不产生最终输入）：
 * 1. 可剥离源节点：内容型、无图内入边、无图外入边、至少一条图内出边，且剥离后图仍非空；
 *    出边类型必须一致（file 同时连出 out-file 与 out-text 时禁止剥离）。
 * 2. 可公开端口：加工节点与保留源节点的输入端口；跨界连线和必填无来源的端口必须公开，
 *    单值口已有内部入边时禁止再绑定公开输入。剥离源的目标端口由源节点开关决定，不重复列出。
 */
export function analyzeCompositeInputCandidates(graph: InputPlanGraph): CompositeInputCandidates {
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]))
  const portOf = (nodeId: string, portId: string): InputPlanPort | undefined =>
    nodeById.get(nodeId)?.ports.find((port) => port.id === portId)
  const internalIncoming = new Set(
    graph.edges.map((edge) => portKey(edge.to.nodeId, edge.to.portId))
  )
  const hasInternalIncoming = new Set(graph.edges.map((edge) => edge.to.nodeId))
  const hasExternalIncoming = new Set(graph.externalEdges.map((edge) => edge.to.nodeId))
  const hasLeaving = new Set(graph.leavingEdges.map((edge) => edge.from.nodeId))
  const outEdgesOf = (nodeId: string): InputPlanEdge[] =>
    graph.edges.filter((edge) => edge.from.nodeId === nodeId)
  const externalKeys = new Set(
    graph.externalEdges.map((edge) => portKey(edge.to.nodeId, edge.to.portId))
  )

  const preliminary = graph.nodes.filter(
    (node) =>
      isPeelableType(node.nodeType) &&
      !hasInternalIncoming.has(node.id) &&
      !hasExternalIncoming.has(node.id) &&
      outEdgesOf(node.id).length > 0
  )
  const wouldEmptyGraph = preliminary.length > 0 && graph.nodes.length - preliminary.length <= 0

  const peelableSources: PeelableSourceCandidate[] = []
  for (const node of preliminary) {
    const nodeType = node.nodeType as PeelableSourceType
    let blocked: string | undefined = wouldEmptyGraph
      ? '剥离后内部图为空，源节点只能固定内置'
      : undefined
    if (!blocked && hasLeaving.has(node.id)) {
      blocked = '它还连着选区外的节点，剥离会让那条连线失去来源'
    }
    const targets: PeelableSourceTarget[] = []
    const types = new Set<string>()
    for (const edge of outEdgesOf(node.id)) {
      const targetNode = nodeById.get(edge.to.nodeId)
      const port = portOf(edge.to.nodeId, edge.to.portId)
      if (!targetNode || !port) {
        blocked ??= '有一条连线指向不存在的端口，请先删除它'
        continue
      }
      if (!portTypeAllowed(port.type)) {
        blocked ??= `暂不支持 ${port.type} 类型的公开输入`
        continue
      }
      targets.push({
        nodeId: edge.to.nodeId,
        nodeTitle: targetNode.title,
        portId: port.id,
        portName: port.name,
        portType: port.type,
        cardinality: port.cardinality,
        ...(port.schema ? { schemaRef: port.schema } : {})
      })
      types.add(port.type)
    }
    if (!blocked && types.size > 1) blocked = '出边类型不一致，剥离后无法确定公开输入类型'
    if (!blocked && targets.length === 0) blocked = '没有可接管的内部目标'
    const inferredType = (types.size > 0 ? [...types][0] : 'text') as CompositePort['type']
    const hasContent =
      nodeType === 'text' ? Boolean(node.text?.trim()) : Boolean(node.mediaMimes?.some((mime) => mime.trim()))
    if (blocked) {
      peelableSources.push({
        nodeId: node.id,
        nodeType,
        title: node.title,
        hasContent,
        defaultDisposition: 'keep-fixed',
        targets: [],
        inferredType,
        defaultLabel: node.title.trim() || PEELABLE_SOURCE_TYPE_LABELS[nodeType],
        blockedReason: blocked
      })
      continue
    }
    peelableSources.push({
      nodeId: node.id,
      nodeType,
      title: node.title,
      hasContent,
      defaultDisposition:
        nodeType === 'text' ? (hasContent ? 'keep-fixed' : 'expose-as-input') : 'expose-as-input',
      targets,
      inferredType,
      defaultLabel: node.title.trim() || `${PEELABLE_SOURCE_TYPE_LABELS[nodeType]}输入`
    })
  }

  const peelTargetKeys = new Set(
    peelableSources.flatMap((candidate) =>
      candidate.targets.map((target) => portKey(target.nodeId, target.portId))
    )
  )
  const portCandidates: PortExposureCandidate[] = []
  for (const node of graph.nodes) {
    for (const port of node.ports) {
      if (port.dir !== 'in' || !portTypeAllowed(port.type)) continue
      const key = portKey(node.id, port.id)
      if (peelTargetKeys.has(key)) continue
      const fromExternalEdge = externalKeys.has(key)
      const blockedByInternalEdge = internalIncoming.has(key) && port.cardinality === 'one'
      const mustExpose =
        !blockedByInternalEdge &&
        (fromExternalEdge || (port.required && !fixedInputSatisfied(node, port)))
      portCandidates.push({
        key,
        nodeId: node.id,
        nodeTitle: node.title,
        portId: port.id,
        portName: port.name,
        type: port.type,
        required: port.required,
        cardinality: port.cardinality,
        ...(port.schema ? { schemaRef: port.schema } : {}),
        fromExternalEdge,
        mustExpose,
        defaultExposed: mustExpose,
        blockedByInternalEdge,
        defaultLabel: `${node.title.trim() || node.nodeType} · ${port.name}`
      })
    }
  }

  return { peelableSources, portCandidates }
}

/** 编辑页「添加输入」：列出尚未被任何公开输入占用、且未被内部单值连线占用的兼容端口。 */
export function exposablePortsForGraph(
  graph: InputPlanGraph,
  existingInputs: readonly CompositeInput[]
): PortExposureCandidate[] {
  const used = new Set(
    existingInputs.flatMap((input) =>
      input.targets.map((target) => portKey(target.nodeId, target.portId))
    )
  )
  return analyzeCompositeInputCandidates(graph).portCandidates.filter(
    (candidate) => !used.has(candidate.key) && !candidate.blockedByInternalEdge
  )
}

// ---------------------------------------------------------------------------
// 按用户决策生成公开输入定义
// ---------------------------------------------------------------------------

export interface CompositeInputOverride {
  label?: string
  required?: boolean
  cardinality?: 'one' | 'many'
  defaultValue?: unknown
}

export interface CompositeInputDecisions {
  /** 源节点处置；未给出的按候选推荐。 */
  dispositions?: Readonly<Record<string, SourceDisposition>>
  /** 额外勾选公开的可选端口 key（`nodeId:portId`）。必填口与跨界连线无需勾选。 */
  exposedPortKeys?: readonly string[]
  /** 对生成输入的覆盖，按 draftKey。 */
  overrides?: Readonly<Record<string, CompositeInputOverride>>
}

export interface CompositeInputDraftItem extends CompositeInput {
  /** UI 稳定键：`peel:` / `ext:` / `port:` + 目标或端口 key。 */
  draftKey: string
  origin: InputDraftOrigin
  /** 剥离源节点（合并时为首个）。 */
  sourceNodeId?: string
  /** 合并进同一输入的剥离源数量。 */
  sourceCount?: number
}

export interface CompositeInputDefinitionPlan {
  /** 从内部图剥离的源节点 ID。 */
  peeledNodeIds: string[]
  /** 固定内置的源节点 ID。 */
  keepFixedNodeIds: string[]
  /** 冲突中的文本源保留原连线；公开值接入空文本中继，不再使用原正文。 */
  routedNodeIds: string[]
  inputs: CompositeInputDraftItem[]
  warnings: string[]
  /** 现有 manifest 无法无损表达，不能生成可发布快照。 */
  issues: CompositeManifestIssue[]
}

function peeledSourceItem(
  items: readonly PeelableSourceCandidate[],
  targets: CompositeInputTarget[]
): CompositeInputDraftItem {
  const first = items[0]
  const targetPort = items[0].targets.find(
    (target) => target.nodeId === targets[0]?.nodeId && target.portId === targets[0]?.portId
  )
  const merged = items.length > 1
  return {
    draftKey: `peel:${targets
      .map((target) => portKey(target.nodeId, target.portId))
      .sort()
      .join('|')}`,
    origin: 'peeled-source',
    id: merged ? `${first.nodeId}-sources` : first.nodeId,
    sourceNodeId: first.nodeId,
    sourceCount: items.length,
    label: merged ? `${COMPOSITE_PORT_TYPE_LABELS[first.inferredType]}输入` : first.defaultLabel,
    type: first.inferredType,
    // 单个源默认单值；多个源合并进同一个多值口时为多值。目标为多值口时允许在弹窗里切换。
    cardinality: merged ? 'many' : 'one',
    required: true,
    ...(targetPort?.schemaRef ? { schemaRef: targetPort.schemaRef } : {}),
    targets
  }
}

/**
 * 根据候选与用户决策生成公开输入定义（顺序：跨界连线 → 剥离源 → 显式公开端口）。
 *
 * 每个目标只接受一个连续的公开输入批次。相同目标集、相同顺序的来源可合并；
 * 不同广播范围用内部文本中继保留旧边，无法无损保留的非文本来源退回固定或阻止保存。
 */
export function defineCompositeInputs(
  graph: InputPlanGraph,
  decisions: CompositeInputDecisions = {},
  existingTargets: ReadonlySet<string> = new Set()
): CompositeInputDefinitionPlan {
  const candidates = analyzeCompositeInputCandidates(graph)
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]))
  const portOf = (nodeId: string, portId: string): InputPlanPort | undefined =>
    nodeById.get(nodeId)?.ports.find((port) => port.id === portId)
  const warnings: string[] = []
  const issues: CompositeManifestIssue[] = []
  const inputs: CompositeInputDraftItem[] = []
  const ownerOfTarget = new Map<string, CompositeInputDraftItem>()
  const claim = (
    item: Omit<CompositeInputDraftItem, 'targets'>,
    targets: CompositeInputTarget[]
  ): void => {
    const claimed: CompositeInputDraftItem = { ...item, targets }
    inputs.push(claimed)
    for (const target of targets) ownerOfTarget.set(portKey(target.nodeId, target.portId), claimed)
  }

  const peelSet = new Set<string>()
  const keepFixed = new Set<string>()
  const routed = new Set<string>()
  for (const candidate of candidates.peelableSources) {
    const disposition = decisions.dispositions?.[candidate.nodeId] ?? candidate.defaultDisposition
    if (disposition === 'expose-as-input' && !candidate.blockedReason) peelSet.add(candidate.nodeId)
    else keepFixed.add(candidate.nodeId)
  }

  type Incoming = { source?: string; order?: number; sequence: number }
  const incoming = new Map<string, Incoming[]>()
  const append = (edge: Pick<InputPlanEdge, 'to' | 'order' | 'sequence'>, index: number, source?: string): void => {
    const key = portKey(edge.to.nodeId, edge.to.portId)
    const rows = incoming.get(key) ?? []
    rows.push({ source, order: edge.order, sequence: edge.sequence ?? index })
    incoming.set(key, rows)
  }
  graph.edges.forEach((edge, index) => append(edge, index, edge.from.nodeId))
  graph.externalEdges.forEach((edge, index) => append(edge, graph.edges.length + index))
  for (const rows of incoming.values())
    rows.sort((a, b) => ((a.order ?? Infinity) - (b.order ?? Infinity)) || a.sequence - b.sequence)

  const targetsOf = (source: PeelableSourceCandidate): string[] =>
    source.targets.map((target) => portKey(target.nodeId, target.portId))
  const sortedKey = (source: PeelableSourceCandidate): string =>
    JSON.stringify(targetsOf(source).sort())
  const requested = candidates.peelableSources.filter((source) => peelSet.has(source.nodeId))
  const requestedByTarget = new Map<string, Set<string>>()
  const groupOf = new Map<string, string>()
  const peersOf = new Map<string, Set<string>>()
  for (const source of requested) {
    const group = sortedKey(source)
    groupOf.set(source.nodeId, group)
    const peers = peersOf.get(group) ?? new Set()
    peers.add(source.nodeId)
    peersOf.set(group, peers)
    for (const key of targetsOf(source)) {
      const groups = requestedByTarget.get(key) ?? new Set()
      groups.add(group)
      requestedByTarget.set(key, groups)
    }
  }
  const inputFed = (nodeId: string): boolean => {
    const own = nodeById.get(nodeId)?.ports ?? []
    return own.some((port) => port.dir === 'in' && existingTargets.has(portKey(nodeId, port.id)))
  }
  const fallback = (source: PeelableSourceCandidate, explanation: string): void => {
    peelSet.delete(source.nodeId)
    keepFixed.add(source.nodeId)
    if (source.hasContent || inputFed(source.nodeId)) {
      warnings.push('「' + source.title + '」' + explanation + '，已改为固定内置或保留既有公开输入，原连线不变')
    } else {
      issues.push({
        path: 'graph.nodes.' + source.nodeId,
        message: '「' + source.title + '」' + explanation + '。请添加固定素材，或先调整连线再保存'
      })
    }
  }
  for (const source of requested) {
    if (inputFed(source.nodeId)) {
      fallback(source, '已由一个公开输入提供内容，不能再移除该节点')
      continue
    }
    const keys = targetsOf(source)
    if (source.targets.some((target) => target.cardinality === 'one' &&
      ((incoming.get(portKey(target.nodeId, target.portId))?.length ?? 0) > 1 ||
       existingTargets.has(portKey(target.nodeId, target.portId))))) {
      fallback(source, '的单值目标已经被另一来源占用')
      continue
    }
    const peers = peersOf.get(groupOf.get(source.nodeId)!)!
    const peerOrder = keys.map((key) => {
      const rows = incoming.get(key) ?? []
      const matches = rows.flatMap((row, index) => row.source && peers.has(row.source) ? [index] : [])
      return matches.length !== peers.size || matches.at(-1)! - matches[0]! + 1 !== matches.length
        ? null : JSON.stringify(matches.map((index) => rows[index]?.source))
    })
    const conflict = keys.some((key) =>
      existingTargets.has(key) || incoming.get(key)?.some((row) => !row.source) ||
      (requestedByTarget.get(key)?.size ?? 0) > 1
    ) || peerOrder.some((value) => value === null || value !== peerOrder[0])
    if (!conflict) continue
    if (source.nodeType === 'text' && portOf(source.nodeId, 'in-text')?.type === 'text') {
      peelSet.delete(source.nodeId)
      routed.add(source.nodeId)
      warnings.push('「' + source.title + '」与其他来源共用输入，已保留为文本输入中继，原连线及顺序不变')
    } else {
      fallback(source, '与其他来源的连线无法无损合并为一个公开输入')
    }
  }

  // One public target cannot represent a batch split by fixed internal sources. Never
  // merge different source/target sets (it would broadcast an unrelated value).
  const mapTarget = (
    target: Pick<CompositeInputTarget, 'nodeId' | 'portId'>,
    belongs: (source: string | undefined) => boolean
  ): CompositeInputTarget => {
    const key = portKey(target.nodeId, target.portId)
    const active = (incoming.get(key) ?? []).filter((row) =>
      belongs(row.source) || (row.source !== undefined && !peelSet.has(row.source))
    )
    const first = active.findIndex((row) => belongs(row.source))
    if (first < 0) return target
    let last = active.length - 1
    while (last >= first && !belongs(active[last]?.source)) last--
    if (active.slice(first, last + 1).some((row) => !belongs(row.source))) {
      issues.push({
        path: 'inputs.' + key,
        message: '公开输入与固定连线交错，无法保留这个端口的来源顺序。请将外部来源放在一起再保存'
      })
    }
    return active.some((row) => !belongs(row.source)) ? { ...target, afterInternal: first } : target
  }

  // 1. Original outside connections belong only to their own target.
  for (const external of graph.externalEdges) {
    const node = nodeById.get(external.to.nodeId)
    const port = portOf(external.to.nodeId, external.to.portId)
    if (!node || !port || !portTypeAllowed(port.type)) continue
    const key = portKey(external.to.nodeId, external.to.portId)
    if (ownerOfTarget.has(key) || existingTargets.has(key)) continue
    claim(
      {
        draftKey: 'ext:' + key,
        origin: 'external-edge',
        id: external.to.nodeId + '-' + port.id,
        label: port.name || COMPOSITE_PORT_TYPE_LABELS[port.type] + '输入',
        type: port.type,
        required: port.required,
        cardinality: port.cardinality,
        ...(port.schema ? { schemaRef: port.schema } : {})
      },
      [mapTarget(external.to, (source) => source === undefined)]
    )
  }

  // 2. Retain input relays for text; only equivalent source sets may be grouped together.
  const groups = new Map<string, PeelableSourceCandidate[]>()
  for (const source of requested) {
    if (routed.has(source.nodeId)) {
      const targets = [{ nodeId: source.nodeId, portId: 'in-text' }]
      claim({ ...peeledSourceItem([source], targets), type: 'text' }, targets)
    } else if (peelSet.has(source.nodeId)) {
      const key = groupOf.get(source.nodeId)!
      const items = groups.get(key) ?? []
      items.push(source)
      groups.set(key, items)
    }
  }
  for (const items of groups.values()) {
    const sources = new Set(items.map((source) => source.nodeId))
    const targets = items[0]!.targets.map(({ nodeId, portId }) =>
      mapTarget({ nodeId, portId }, (source) => source !== undefined && sources.has(source))
    )
    claim(peeledSourceItem(items, targets), targets)
  }

  // 3. 显式公开端口：必填无来源的端口必须公开（锁定），可选端口按勾选。
  const exposed = new Set(decisions.exposedPortKeys ?? [])
  for (const candidate of candidates.portCandidates) {
    if (ownerOfTarget.has(candidate.key) || existingTargets.has(candidate.key) || candidate.blockedByInternalEdge) continue
    if (!(candidate.mustExpose || exposed.has(candidate.key))) continue
    claim(
      {
        draftKey: `port:${candidate.key}`,
        origin: 'node-port',
        id: `${candidate.nodeId}-${candidate.portId}`,
        label: candidate.portName || `${candidate.nodeTitle}输入`,
        type: candidate.type,
        required: candidate.required,
        cardinality: candidate.cardinality,
        ...(candidate.schemaRef ? { schemaRef: candidate.schemaRef } : {})
      },
      [{ nodeId: candidate.nodeId, portId: candidate.portId }]
    )
  }

  // 4. 用户覆盖：名称、必填、基数、默认值（媒体类型不支持默认值）。
  for (const item of inputs) {
    const override = decisions.overrides?.[item.draftKey]
    if (!override) continue
    if (typeof override.label === 'string' && override.label.trim())
      item.label = override.label.trim().slice(0, 80)
    if (typeof override.required === 'boolean') item.required = override.required
    if (override.cardinality === 'one' || override.cardinality === 'many') {
      const allMany = item.targets.every(
        (target) => portOf(target.nodeId, target.portId)?.cardinality === 'many'
      )
      if (override.cardinality === 'one' || allMany) item.cardinality = override.cardinality
    }
    if (
      override.defaultValue !== undefined &&
      (item.type === 'text' || item.type === 'markdown' || item.type === 'json')
    ) {
      item.defaultValue = override.defaultValue
    }
  }

  // 5. 固定内置的空素材：运行时会被跳过，提前告知。
  for (const candidate of candidates.peelableSources) {
    if (keepFixed.has(candidate.nodeId) && !candidate.hasContent) {
      warnings.push(`「${candidate.title}」还没有内容，固定内置后运行时会被跳过`)
    }
  }

  return { peeledNodeIds: [...peelSet], keepFixedNodeIds: [...keepFixed], routedNodeIds: [...routed], inputs, warnings, issues }
}

/** 编辑页「转为外部输入」：把画布内一张可剥离源卡转成公开输入（调用方负责删除该卡）。 */
export function inputDraftForPeeledSource(
  candidate: PeelableSourceCandidate,
  existingInputs: readonly CompositeInput[]
): CompositeInputDraftItem | null {
  if (candidate.blockedReason) return null
  const used = new Set(
    existingInputs.flatMap((input) =>
      input.targets.map((target) => portKey(target.nodeId, target.portId))
    )
  )
  if (candidate.targets.some((target) => used.has(portKey(target.nodeId, target.portId)))) return null
  const targets = candidate.targets.map((target) => ({ nodeId: target.nodeId, portId: target.portId }))
  if (targets.length === 0) return null
  return peeledSourceItem([candidate], targets)
}

/** 运行形态摘要：没有「必填且无默认值」的输入时可直接运行。 */
export function countRequiredInputs(
  inputs: readonly Pick<CompositeInput, 'required' | 'defaultValue'>[]
): number {
  return inputs.filter((input) => input.required && input.defaultValue === undefined).length
}
