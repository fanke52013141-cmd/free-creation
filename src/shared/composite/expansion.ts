import { resolveCompositeBudget, type CompositeBudget } from './budget'
import {
  readCompositeInstanceConfig,
  type CompositeInstanceConfig,
  type CompositeInstanceRef
} from './instance-config'
import {
  canonicalCompositeJson,
  hasCompositeManualGate,
  parseCompositeManifest,
  type CompositeManifest
} from './manifest'

export interface CompositeExpansionVersion {
  manifest: CompositeManifest
  /** 真实仓储提供发布摘要；无仓储的纯校验夹具可省略。 */
  contentHash?: string
}

type Resolution = CompositeExpansionVersion | null | undefined

export interface CompositeExpansionIssue {
  code:
    | 'COMPOSITE_REF_NOT_RESOLVED'
    | 'NESTED_MANUAL_GATE_UNSUPPORTED'
    | 'RECURSIVE_COMPOSITE'
    | 'DEPTH_EXCEEDED'
    | 'EXPANSION_BUDGET_EXCEEDED'
  phase: 'input' | 'runtime'
  path: string
  message: string
  nodeId?: string
  /** 直接引用自身与间接递归在发布期保持不同的诊断码。 */
  directCycle?: boolean
}

export interface CompositeExpansionTotals {
  nodes: number
  edges: number
  depth: number
}

type WalkResult =
  | {
      ok: true
      totals: CompositeExpansionTotals
      direct: ReadonlyMap<string, CompositeManifest>
      versions: ReadonlyMap<string, CompositeExpansionVersion | null>
    }
  | { ok: false; issue: CompositeExpansionIssue }

interface ExpansionOptions {
  ancestors?: readonly { capabilityId: string; version: string }[]
  /** 仅当前调用链共用的已验证版本；独立运行和续跑不得使用旧缓存。 */
  versions?: ReadonlyMap<string, CompositeExpansionVersion | null>
  /** 仅裸契约编辑/读取校验允许缺仓储；生产发布与运行必须解析固定引用。 */
  allowUnresolved?: boolean
  /** 非发布的静态读取可以读取历史人工门快照；运行仍默认拒绝嵌套。 */
  allowNestedManualGate?: boolean
  /** 当前提交新增的内嵌快照必须与仓库同版本一致，历史运行不重读内嵌正文。 */
  verifyEmbeddedVersion?: boolean
}

const hashPattern = /^[a-f0-9]{64}$/

export const compositeVersionKey = (capabilityId: string, version: string): string =>
  `${capabilityId}@${version}`

function invocationOf(config: string): CompositeInstanceConfig | null {
  const invocation = readCompositeInstanceConfig(config)
  // 识读旧的引用与使用其执行是两件事。存在摘要时，不允许短串或格式错误的值代替 SHA-256。
  if (
    invocation?.kind === 'reference' &&
    invocation.ref.contentHash !== undefined &&
    !hashPattern.test(invocation.ref.contentHash)
  )
    return null
  return invocation
}

/** 当前 manifest 的实际引用，供发布检查声明索引；不参与预算计数。 */
export function compositeGraphCapabilityRefs(manifest: CompositeManifest): CompositeInstanceRef[] {
  return manifest.graph.nodes.flatMap((node) => {
    const call = node.nodeType === 'composite' ? invocationOf(node.config ?? '') : null
    if (!call) return []
    return call.kind === 'reference'
      ? [call.ref]
      : [{ capabilityId: call.manifest.capabilityId, version: call.manifest.version }]
  })
}

interface Frame extends CompositeExpansionTotals {
  key: string
  budget: CompositeBudget
}

/**
 * 同一遍历驱动同步发布与异步运行准入。按实际调用实例访问，不使用 dependencies 作边，
 * 所以相同子流在不同分支各计一次，却只读取、解析一次固定版本。每个 frame 单独累积子树；
 * 根 frame 累积整图，边只计 manifest.graph.edges（不计运行时虚拟输入连线）。
 * 节点、边或深度一旦越界立即退出，将遍历规模限制在声明预算内。
 */
