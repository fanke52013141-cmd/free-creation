import type { CanvasEdge, CanvasNode } from '@shared/types'
import type {
  CompositeGraphEdge,
  CompositeGraphNode,
  CompositeManifest,
  CompositeManifestIssue,
  CompositePort
} from '@shared/composite/manifest'
import { parseCompositeManifest } from '@shared/composite/manifest'
import { compositeOutputCandidates, deriveCompositeBoundary } from '@shared/composite/boundary'
import { readCompositeManifest, readCompositeInstanceRef } from '@shared/composite/outputs'
import { portPairCompatible } from '@shared/port-compatibility'

export interface CompositeEditorBuildInput {
  manifest: CompositeManifest
  nodes: readonly CanvasNode[]
  edges: readonly CanvasEdge[]
  /** 画布 shape ID → 已确认的内部节点 ID（来自创建时的 meta）。 */
  internalIdByShapeId: ReadonlyMap<string, string>
  /** 新加入节点的稳定内部 ID 生成器；不依赖数组下标。 */
  nextInternalId: () => string
  /**
   * NF-5.1（2026-11-30）：编辑态维护的显式公开输入（初始为 manifest.inputs，由「公开输入」
   * 弹层增删改）。缺省沿用 manifest.inputs。保存不再按内部图追加推导输入，只清理失效 target。
   */
  explicitInputs?: CompositeManifest['inputs']
}

export interface CompositeEditorBuildResult {
  manifest: CompositeManifest
  /** 结构性错误（不能保存为草稿）。 */
  issues: CompositeManifestIssue[]
  /** 保存时被清理的失效公开输入映射；提示用，不阻断保存。 */
  notes: string[]
}

function portSnapshot(ports: CanvasNode['ports']): NonNullable<CompositeGraphNode['ports']> {
  return ports.map((port) => ({
    id: port.id,
    name: port.name,
    dir: port.dir,
    type: port.type as CompositePort['type'],
    required: port.required,
    cardinality: port.cardinality,
    ...(port.schema ? { schemaRef: { id: port.schema.id, version: port.schema.version } } : {})
  }))
}

function nestedCapability(node: CompositeGraphNode): { id: string; version: string } | null {
  if (node.nodeType !== 'composite' || !node.config) return null
  const ref = readCompositeInstanceRef(node.config)
  if (ref) return { id: ref.capabilityId, version: ref.version }
  try {
    const parsed = JSON.parse(node.config) as {
      manifest?: { capabilityId?: unknown; version?: unknown }
      capabilityId?: unknown
      version?: unknown
    }
    // 内嵌快照形态同样登记固定 capabilityId@version。
    const source = parsed.manifest ?? parsed
    return typeof source.capabilityId === 'string' && typeof source.version === 'string'
      ? { id: source.capabilityId, version: source.version }
      : null
  } catch {
    return null
  }
}

/**
 * 依赖随内部图重建：节点依赖按现有节点类型/契约版本生成；嵌套节点流依赖按固定
 * config 快照生成。删除节点不会留下悬空 node 依赖，也不会自动改用最新版本。
 */
function rebuildDependencies(
  previous: CompositeManifest,
  nodes: readonly CompositeGraphNode[]
): CompositeManifest['dependencies'] {
  const nodeDeps = new Map<string, NonNullable<CompositeManifest['dependencies']>[number]>()
  for (const node of nodes) {
    nodeDeps.set(`${node.nodeType}@${node.contractVersion}`, {
      kind: 'node',
      id: node.nodeType,
      contractVersion: node.contractVersion
    })
  }
  const capabilityDeps = new Map<string, NonNullable<CompositeManifest['dependencies']>[number]>()
  for (const node of nodes) {
    const nested = nestedCapability(node)
    if (nested) {
      capabilityDeps.set(`${nested.id}@${nested.version}`, {
        kind: 'capability',
        id: nested.id,
        version: nested.version
      })
    }
  }
  // 保留旧版本里其他非节点依赖（media/model），但去掉已无人使用的 capability。
  const retained = (previous.dependencies ?? []).filter(
    (dependency) => dependency.kind === 'media' || dependency.kind === 'model'
  )
  return [...nodeDeps.values(), ...capabilityDeps.values(), ...retained]
}

export interface CompositeEditorVersionRecord {
  manifest: CompositeManifest
  contentHash: string
}

/**
 * 编辑页铺图前解析直接嵌套的固定版本引用。内嵌快照直接复用；引用形态必须从发布仓库
 * 解析并核对 contentHash，再把快照缓存到 node shape 的 meta.compositeManifest，
 * 否则 resolvePorts 看不到公开端口，createEdge 会静默失败并在保存时丢线。
 */
