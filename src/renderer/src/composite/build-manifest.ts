import { primaryCompositeOutputPort } from '@shared/composite/boundary'
import type { CanvasEdge, CanvasNode, PortDecl } from '@shared/types'
import { COMPOSITE_PORT_TYPES, hasCompositeManualGate } from '@shared/composite/manifest'
import type {
  CompositeDependency,
  CompositeExecutionPolicy,
  CompositeGraphEdge,
  CompositeGraphNode,
  CompositeInput,
  CompositeManifest,
  CompositeManifestIssue,
  CompositeOutput,
  CompositePort
} from '@shared/composite/manifest'
import { parseCompositeManifest } from '@shared/composite/manifest'
import {
  defineCompositeInputs,
  inputPlanGraphFromCanvas,
  uniquePublicPortId,
  type CompositeInputDefinitionPlan,
  type CompositeInputDraftItem
} from '@shared/composite/input-plan'
import { readCompositeInstanceManifest } from '@shared/composite/outputs'

export interface CompositeBuildOptions {
  capabilityId: string
  name: string
  version: string
  description?: string
  tags?: string[]
  nodes: readonly CanvasNode[]
  edges: readonly CanvasEdge[]
  /** 选区内的画布节点 ID（CanvasNode.id）。 */
  selectedNodeIds: readonly string[]
  /** NF-8.4 / NF-8.5：调用方（编辑页策略面板）可覆盖分支失败策略与内部并发。 */
  executionPolicy?: Pick<CompositeExecutionPolicy, 'onBranchFailure' | 'maxConcurrency'>
  /**
   * NF-5.1（2026-11-30）：用户在封装弹窗确认过的公开输入定义。缺省时按推荐默认构建
   * （资产源剥离为外部输入、非空文本固定内置、跨界连线与必填无来源端口公开）。
   */
  inputPlan?: CompositeInputDefinitionPlan
}

export type CompositeBuildResult =
  | { ok: true; manifest: CompositeManifest; warnings: string[] }
  | { ok: false; issues: CompositeManifestIssue[]; warnings: string[] }

function portSnapshot(ports: readonly PortDecl[]): NonNullable<CompositeGraphNode['ports']> {
  return ports
    .filter((port) => (COMPOSITE_PORT_TYPES as readonly string[]).includes(port.type))
    .map((port) => ({
      id: port.id,
      name: port.name,
      dir: port.dir,
      type: port.type as CompositePort['type'],
      required: port.required,
      cardinality: port.cardinality,
      ...(port.schema ? { schemaRef: { id: port.schema.id, version: port.schema.version } } : {})
    }))
}

function findPort(node: CanvasNode, portId: string): PortDecl | undefined {
  return node.ports.find((port) => port.id === portId)
}

/**
 * 固定内置的媒体节点必须带完整 mediaRefs（NF-5.1：常量在流内）。引用不完整或尚未导入
 * 素材时不能伪造引用，只给告警：运行时该节点会被跳过，下游拿不到固定素材。
 */
function fixedMediaRefs(node: CanvasNode, warnings: string[]): CompositeGraphNode['mediaRefs'] {
  if (node.content.kind !== 'media') return undefined
  const mediaId = node.content.mediaId
  const mediaPath = typeof node.params.mediaPath === 'string' ? node.params.mediaPath : ''
  const mime = typeof node.params.mediaMime === 'string' ? node.params.mediaMime : ''
  if (mediaId && mediaPath && mime) return [{ mediaId, mediaPath, mime }]
  warnings.push(
    mediaId
      ? `节点「${node.title}」的素材引用不完整，固定内置后运行时没有固定素材`
      : `节点「${node.title}」还没有导入素材，固定内置后运行时会被跳过`
  )
  return undefined
}

/** 公开输入 ID 以剥离后的内部节点 ID 为基：剥离源 → 源节点 ID；其余 → 目标节点+端口。 */
function publicInputIdBase(
  draft: CompositeInputDraftItem,
  internalIds: ReadonlyMap<string, string>
): string {
  const firstTarget = draft.targets[0]
  const targetInternal = firstTarget ? (internalIds.get(firstTarget.nodeId) ?? 'in') : 'in'
  if (draft.origin === 'peeled-source' && draft.sourceNodeId) {
    const sourceInternal = internalIds.get(draft.sourceNodeId) ?? targetInternal
    return draft.sourceCount && draft.sourceCount > 1 ? `${sourceInternal}-sources` : sourceInternal
  }
  return `${targetInternal}-${firstTarget?.portId ?? 'in'}`
}

