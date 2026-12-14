import type { CompositeManifest, CompositeManifestIssue } from './manifest'
import { hasCompositeManualGate, parseCompositeManifest } from './manifest'
import {
  compositeGraphCapabilityRefs,
  validateCompositeExpansion,
  type CompositeExpansionVersion
} from './expansion'
import { resolveCompositeBudget } from './budget'
import { portCompatible, portPairCompatible } from '../port-compatibility'
import { nodeSchemaRegistered } from '../node-schemas'
import { compositeDefaultInputValue } from './public-values'
import { verifyCompositeNodeSnapshot, type CompositeSnapshotIssue } from './node-snapshot'

export type CompositeValidationCode =
  | CompositeSnapshotIssue['code']
  | 'MANIFEST_SCHEMA'
  | 'COMPOSITE_REF_NOT_RESOLVED'
  | 'NODE_REF_MISSING'
  | 'PORT_MISSING'
  | 'PORT_TYPE_MISMATCH'
  | 'SCHEMA_INCOMPATIBLE'
  | 'INLINE_SCHEMA_REMOVED'
  | 'VERSION_FORMAT_INVALID'
  | 'RUNTIME_VERSION_NOT_2'
  | 'MANUAL_GATE_UNDECLARED'
  | 'NESTED_MANUAL_GATE_UNSUPPORTED'
  | 'PORT_CARDINALITY'
  | 'DUPLICATE_EDGE'
  | 'CYCLE'
  | 'INPUT_NO_TARGET'
  | 'INPUT_TARGET_MISSING'
  | 'INPUT_DUPLICATE_TARGET'
  | 'REQUIRED_INPUT_UNBOUND'
  | 'OUTPUT_SOURCE_MISSING'
  | 'OUTPUT_TYPE_MISMATCH'
  | 'NO_BUSINESS_OUTPUT'
  | 'SCHEMA_UNREGISTERED'
  | 'INPUT_DEFAULT_INVALID'
  | 'OUTPUT_DEFAULT_UNSUPPORTED'
  | 'DEPENDENCY_MISSING'
  | 'DEPENDENCY_MISMATCH'
  | 'BUDGET_EXCEEDED'
  | 'SELF_RECURSION'
  | 'DEPENDENCY_CYCLE'

export interface CompositeValidationIssue extends CompositeManifestIssue {
  code: CompositeValidationCode
}

export interface CompositeValidationResult {
  ok: boolean
  issues: CompositeValidationIssue[]
}

export interface CompositeValidationDeps {
  publication?: boolean
  /** 已发布能力的依赖是否存在（递归检查）；不注入时按 manifest 内声明判定。 */
  hasCapability?: (capabilityId: string, version: string) => boolean
  /** 解析固定版本 manifest，用于嵌套深度/依赖环校验。 */
  getCapability?: (capabilityId: string, version: string) => CompositeManifest | null
  /** 生产发布/预览使用真实仓储返回的版本快照与摘要。 */
  getCapabilityVersion?: (capabilityId: string, version: string) => CompositeExpansionVersion | null
}

export function validateCompositePublication(
  value: unknown,
  deps: CompositeValidationDeps = {}
): CompositeValidationResult {
  return validateCompositeManifest(value, { ...deps, publication: true })
}

function issue(
  code: CompositeValidationCode,
  path: string,
  message: string
): CompositeValidationIssue {
  return { code, path, message }
}

type ConnectionPort = Pick<CompositeManifest['inputs'][number], 'type' | 'schemaRef' | 'cardinality'>

function connectionIssue(
  source: ConnectionPort,
  target: ConnectionPort,
  path: string,
  typeCode: 'PORT_TYPE_MISMATCH' | 'OUTPUT_TYPE_MISMATCH'
): CompositeValidationIssue | undefined {
  if (!portPairCompatible(
    { type: source.type, schema: source.schemaRef },
    { type: target.type, schema: target.schemaRef }
  )) {
    return portCompatible(source.type, target.type)
      ? issue('SCHEMA_INCOMPATIBLE', path, '端口的 Schema 引用不兼容')
      : issue(typeCode, path, `端口类型不兼容：${source.type} -> ${target.type}`)
  }
  if (source.cardinality === 'many' && target.cardinality === 'one') {
    return issue('PORT_CARDINALITY', path, '多值来源不能连接到单值端口')
  }
  return undefined
}