export async function resolveCompositeEditorManifestCache(
  manifest: CompositeManifest,
  getVersion: (input: {
    capabilityId: string
    version: string
  }) => Promise<CompositeEditorVersionRecord | null>
): Promise<Map<string, CompositeManifest>> {
  const resolved = new Map<string, CompositeManifest>()
  for (const node of manifest.graph.nodes) {
    if (node.nodeType !== 'composite') continue
    const inline = readCompositeManifest(node.config)
    if (inline) {
      resolved.set(node.id, inline)
      continue
    }
    const ref = readCompositeInstanceRef(node.config)
    if (!ref) continue
    const record = await getVersion({ capabilityId: ref.capabilityId, version: ref.version })
    if (!record || (ref.contentHash && record.contentHash !== ref.contentHash)) {
      throw new Error(`内部组合节点固定版本引用无法解析：${ref.capabilityId}@${ref.version}`)
    }
    resolved.set(node.id, record.manifest)
  }
  return resolved
}

function portKey(nodeId: string, portId: string): string {
  return `${nodeId}:${portId}`
}

function uniqueBoundaryId(
  base: string,
  used: ReadonlySet<string>,
  reserved: ReadonlySet<string>
): string {
  let candidate = base
  let index = 2
  while (used.has(candidate) || reserved.has(candidate)) {
    candidate = `${base.slice(0, 60)}-${index++}`
  }
  return candidate
}

/**
 * 公开输入的真值是显式定义（封装弹窗确认 / 编辑页「公开输入」弹层 / CLI·MCP 直传），
 * 保存只做合法性清理（NF-5.1，2026-11-30）：目标节点或端口被删除、类型不再兼容、
 * 多值输入指向单值口、或单值口已被内部连线占用（NF-6.3）时移除该 target；
 * target 清空的输入整体移除并给出提示。留在内部图里的源节点是固定常量，
 * 不会被重新推导成公开输入。历史内联 schema 不能通过编辑保存带入新版本。
 */
function retainExplicitInputs(
  inputs: CompositeManifest['inputs'],
  graph: CompositeManifest['graph']
): { inputs: CompositeManifest['inputs']; notes: string[] } {
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]))
  const portOf = (
    nodeId: string,
    portId: string
  ): NonNullable<CompositeGraphNode['ports']>[number] | undefined =>
    nodeById.get(nodeId)?.ports?.find((port) => port.id === portId)
  const internalIncoming = new Map<string, number>()
  for (const edge of graph.edges) {
    const key = portKey(edge.to.nodeId, edge.to.portId)
    internalIncoming.set(key, (internalIncoming.get(key) ?? 0) + 1)
  }
  const usedInputTargets = new Set<string>()
  const notes: string[] = []
  const retained: CompositeManifest['inputs'] = []
  for (const input of inputs) {
    if (input.schema !== undefined) continue
    const targets = input.targets.filter((target) => {
      const port = portOf(target.nodeId, target.portId)
      if (!port || port.dir !== 'in') return false
      if (
        !portPairCompatible(
          { type: input.type, schema: input.schemaRef },
          { type: port.type, schema: port.schemaRef }
        )
      )
        return false
      if (input.cardinality === 'many' && port.cardinality === 'one') return false
      const key = portKey(target.nodeId, target.portId)
      if (port.cardinality === 'one' && internalIncoming.has(key)) return false
      if (usedInputTargets.has(key)) return false
      usedInputTargets.add(key)
      return true
    })
    if (targets.length === 0) {
      notes.push(`公开输入「${input.id}」的目标已不存在、不兼容或已被内部连线占用，已移除`)
      continue
    }
    const positioned = targets.map((target) => {
      const count = internalIncoming.get(portKey(target.nodeId, target.portId)) ?? 0
      if (target.afterInternal === undefined || target.afterInternal <= count) return target
      notes.push('「' + input.label + '」的固定入线已删除，公开输入移到剩余入线之后')
      return { ...target, afterInternal: count }
    })
    retained.push({ ...input, targets: positioned })
  }
  return { inputs: retained, notes }
}

/**
 * 输出边界仍自动推导（NF-5.1 输出规则不变）：先保留仍有效的既有公开输出与 ID
 * （避免无关节点变动破坏下游已绑定连线），再只为尚未覆盖的汇节点补推导主输出。
 */
