import { describe, expect, it, vi } from 'vitest'
import { COMPOSITE_BUDGET_DEFAULTS, resolveCompositeBudget } from '../src/shared/composite/budget'
import {
  preflightCompositeExpansion,
  validateCompositeExpansion,
  type CompositeExpansionVersion
} from '../src/shared/composite/expansion'
import {
  compositeContentHash,
  type CompositeManifest,
  type CompositeGraphNode
} from '../src/shared/composite/manifest'
import { validateCompositePublication } from '../src/shared/composite/validate'

const textNode = (id: string): CompositeGraphNode => ({
  id,
  nodeType: 'text',
  contractVersion: 3,
  title: '固定文案',
  dx: 0,
  dy: 0,
  w: 340,
  h: 300,
  text: 'fixture',
  ports: [
    { id: 'in-text', name: '文字', dir: 'in', type: 'text', required: false, cardinality: 'many' },
    { id: 'out-text', name: '文字', dir: 'out', type: 'text', required: true, cardinality: 'one' }
  ]
})

function leaf(count = 1, policy?: CompositeManifest['executionPolicy']): CompositeManifest {
  return {
    schemaVersion: 1,
    runtimeVersion: 2,
    capabilityId: 'leaf',
    version: '1.0',
    name: '测量',
    inputs: [],
    outputs: [
      {
        id: 'text',
        label: '文字',
        type: 'text',
        required: true,
        cardinality: 'one',
        source: { nodeId: 'n0', portId: 'out-text' }
      }
    ],
    graph: { nodes: Array.from({ length: count }, (_, i) => textNode('n' + i)), edges: [] },
    dependencies: [{ kind: 'node', id: 'text', contractVersion: 3 }],
    ...(policy ? { executionPolicy: policy } : {})
  }
}

const edge = (from: string, to: string, portId = 'out-text') => ({
  from: { nodeId: from, portId },
  to: { nodeId: to, portId: 'in-text' }
})

async function caller(callee: CompositeManifest, count: number) {
  const child = { manifest: callee, contentHash: await compositeContentHash(callee) }
  const ref = {
    capabilityId: callee.capabilityId,
    version: callee.version,
    contentHash: child.contentHash
  }
  const root: CompositeManifest = {
    ...leaf(),
    capabilityId: 'caller',
    dependencies: [
      { kind: 'node', id: 'composite', contractVersion: 1 },
      { kind: 'capability', id: callee.capabilityId, version: callee.version }
    ],
    outputs: [
      {
        ...leaf().outputs[0],
        source: { nodeId: 'c0', portId: 'out-text' }
      }
    ],
    graph: {
      nodes: Array.from({ length: count }, (_, i): CompositeGraphNode => ({
        ...textNode('c' + i),
        nodeType: 'composite',
        contractVersion: 1,
        config: JSON.stringify({ ref }),
        ports: textNode('fixture').ports!.filter((p) => p.dir === 'out')
      })),
      edges: []
    }
  }
  return { child, root }
}

const store =
  (...versions: CompositeExpansionVersion[]) =>
  (capabilityId: string, version: string) =>
    versions.find(
      ({ manifest }) => manifest.capabilityId === capabilityId && manifest.version === version
    ) ?? null