/**
 * 组合发布前的完整校验（纯函数，GUI/CLI/MCP 共用）。
 *
 * 依赖 manifest 内的节点端口快照，不读 renderer 注册表；因此桌面、CLI、MCP 与 CI
 * 对同一份 manifest 得到完全相同的结论。旧模板不在此处自动转换。
 */
export function validateCompositeManifest(
  value: unknown,
  deps: CompositeValidationDeps = {}
): CompositeValidationResult {
  const parsed = parseCompositeManifest(value)
  if (!parsed.ok) {
    return {
      ok: false,
      issues: parsed.issues.map((item) => issue('MANIFEST_SCHEMA', item.path, item.message))
    }
  }
  const manifest = parsed.manifest
  const issues: CompositeValidationIssue[] = []
  const requiresManualGate = hasCompositeManualGate(manifest.graph)
  if (deps.publication) {
    if (!/^\d+\.\d+$/.test(manifest.version)) {
      issues.push(issue('VERSION_FORMAT_INVALID', 'version', '新发布版本必须使用 major.minor'))
    }
    if (manifest.runtimeVersion !== 2) {
      issues.push(issue(
        'RUNTIME_VERSION_NOT_2',
        'runtimeVersion',
        '新发布必须使用 runtimeVersion=2；历史版本仅保留读取与运行兼容'
      ))
    }
    const actualRefs = compositeGraphCapabilityRefs(manifest)
    const declaredCapabilityDeps = (manifest.dependencies ?? []).filter(
      (dependency) => dependency.kind === 'capability'
    )
    const refKey = (capabilityId: string, version: string | undefined): string =>
      `${capabilityId}@${version ?? ''}`
    const actualRefKeys = new Set(actualRefs.map((ref) => refKey(ref.capabilityId, ref.version)))
    const declaredDepKeys = new Set(
      declaredCapabilityDeps.map((dependency) => refKey(dependency.id, dependency.version))
    )
    for (const ref of actualRefs) {
      if (!declaredDepKeys.has(refKey(ref.capabilityId, ref.version))) {
        issues.push(issue(
          'DEPENDENCY_MISSING',
          'dependencies',
          `内部组合节点引用 ${ref.capabilityId}@${ref.version} 未登记 capability dependency`
        ))
      }
    }
    for (const dependency of declaredCapabilityDeps) {
      if (!actualRefKeys.has(refKey(dependency.id, dependency.version))) {
        issues.push(issue(
          'DEPENDENCY_MISMATCH',
          'dependencies',
          `capability dependency ${dependency.id}@${dependency.version ?? '?'} 没有对应的内部组合节点引用`
        ))
      }
    }
    for (const direction of ['inputs', 'outputs'] as const) {
      for (const [index, port] of manifest[direction].entries()) {
        if (port.schema !== undefined) {
          issues.push(issue(
            'INLINE_SCHEMA_REMOVED',
            `${direction}[${index}].schema`,
            '公开端口仅支持 schemaRef，请删除内联 Schema'
          ))
        }
      }
    }
  }
  if (deps.publication) {
    for (const [index, input] of manifest.inputs.entries()) {
      if (input.defaultValue !== undefined && !compositeDefaultInputValue(input))
        issues.push(issue(
          'INPUT_DEFAULT_INVALID', 'inputs[' + index + '].defaultValue', '默认值不符合公开输入端口的类型或 Schema'
        ))
    }
    for (const [index, output] of manifest.outputs.entries()) {
      if (output.defaultValue !== undefined)
        issues.push(issue(
          'OUTPUT_DEFAULT_UNSUPPORTED', 'outputs[' + index + '].defaultValue', '公开输出不能设置兜底默认值'
        ))
    }
    for (const direction of ['inputs', 'outputs'] as const) {
      for (const [index, port] of manifest[direction].entries()) {
        if (
          (port.type === 'json' && !port.schemaRef) ||
          (port.schemaRef && !nodeSchemaRegistered(port.schemaRef))
        ) issues.push(issue(
          'SCHEMA_UNREGISTERED', direction + '[' + index + '].schemaRef',
          'JSON 公开端口必须声明已注册的 Schema 引用'
        ))
      }
    }
    for (const [nodeIndex, node] of manifest.graph.nodes.entries()) {
      // Publish with the real active contract; serialized labels do not authorize custom ports.
      for (const { code, path, message } of verifyCompositeNodeSnapshot(
        node, 'graph.nodes[' + nodeIndex + ']', deps.getCapability
      )) issues.push(issue(code, path, message))
      for (const [portIndex, port] of (node.ports ?? []).entries()) {
        if (
          (port.type === 'json' && !port.schemaRef) ||
          (port.schemaRef && !nodeSchemaRegistered(port.schemaRef))
        ) issues.push(issue(
          'SCHEMA_UNREGISTERED', 'graph.nodes[' + nodeIndex + '].ports[' + portIndex + '].schemaRef',
          'JSON 内部端口必须引用已注册的 Schema'
        ))
      }
    }
  }
  const nodeById = new Map(manifest.graph.nodes.map((node) => [node.id, node]))
  const portOf = (
    nodeId: string,
    portId: string
  ): NonNullable<CompositeManifest['graph']['nodes'][number]['ports']>[number] | undefined =>
    nodeById.get(nodeId)?.ports?.find((port) => port.id === portId)

  // 内部连线：端点、类型、基数、重复、DAG
  const seenEdges = new Set<string>()
  const outgoingCount = new Map<string, number>()
  for (const [index, edge] of manifest.graph.edges.entries()) {
    const path = `graph.edges[${index}]`
    const fromPort = portOf(edge.from.nodeId, edge.from.portId)
    const toPort = portOf(edge.to.nodeId, edge.to.portId)
    if (!nodeById.has(edge.from.nodeId) || !nodeById.has(edge.to.nodeId)) {
      issues.push(issue('NODE_REF_MISSING', path, '连线引用了不存在的内部节点'))
      continue
    }
    if (!fromPort || !toPort) {
      issues.push(issue('PORT_MISSING', path, '连线引用了不存在的端口'))
      continue
    }
    if (fromPort.dir !== 'out' || toPort.dir !== 'in') {
      issues.push(issue('PORT_MISSING', path, '连线方向必须是 out -> in'))
      continue
    }
    const incompatibility = connectionIssue(fromPort, toPort, path, 'PORT_TYPE_MISMATCH')
    if (incompatibility) issues.push(incompatibility)
    const key = `${edge.from.nodeId}:${edge.from.portId}->${edge.to.nodeId}:${edge.to.portId}`
    if (seenEdges.has(key)) issues.push(issue('DUPLICATE_EDGE', path, '重复连线'))
    seenEdges.add(key)
    const countKey = `${edge.to.nodeId}:${edge.to.portId}`
    outgoingCount.set(countKey, (outgoingCount.get(countKey) ?? 0) + 1)
    if ((outgoingCount.get(countKey) ?? 0) > 1 && toPort.cardinality === 'one') {
      issues.push(issue('PORT_CARDINALITY', path, `单值端口 ${toPort.id} 收到多条内部连线`))
    }
  }
  if (hasCycle(manifest)) issues.push(issue('CYCLE', 'graph.edges', '内部图存在环，组合必须保持 DAG'))

  // 公开输入
  // 内部入线集合提前计算：公开输入映射与必填满足检查共用（NF-6.3 单值口占用判定）。
  const internalIncoming = new Set(
    manifest.graph.edges.map((edge) => `${edge.to.nodeId}:${edge.to.portId}`)
  )
  const usedTargets = new Set<string>()
  for (const [index, input] of manifest.inputs.entries()) {
    const path = `inputs[${index}]`
    if (input.targets.length === 0) issues.push(issue('INPUT_NO_TARGET', path, '公开输入没有映射目标'))
    if (!deps.publication && input.type === 'json' && !input.schemaRef)
      issues.push(issue('SCHEMA_UNREGISTERED', path, 'JSON 公开输入缺少 schemaRef'))
    for (const target of input.targets) {
      const port = portOf(target.nodeId, target.portId)
      if (!port) {
        issues.push(issue('INPUT_TARGET_MISSING', path, `映射目标 ${target.nodeId}:${target.portId} 不存在`))
        continue
      }
      if (port.dir !== 'in') issues.push(issue('INPUT_TARGET_MISSING', path, '公开输入只能映射到输入端口'))
      const incompatibility = connectionIssue(input, port, path, 'PORT_TYPE_MISMATCH')
      if (incompatibility) issues.push(incompatibility)
      const targetKey = `${target.nodeId}:${target.portId}`
      if (usedTargets.has(targetKey))
        issues.push(issue('INPUT_DUPLICATE_TARGET', path, `目标端口 ${targetKey} 被多个公开输入占用`))
      usedTargets.add(targetKey)
      if (target.afterInternal !== undefined && target.afterInternal > (outgoingCount.get(targetKey) ?? 0))
        issues.push(issue('PORT_CARDINALITY', path, '公开输入排序位超过该端口的固定入线数量'))
      // NF-6.3（2026-11-30）：单值内部端口不能同时被内部连线和公开输入供给；
      // 多值端口允许内部固定素材与外部输入合并。
      if (port.cardinality === 'one' && internalIncoming.has(targetKey))
        issues.push(
          issue('PORT_CARDINALITY', path, `单值端口 ${target.portId} 已有内部连线，不能同时绑定公开输入`)
        )
    }
  }

  // 必填内部输入：要么有内部连线，要么被公开输入绑定，要么由节点契约认可的固定输入满足。
  for (const node of manifest.graph.nodes) {
    for (const port of node.ports ?? []) {
      if (port.dir !== 'in' || !port.required) continue
      const key = `${node.id}:${port.id}`
      if (internalIncoming.has(key) || usedTargets.has(key)) continue
      if (hasContractFixedInput(node, port)) continue
      issues.push(issue('REQUIRED_INPUT_UNBOUND', `graph.nodes.${node.id}`, `必填输入 ${port.id} 没有来源（内部连线、公开输入或节点固定输入）`))
    }
  }

  // 公开输出
  if (manifest.outputs.length === 0) issues.push(issue('NO_BUSINESS_OUTPUT', 'outputs', '至少要保留一个「对外输出」，否则发布后没法在别的项目里使用'))
  for (const [index, output] of manifest.outputs.entries()) {
    const path = `outputs[${index}]`
    const port = portOf(output.source.nodeId, output.source.portId)
    if (!port) {
      issues.push(issue('OUTPUT_SOURCE_MISSING', path, `输出来源 ${output.source.nodeId}:${output.source.portId} 不存在`))
      continue
    }
    if (port.dir !== 'out') issues.push(issue('OUTPUT_SOURCE_MISSING', path, '公开输出必须来自输出端口'))
    const incompatibility = connectionIssue(port, output, path, 'OUTPUT_TYPE_MISMATCH')
    if (incompatibility) issues.push(incompatibility)
  }

  // 依赖：固定节点版本、能力递归、预算
  for (const [index, dependency] of (manifest.dependencies ?? []).entries()) {
    const path = `dependencies[${index}]`
    if (dependency.kind === 'node') {
      const matches = manifest.graph.nodes.some(
        (node) =>
          node.nodeType === dependency.id &&
          (node.contractVersion === dependency.contractVersion ||
            (!deps.publication && dependency.contractVersion === undefined))
      )
      if (!matches)
        issues.push(issue('DEPENDENCY_MISSING', path, `内部图缺少依赖节点 ${dependency.id}@${dependency.contractVersion ?? '?'}`))
    }
    if (dependency.kind === 'capability') {
      if (dependency.id === manifest.capabilityId)
        issues.push(issue('SELF_RECURSION', path, '组合不能直接依赖自身'))
      else if (dependency.version && deps.hasCapability && !deps.hasCapability(dependency.id, dependency.version))
        issues.push(issue('DEPENDENCY_MISSING', path, `依赖组合 ${dependency.id}@${dependency.version} 不存在`))
    }
  }
  // 依赖锁定：内部图每个节点类型/契约版本都必须在 dependencies 中登记，防止
  // 注册表升级后同一版本组合静默换用新节点实现。
  for (const node of manifest.graph.nodes) {
    const listed = (manifest.dependencies ?? []).some(
      (dependency) =>
        dependency.kind === 'node' &&
        dependency.id === node.nodeType &&
        (dependency.contractVersion === node.contractVersion ||
          (!deps.publication && dependency.contractVersion === undefined))
    )
    if (!listed)
      issues.push(
        issue('DEPENDENCY_MISSING', `graph.nodes.${node.id}`, `节点 ${node.nodeType}@${node.contractVersion} 未登记依赖`)
      )
  }

  // 预算及引用完整性由实际 composite 调用实例决定，而非可去重的依赖索引。
  if (deps.publication || deps.getCapability || deps.getCapabilityVersion) {
    const expanded = validateCompositeExpansion(manifest, ({ capabilityId, version }) => {
      if (deps.getCapabilityVersion) return deps.getCapabilityVersion(capabilityId, version)
      if (deps.getCapability) {
        const nested = deps.getCapability(capabilityId, version)
        return nested ? { manifest: nested } : null
      }
      return undefined
    }, {
      allowUnresolved: !deps.getCapabilityVersion,
      allowNestedManualGate: !deps.publication,
      verifyEmbeddedVersion: !!deps.publication
    })
    if (!expanded.ok) {
      const { code, path, message, directCycle } = expanded.issue
      const validationCode: CompositeValidationCode =
        code === 'DEPTH_EXCEEDED' || code === 'EXPANSION_BUDGET_EXCEEDED' ? 'BUDGET_EXCEEDED'
          : code === 'RECURSIVE_COMPOSITE' ? (directCycle ? 'SELF_RECURSION' : 'DEPENDENCY_CYCLE')
            : code
      if (!issues.some((existing) => existing.code === validationCode && existing.path === path))
        issues.push(issue(validationCode, path, message))
    }
  }
  if (deps.publication && requiresManualGate && manifest.executionPolicy?.requiresManualGate !== true)
    issues.push(issue('MANUAL_GATE_UNDECLARED', 'executionPolicy.requiresManualGate',
      '内部图包含人工门，发布时必须声明'))

  if (!deps.publication && !deps.getCapability && !deps.getCapabilityVersion) {
    // 无版本仓储的历史读取仍保留本图大小校验；运行准入另查完整闭包。
    const { maxExpandedNodes, maxExpandedEdges } = resolveCompositeBudget(manifest.executionPolicy)
    if (manifest.graph.nodes.length > maxExpandedNodes)
      issues.push(issue('BUDGET_EXCEEDED', 'executionPolicy.maxExpandedNodes', `节点数 ${manifest.graph.nodes.length} 超过预算 ${maxExpandedNodes}`))
    if (manifest.graph.edges.length > maxExpandedEdges)
      issues.push(issue('BUDGET_EXCEEDED', 'executionPolicy.maxExpandedEdges', `连线数 ${manifest.graph.edges.length} 超过预算 ${maxExpandedEdges}`))
  }

  return { ok: issues.length === 0, issues }
}