/** 从内部组合节点的固定版本快照读取嵌套版本；不解析当前最新版本。
 * W3 引用形态实例的快照缓存在 meta.compositeManifest。 */
function parseNestedCompositeManifest(node: CanvasNode): CompositeManifest | null {
  return readCompositeInstanceManifest({
    props: { config: typeof node.params.config === 'string' ? node.params.config : undefined },
    meta: node.meta
  })
}

/**
 * 从已选节点 + 真实连线 + 公开输入计划生成组合契约候选（P1 草稿的默认边界）。
 *
 * NF-5.1（2026-11-30 用户裁决）：常量在流内，变量在流外。
 * - 选区内的源节点默认是固定常量并完整保存 mediaRefs / text；用户在封装弹窗把某个源节点
 *   设为「作为外部输入」时，它从内部图剥离，出边目标直接成为公开输入的 targets。
 * - 从选区外进入的连线、必填且无来源的端口必须公开；可选端口由用户勾选。
 * - 不再按节点类型自动推导文本/资产输入，也不再把任何源节点强制公开为必填输入。
 * - 公开输出仍按「汇节点单个主输出」自动推导（NF-5.1 输出规则不变）。
 *
 * 只做可判定的候选提取；端口存在性、类型兼容、递归与预算由 publish 校验负责。
 */