describe('BL-08 / NF-10.2 · 发布校验与执行准入共用展开预算', () => {
  it('声明缺省与显式覆盖', () => {
    expect(COMPOSITE_BUDGET_DEFAULTS).toEqual({
      maxDepth: 8,
      maxExpandedNodes: 200,
      maxExpandedEdges: 1500
    })
    expect(resolveCompositeBudget(undefined)).toEqual(COMPOSITE_BUDGET_DEFAULTS)
    expect(resolveCompositeBudget({ maxDepth: 2 }).maxDepth).toBe(2)
  })

  it('显式 40 节点额度恰好通过；仅增加一节点即拒绝', async () => {
    const { child, root } = await caller(leaf(19), 2)
    root.executionPolicy = { maxExpandedNodes: 40 }
    const getCapabilityVersion = store(child)
    expect(validateCompositePublication(root, { getCapabilityVersion }).ok).toBe(true)
    expect(await preflightCompositeExpansion(root, async () => child)).toMatchObject({
      ok: true,
      totals: { nodes: 40 }
    })
    root.graph.nodes.push(textNode('overflow'))
    root.dependencies!.push({ kind: 'node', id: 'text', contractVersion: 3 })
    expect(validateCompositePublication(root, { getCapabilityVersion }).issues).toContainEqual(
      expect.objectContaining({ code: 'BUDGET_EXCEEDED', path: 'executionPolicy.maxExpandedNodes' })
    )
    expect(await preflightCompositeExpansion(root, async () => child)).toMatchObject({
      ok: false,
      issue: { code: 'EXPANSION_BUDGET_EXCEEDED' }
    })
  })

  it('默认节点数恰好 200，多个固定调用计全且只读取一个定义；201 拒绝', async () => {
    const { child, root } = await caller(leaf(49), 4)
    const getCapabilityVersion = vi.fn(store(child))
    expect(validateCompositePublication(root, { getCapabilityVersion })).toEqual({
      ok: true,
      issues: []
    })
    expect(getCapabilityVersion).toHaveBeenCalledTimes(1)
    const resolve = async () => child
    expect(await preflightCompositeExpansion(root, resolve)).toMatchObject({
      ok: true,
      totals: { depth: 2, nodes: 200 }
    })
    root.graph.nodes.push(textNode('overflow'))
    root.dependencies!.push({ kind: 'node', id: 'text', contractVersion: 3 })
    expect(validateCompositePublication(root, { getCapabilityVersion }).issues).toContainEqual(
      expect.objectContaining({ code: 'BUDGET_EXCEEDED', path: 'executionPolicy.maxExpandedNodes' })
    )
    expect(await preflightCompositeExpansion(root, resolve)).toMatchObject({
      ok: false,
      issue: { code: 'EXPANSION_BUDGET_EXCEEDED', path: 'executionPolicy.maxExpandedNodes' }
    })
  })

  it('默认连线恰好 1500，嵌套重复实例计真边而非依赖条目；1501 拒绝', async () => {
    const dense = leaf(40)
    dense.graph.edges = Array.from({ length: 15 }, (_, i) =>
      Array.from({ length: 25 }, (_, j) => edge('n' + i, 'n' + (j + 15)))
    ).flat()
    const { child, root } = await caller(dense, 4)
    const getCapabilityVersion = store(child)
    expect(validateCompositePublication(root, { getCapabilityVersion }).ok).toBe(true)
    expect(await preflightCompositeExpansion(root, async () => child)).toMatchObject({
      ok: true,
      totals: { depth: 2, nodes: 164, edges: 1500 }
    })
    root.graph.nodes.push(textNode('terminal'))
    root.dependencies!.push({ kind: 'node', id: 'text', contractVersion: 3 })
    root.graph.edges.push(edge('c0', 'terminal'))
    expect(validateCompositePublication(root, { getCapabilityVersion }).issues).toContainEqual(
      expect.objectContaining({ code: 'BUDGET_EXCEEDED', path: 'executionPolicy.maxExpandedEdges' })
    )
    expect(await preflightCompositeExpansion(root, async () => child)).toMatchObject({
      ok: false,
      issue: { code: 'EXPANSION_BUDGET_EXCEEDED', path: 'executionPolicy.maxExpandedEdges' }
    })
  })

  it('同一版本第二实例的摘要需要单独校验，不得因定义命中缓存放行', async () => {
    const { child, root } = await caller(leaf(), 2)
    const config = JSON.parse(root.graph.nodes[1].config!)
    config.ref.contentHash = '0'.repeat(64)
    root.graph.nodes[1].config = JSON.stringify(config)
    const resolve = vi.fn(store(child))
    expect(
      validateCompositePublication(root, { getCapabilityVersion: resolve }).issues
    ).toContainEqual(
      expect.objectContaining({ code: 'COMPOSITE_REF_NOT_RESOLVED', path: 'graph.nodes.c1.config' })
    )
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(await preflightCompositeExpansion(root, async () => child)).toMatchObject({
      ok: false,
      issue: { code: 'COMPOSITE_REF_NOT_RESOLVED', nodeId: 'c1' }
    })
  })

  it('旧扁平引用兼容；错误版本或不完整配置在准入阶段拒绝', async () => {
    const { child, root } = await caller(leaf(), 1)
    const getCapabilityVersion = vi.fn(store(child))
    root.graph.nodes[0].config = JSON.stringify({ capabilityId: 'leaf', version: '1.0' })
    expect(validateCompositePublication(root, { getCapabilityVersion }).ok).toBe(true)
    root.graph.nodes[0].config = JSON.stringify({ ref: { capabilityId: 'leaf' } })
    expect(validateCompositePublication(root, { getCapabilityVersion }).issues).toContainEqual(
      expect.objectContaining({ code: 'COMPOSITE_REF_NOT_RESOLVED', path: 'graph.nodes.c0.config' })
    )
    root.graph.nodes[0].config = JSON.stringify({ ref: { capabilityId: 'leaf', version: '2.0' } })
    // 连错误读取源声称找到了数据也不允许身份串版。
    expect(validateCompositeExpansion(root, () => child)).toMatchObject({
      ok: false,
      issue: { code: 'COMPOSITE_REF_NOT_RESOLVED', nodeId: 'c0' }
    })
  })

  it('发布新根内嵌快照要与固定库版本相同，运行历史正文不被替换', async () => {
    const { child, root } = await caller(leaf(), 1)
    const getCapabilityVersion = store(child)
    root.graph.nodes[0].config = JSON.stringify({ manifest: child.manifest })
    expect(validateCompositePublication(root, { getCapabilityVersion }).ok).toBe(true)
    const inline = leaf()
    inline.graph.nodes[0].text = '历史内容'
    root.graph.nodes[0].config = JSON.stringify({ manifest: inline })
    expect(validateCompositePublication(root, { getCapabilityVersion }).issues).toContainEqual(
      expect.objectContaining({ code: 'COMPOSITE_REF_NOT_RESOLVED', path: 'graph.nodes.c0.config' })
    )
    const resolve = vi.fn(async () => null)
    const admitted = await preflightCompositeExpansion(root, resolve)
    expect(admitted.ok && admitted.direct.get('c0')?.graph.nodes[0].text).toBe('历史内容')
    expect(resolve).not.toHaveBeenCalled()
  })
})