/**
 * 节点契约认可的固定输入：文本节点的正文可替代 `in-text` 上游；
 * 资产节点的固定媒体引用可替代对应媒体输入。未知类型一律不豁免。
 */
function hasContractFixedInput(
  node: CompositeManifest['graph']['nodes'][number],
  port: NonNullable<CompositeManifest['graph']['nodes'][number]['ports']>[number]
): boolean {
  if (node.nodeType === 'text' && port.id === 'in-text' && (node.text ?? '').trim()) return true
  return node.mediaRefs?.some(({ mime }) => {
    if (port.type === 'file') return true
    if (port.type === 'image' || port.type === 'video' || port.type === 'audio') {
      return mime.toLowerCase().startsWith(`${port.type}/`)
    }
    return false
  }) ?? false
}

function hasCycle(manifest: CompositeManifest): boolean {
  const adjacency = new Map<string, string[]>()
  const indegree = new Map<string, number>()
  for (const node of manifest.graph.nodes) {
    adjacency.set(node.id, [])
    indegree.set(node.id, 0)
  }
  for (const edge of manifest.graph.edges) {
    adjacency.get(edge.from.nodeId)?.push(edge.to.nodeId)
    indegree.set(edge.to.nodeId, (indegree.get(edge.to.nodeId) ?? 0) + 1)
  }
  const queue = [...indegree.entries()].filter(([, degree]) => degree === 0).map(([id]) => id)
  let visited = 0
  while (queue.length > 0) {
    const id = queue.shift()!
    visited += 1
    for (const next of adjacency.get(id) ?? []) {
      const degree = (indegree.get(next) ?? 1) - 1
      indegree.set(next, degree)
      if (degree === 0) queue.push(next)
    }
  }
  return visited !== manifest.graph.nodes.length
}