function mergeCompositeOutputs(
  previous: CompositeManifest['outputs'],
  derived: CompositeManifest['outputs'],
  graph: CompositeManifest['graph']
): CompositeManifest['outputs'] {
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]))
  const portOf = (
    nodeId: string,
    portId: string
  ): NonNullable<CompositeGraphNode['ports']>[number] | undefined =>
    nodeById.get(nodeId)?.ports?.find((port) => port.id === portId)
  const usedOutputSources = new Set<string>()
  const reservedOutputIds = new Set(previous.map((output) => output.id))
  const coveredSinkIds = new Set<string>()
  const outputs: CompositeManifest['outputs'] = []

  for (const output of previous) {
    if (output.schema !== undefined) continue
    const node = nodeById.get(output.source.nodeId)
    if (!node) continue
    const port = portOf(output.source.nodeId, output.source.portId)
    if (!port || !compositeOutputCandidates(node.nodeType, node.config, node.ports ?? []).includes(port)) continue
    if (
      !portPairCompatible(
        { type: port.type, schema: port.schemaRef },
        { type: output.type, schema: output.schemaRef }
      )
    )
      continue
    if (port.cardinality === 'many' && output.cardinality === 'one') continue
    const key = portKey(output.source.nodeId, output.source.portId)
    if (usedOutputSources.has(key)) continue
    usedOutputSources.add(key)
    coveredSinkIds.add(output.source.nodeId)
    outputs.push(output)
  }

  const usedOutputIds = new Set(outputs.map((output) => output.id))
  for (const output of derived) {
    const key = portKey(output.source.nodeId, output.source.portId)
    if (usedOutputSources.has(key) || coveredSinkIds.has(output.source.nodeId)) continue
    usedOutputSources.add(key)
    const id = uniqueBoundaryId(output.id, usedOutputIds, reservedOutputIds)
    usedOutputIds.add(id)
    outputs.push({ ...output, id })
  }

  return outputs
}

/**
 * 从全屏编辑画布重建内部图。
 *
 * 关键规则：
 * - 内部节点 ID 来自创建时的稳定映射，不按数组下标重新编号（2026-11-11 用户裁决）；
 * - 公开输入以显式定义为真值，保存只清理失效 target，不按内部图追加推导
 *   （NF-5.1，2026-11-30 用户裁决，取代 2026-11-11 的「禁止挑选」）；
 * - 公开输出按汇节点主输出自动推导，并保留仍有效的既有 ID（避免破坏下游绑定）；
 * - 类型/连线合法性仍由发布前的 validateCompositeManifest 负责。
 */
export function buildCompositeManifestFromEditor(
  input: CompositeEditorBuildInput
): CompositeEditorBuildResult {
  const used = new Set<string>()
  const internalIdByShape = new Map<string, string>()
  for (const node of input.nodes) {
    const existing = input.internalIdByShapeId.get(node.id)
    if (existing && !used.has(existing)) {
      internalIdByShape.set(node.id, existing)
      used.add(existing)
      continue
    }
    let next = input.nextInternalId()
    while (used.has(next)) next = input.nextInternalId()
    internalIdByShape.set(node.id, next)
    used.add(next)
  }

  const graphNodes: CompositeGraphNode[] = input.nodes.map((node) => ({
    id: internalIdByShape.get(node.id)!,
    nodeType: node.type,
    contractVersion: node.contractVersion,
    title: node.title,
    dx: node.x,
    dy: node.y,
    w: node.w,
    h: node.h,
    ...(node.content.kind === 'text' ? { text: node.content.text } : {}),
    ...(typeof node.params?.config === 'string' ? { config: node.params.config } : {}),
    ...(node.content.kind === 'media'
      ? {
          mediaRefs: [
            {
              mediaId: node.content.mediaId,
              mediaPath: String(node.params?.mediaPath ?? ''),
              mime: String(node.params?.mediaMime ?? '')
            }
          ]
        }
      : {}),
    ports: portSnapshot(node.ports)
  }))
  const graphEdges: CompositeGraphEdge[] = input.edges
    .filter(
      (edge) => internalIdByShape.has(edge.from.nodeId) && internalIdByShape.has(edge.to.nodeId)
    )
    .map((edge) => ({
      from: { nodeId: internalIdByShape.get(edge.from.nodeId)!, portId: edge.from.portId },
      to: { nodeId: internalIdByShape.get(edge.to.nodeId)!, portId: edge.to.portId },
      // NF-8.3a：扇入顺序必须持久化到 manifest 边的 order，不能因保存重排而丢失。
      ...(edge.connectOrder !== undefined ? { order: edge.connectOrder } : {})
    }))

  const graph = { nodes: graphNodes, edges: graphEdges }
  // 公开输入以显式定义为真值（只清理失效 target）；输出仍按汇节点主输出自动推导并保留既有 ID。
  const retained = retainExplicitInputs(input.explicitInputs ?? input.manifest.inputs, graph)
  const outputs = mergeCompositeOutputs(
    input.manifest.outputs,
    deriveCompositeBoundary({ ...input.manifest, graph }).outputs,
    graph
  )
  const manifest: CompositeManifest = {
    ...input.manifest,
    runtimeVersion: 2,
    graph,
    inputs: retained.inputs,
    outputs,
    dependencies: rebuildDependencies(input.manifest, graphNodes)
  }
  const parsed = parseCompositeManifest(manifest)
  if (!parsed.ok) return { manifest, issues: parsed.issues, notes: retained.notes }
  return { manifest: parsed.manifest, issues: [], notes: retained.notes }
}