export function buildCompositeManifestFromGraph(
  options: CompositeBuildOptions
): CompositeBuildResult {
  const issues: CompositeManifestIssue[] = []
  const selected = new Set(options.selectedNodeIds)
  const selectedNodes = options.nodes.filter((node) => selected.has(node.id))
  if (selectedNodes.length === 0) {
    return {
      ok: false,
      issues: [{ path: 'graph.nodes', message: '至少选择一个节点' }],
      warnings: []
    }
  }
  for (const node of selectedNodes) {
    for (const port of node.ports) {
      if (port.type === 'iteration' || port.type === 'camera') {
        issues.push({
          path: `graph.nodes.${node.id}.ports.${port.id}`,
          message: `节点「${node.title}」的 ${port.type} 端口暂不支持封装为节点流`
        })
      }
    }
  }
  if (issues.length > 0) return { ok: false, issues, warnings: [] }

  const planGraph = inputPlanGraphFromCanvas({
    nodes: options.nodes,
    edges: options.edges,
    selectedNodeIds: options.selectedNodeIds
  })
  const plan = options.inputPlan ?? defineCompositeInputs(planGraph)
  if (plan.issues.length) return { ok: false, issues: plan.issues, warnings: plan.warnings }
  const routed = new Set(plan.routedNodeIds)
  const peeled = new Set(plan.peeledNodeIds)
  const nodeById = new Map(options.nodes.map((node) => [node.id, node]))
  // 内部 ID 按选区原顺序分配，剥离不改变其余节点的 ID。
  const internalIds = new Map<string, string>()
  selectedNodes.forEach((node, index) => internalIds.set(node.id, `n${index + 1}`))
  const nodes = selectedNodes.filter((node) => !peeled.has(node.id))
  const warnings = [...plan.warnings]
  const minX = Math.min(...nodes.map((node) => node.x))
  const minY = Math.min(...nodes.map((node) => node.y))

  const graphNodes: CompositeGraphNode[] = nodes.map((node) => {
    const internalId = internalIds.get(node.id)!
    const mediaRefs = fixedMediaRefs(node, warnings)
    return {
      id: internalId,
      nodeType: node.type,
      contractVersion: node.contractVersion,
      title: node.title,
      dx: Math.round(node.x - minX),
      dy: Math.round(node.y - minY),
      w: node.w,
      h: node.h,
      ...(node.content.kind === 'text' && !routed.has(node.id) ? { text: node.content.text } : {}),
      ...(typeof node.params.config === 'string' ? { config: node.params.config } : {}),
      ...(mediaRefs ? { mediaRefs } : {}),
      ports: portSnapshot(node.ports)
    }
  })

  const internalEdges: CompositeGraphEdge[] = []
  const inputs: CompositeInput[] = []
  const outputs = new Map<string, CompositeOutput>()
  const usedInputIds = new Set<string>()
  const usedOutputIds = new Set<string>()

  for (const edge of options.edges) {
    const fromSelected = selected.has(edge.from.nodeId)
    const toSelected = selected.has(edge.to.nodeId)
    const fromPeeled = peeled.has(edge.from.nodeId)
    if (fromSelected && toSelected) {
      // 剥离源的出边已转成公开输入 targets，不再进入内部图。
      if (fromPeeled) continue
      const fromInternal = internalIds.get(edge.from.nodeId)!
      const toInternal = internalIds.get(edge.to.nodeId)!
      const fromNode = nodeById.get(edge.from.nodeId)!
      const toNode = nodeById.get(edge.to.nodeId)!
      if (!findPort(fromNode, edge.from.portId) || !findPort(toNode, edge.to.portId)) {
        issues.push({
          path: `graph.edges.${edge.id}`,
          message: '有一根连线连到了不存在的连接点，请把这根连线删掉后再试'
        })
        continue
      }
      internalEdges.push({
        from: { nodeId: fromInternal, portId: edge.from.portId },
        to: { nodeId: toInternal, portId: edge.to.portId },
        ...(edge.connectOrder !== undefined ? { order: edge.connectOrder } : {})
      })
      continue
    }
    if (!fromSelected && toSelected) {
      // 跨界连线：端口缺失/类型不支持仍要阻断；输入本体由公开输入计划提供。
      const target = nodeById.get(edge.to.nodeId)
      const port = target ? findPort(target, edge.to.portId) : undefined
      if (!target || !port) {
        issues.push({
          path: `inputs.${edge.id}`,
          message: '有一根来自画布的输入连线，它的连接点已不存在，请删掉这根连线'
        })
        continue
      }
      if (!(COMPOSITE_PORT_TYPES as readonly string[]).includes(port.type)) {
        issues.push({
          path: `inputs.${edge.id}`,
          message: `组合暂不支持 ${port.type} 类型的公开输入`
        })
      }
      continue
    }
    if (fromSelected && !toSelected) {
      const source = nodeById.get(edge.from.nodeId)
      if (fromPeeled) {
        issues.push({
          path: `outputs.${edge.id}`,
          message: `节点「${source?.title ?? edge.from.nodeId}」设为外部输入后，它连向选区外的连线会失去来源；请把它改为固定内置，或删除那根连线`
        })
        continue
      }
      const port = source ? findPort(source, edge.from.portId) : undefined
      if (!source || !port) {
        issues.push({
          path: `outputs.${edge.id}`,
          message: '有一根输出到画布的连线，它的连接点已不存在，请删掉这根连线'
        })
        continue
      }
      if (!(COMPOSITE_PORT_TYPES as readonly string[]).includes(port.type)) {
        issues.push({
          path: `outputs.${edge.id}`,
          message: `组合暂不支持 ${port.type} 类型的公开输出`
        })
        continue
      }
      const key = `${edge.from.nodeId}:${edge.from.portId}`
      if (!outputs.has(key)) {
        const id = uniquePublicPortId(`${internalIds.get(source.id)}-${port.id}`, usedOutputIds)
        outputs.set(key, {
          id,
          label: port.name,
          type: port.type as CompositeOutput['type'],
          required: port.required,
          cardinality: port.cardinality,
          ...(port.description ? { description: port.description } : {}),
          ...(port.schema
            ? { schemaRef: { id: port.schema.id, version: port.schema.version } }
            : {}),
          source: { nodeId: internalIds.get(source.id)!, portId: port.id }
        })
      }
    }
  }

  for (const draft of plan.inputs) {
    const targets = draft.targets.filter((target) => {
      const node = nodeById.get(target.nodeId)
      return Boolean(node && !peeled.has(target.nodeId) && findPort(node, target.portId))
    })
    if (targets.length === 0) continue
    const id = uniquePublicPortId(publicInputIdBase(draft, internalIds), usedInputIds)
    inputs.push({
      id,
      label: draft.label,
      type: draft.type,
      required: draft.required,
      cardinality: draft.cardinality,
      ...(draft.description ? { description: draft.description } : {}),
      ...(draft.schemaRef ? { schemaRef: draft.schemaRef } : {}),
      ...(draft.defaultValue !== undefined ? { defaultValue: draft.defaultValue } : {}),
      targets: targets.map((target) => ({
        nodeId: internalIds.get(target.nodeId)!,
        portId: target.portId,
        ...(target.afterInternal !== undefined ? { afterInternal: target.afterInternal } : {})
      }))
    })
  }

  // 只公开汇节点（没有内部下游）的单个主输出：媒体优先，其次文本/JSON。
  // 中间节点的多路输出不再自动公开，用户可在边界编辑器显式添加。
  for (const node of nodes) {
    const internalId = internalIds.get(node.id)!
    if (internalEdges.some((edge) => edge.from.nodeId === internalId)) continue
    const primary = primaryCompositeOutputPort(
      node.type, typeof node.params.config === 'string' ? node.params.config : undefined, node.ports
    )
    if (!primary) continue
    const publicKey = `${node.id}:${primary.id}`
    if (outputs.has(publicKey)) continue
    const id = uniquePublicPortId(`${internalId}-${primary.id}`, usedOutputIds)
    outputs.set(publicKey, {
      id,
      label: primary.name,
      type: primary.type as CompositeOutput['type'],
      required: primary.required,
      cardinality: primary.cardinality,
      ...(primary.description ? { description: primary.description } : {}),
      ...(primary.schema
        ? { schemaRef: { id: primary.schema.id, version: primary.schema.version } }
        : {}),
      source: { nodeId: internalId, portId: primary.id }
    })
  }

  if (outputs.size === 0) {
    issues.push({
      path: 'outputs',
      message: '至少要保留一个「对外输出」，否则发布后没法在别的项目里使用'
    })
  }

  const dependencies: CompositeDependency[] = [
    ...new Map(
      nodes.map((node) => [
        `${node.type}@${node.contractVersion}`,
        { kind: 'node' as const, id: node.type, contractVersion: node.contractVersion }
      ])
    ).values()
  ]

  // 嵌套节点流：公开契约里登记固定 capabilityId@version，发布/运行都按快照解析，
  // 不能因为内层发布了新版本就静默改用最新版。
  let requiresManualGate = hasCompositeManualGate({ nodes: graphNodes, edges: internalEdges })
  for (const node of nodes) {
    if (node.type !== 'composite') continue
    const nested = parseNestedCompositeManifest(node)
    if (!nested) {
      issues.push({
        path: `graph.nodes.${internalIds.get(node.id)}`,
        message: '里面包含的一个节点流还没有锁定版本，请先在节点流面板里保存好它，再发布'
      })
      continue
    }
    dependencies.push({
      kind: 'capability',
      id: nested.capabilityId,
      version: nested.version
    })
    if (nested.executionPolicy?.requiresManualGate || hasCompositeManualGate(nested.graph))
      requiresManualGate = true
  }

  const manifest: CompositeManifest = {
    schemaVersion: 1,
    runtimeVersion: 2,
    capabilityId: options.capabilityId,
    version: options.version,
    name: options.name,
    ...(options.description ? { description: options.description } : {}),
    ...(options.tags?.length ? { tags: options.tags } : {}),
    inputs,
    outputs: [...outputs.values()],
    graph: { nodes: graphNodes, edges: internalEdges },
    dependencies,
    executionPolicy: {
      timeoutMs: 30 * 60 * 1000,
      maxDepth: 5,
      maxExpandedNodes: 40,
      maxExpandedEdges: 120,
      waitForInput: true,
      onBranchFailure: options.executionPolicy?.onBranchFailure ?? 'fail-fast',
      maxConcurrency: options.executionPolicy?.maxConcurrency ?? 1,
      ...(requiresManualGate ? { requiresManualGate: true } : {})
    }
  }
  if (issues.length) return { ok: false, issues, warnings }
  const parsed = parseCompositeManifest(manifest)
  if (!parsed.ok) return { ok: false, issues: [...issues, ...parsed.issues], warnings }
  return { ok: true, manifest: parsed.manifest, warnings }
}