function* walk(
  root: CompositeManifest,
  options: ExpansionOptions
): Generator<CompositeInstanceRef, WalkResult, Resolution> {
  const chain = new Set(options.ancestors?.map(({ capabilityId }) => capabilityId))
  const frames: Frame[] = []
  const direct = new Map<string, CompositeManifest>()
  const versions = new Map(options.versions)
  const configs = new Map<string, CompositeInstanceConfig | null>()
  const total: Frame = {
    key: compositeVersionKey(root.capabilityId, root.version),
    budget: resolveCompositeBudget(root.executionPolicy),
    nodes: 0,
    edges: 0,
    depth: 0
  }

  function* resolveVersion(
    ref: CompositeInstanceRef
  ): Generator<CompositeInstanceRef, Resolution, Resolution> {
    const key = compositeVersionKey(ref.capabilityId, ref.version)
    if (!versions.has(key)) {
      const resolved = yield ref
      if (resolved === undefined && options.allowUnresolved) return undefined
      versions.set(key, resolved && parseCompositeManifest(resolved.manifest).ok ? resolved : null)
    }
    return versions.get(key)
  }

  const recursive = (
    ref: CompositeInstanceRef,
    positions: readonly string[]
  ): CompositeExpansionIssue => ({
    code: 'RECURSIVE_COMPOSITE',
    phase: 'runtime',
    path: positions.length ? `graph.nodes.${positions.join('.graph.nodes.')}` : 'dependencies',
    ...(positions[0] ? { nodeId: positions[0] } : {}),
    directCycle: positions.length === 1 && ref.capabilityId === root.capabilityId,
    message: `节点流递归调用：${compositeVersionKey(ref.capabilityId, ref.version)}`
  })

  function* visit(
    manifest: CompositeManifest,
    positions: readonly string[]
  ): Generator<CompositeInstanceRef, CompositeExpansionIssue | null, Resolution> {
    const nodeId = positions[0]
    const keyed = compositeVersionKey(manifest.capabilityId, manifest.version)
    const at = positions.length ? `graph.nodes.${positions.join('.graph.nodes.')}` : 'dependencies'
    const location = nodeId ? { nodeId } : {}
    if (chain.has(manifest.capabilityId)) return recursive(manifest, positions)
    if (
      (positions.length > 0 || chain.size > 0) &&
      !options.allowNestedManualGate &&
      (manifest.executionPolicy?.requiresManualGate || hasCompositeManualGate(manifest.graph))
    )
      return {
        code: 'NESTED_MANUAL_GATE_UNSUPPORTED',
        phase: 'input',
        path: at,
        ...location,
        message: `暂不支持嵌套包含人工门的节点流（${keyed}）；请将人工任务放到最外层节点流`
      }
    const frame: Frame =
      positions.length === 0
        ? total
        : {
            key: keyed,
            budget: resolveCompositeBudget(manifest.executionPolicy),
            nodes: 0,
            edges: 0,
            depth: 0
          }
    frames.push(frame)
    for (const [i, ancestor] of frames.entries()) {
      ancestor.nodes += manifest.graph.nodes.length
      ancestor.edges += manifest.graph.edges.length
      ancestor.depth = Math.max(ancestor.depth, frames.length - i)
      const { maxDepth, maxExpandedNodes, maxExpandedEdges } = ancestor.budget
      const field =
        ancestor.depth > maxDepth
          ? 'maxDepth'
          : ancestor.nodes > maxExpandedNodes
            ? 'maxExpandedNodes'
            : ancestor.edges > maxExpandedEdges
              ? 'maxExpandedEdges'
              : undefined
      if (field) {
        const dimension =
          field === 'maxDepth'
            ? '嵌套深度'
            : field === 'maxExpandedNodes'
              ? '展开节点数'
              : '展开连线数'
        return {
          code: field === 'maxDepth' ? 'DEPTH_EXCEEDED' : 'EXPANSION_BUDGET_EXCEEDED',
          phase: 'runtime',
          path: `executionPolicy.${field}`,
          ...location,
          message: `节点流${dimension}超过上限 ${ancestor.budget[field]}（${ancestor.key}）`
        }
      }
    }

    chain.add(manifest.capabilityId)
    for (const node of manifest.graph.nodes) {
      if (node.nodeType !== 'composite') continue
      const nextPositions = [...positions, node.id]
      const config = node.config ?? ''
      if (!configs.has(config)) configs.set(config, invocationOf(config))
      const call = configs.get(config)
      const referencePath = `graph.nodes.${nextPositions.join('.graph.nodes.')}.config`
      const unresolved = (detail: string): CompositeExpansionIssue => ({
        code: 'COMPOSITE_REF_NOT_RESOLVED',
        phase: 'input',
        path: referencePath,
        nodeId: nextPositions[0],
        message: referencePath + '：' + detail
      })
      if (!call) return unresolved('内部组合节点固定版本配置缺失或无效')

      const identity = call.kind === 'inline' ? call.manifest : call.ref
      if (chain.has(identity.capabilityId)) return recursive(identity, nextPositions)
      let child: CompositeManifest
      if (call.kind === 'inline') {
        child = call.manifest
        if (positions.length === 0 && options.verifyEmbeddedVersion) {
          const record = yield* resolveVersion({
            capabilityId: child.capabilityId,
            version: child.version
          })
          if (
            record !== undefined &&
            (!record || canonicalCompositeJson(record.manifest) !== canonicalCompositeJson(child))
          )
            return unresolved(
              `内部组合节点内嵌快照与发布版本不一致：${compositeVersionKey(child.capabilityId, child.version)}`
            )
        }
      } else {
        const { ref } = call
        const resolved = yield* resolveVersion(ref)
        if (resolved === undefined && options.allowUnresolved) continue
        if (
          !resolved ||
          resolved.manifest.capabilityId !== ref.capabilityId ||
          resolved.manifest.version !== ref.version ||
          (ref.contentHash !== undefined &&
            resolved.contentHash !== undefined &&
            resolved.contentHash !== ref.contentHash) ||
          (ref.contentHash !== undefined &&
            resolved.contentHash === undefined &&
            !options.allowUnresolved)
        )
          return unresolved(
            `内部组合节点固定版本引用无法解析：${compositeVersionKey(ref.capabilityId, ref.version)}`
          )
        child = resolved.manifest
      }

      if (positions.length === 0) direct.set(node.id, child)
      const problem = yield* visit(child, nextPositions)
      if (problem) return problem
    }
    chain.delete(manifest.capabilityId)
    frames.pop()
    return null
  }

  const issue = yield* visit(root, [])
  return issue
    ? { ok: false, issue }
    : {
        ok: true,
        totals: { depth: total.depth, nodes: total.nodes, edges: total.edges },
        direct,
        versions
      }
}

export function validateCompositeExpansion(
  root: CompositeManifest,
  resolve: (ref: CompositeInstanceRef) => Resolution,
  options: ExpansionOptions = {}
): WalkResult {
  const iterator = walk(root, options)
  let next = iterator.next()
  while (!next.done) next = iterator.next(resolve(next.value))
  return next.value
}

export async function preflightCompositeExpansion(
  root: CompositeManifest,
  resolve: (ref: CompositeInstanceRef) => Promise<Resolution>,
  options: ExpansionOptions = {}
): Promise<WalkResult> {
  const iterator = walk(root, options)
  let next = iterator.next()
  while (!next.done) next = iterator.next(await resolve(next.value))
  return next.value
}
