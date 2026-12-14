// @vitest-environment jsdom
import { describe, expect, it, beforeAll } from 'vitest'
import type { Editor } from 'tldraw'
import type { CanvasNode, PortDecl } from '../src/shared/types'
import type { CompositeManifest } from '../src/shared/composite/manifest'
import { HUMAN_TASK_FLOW_PORTS } from '../src/shared/agent-flow/video-adapter'
import { projectCompositeOutputs } from '../src/shared/composite/outputs'
import { planCompositeInstanceBinding } from '../src/shared/composite/instance-binding'
import { buildCompositeManifestFromGraph } from '../src/renderer/src/composite/build-manifest'
import { buildCompositeManifestFromEditor } from '../src/renderer/src/composite/editor-manifest'
import { buildRunIndex, filterRunIndex } from '../src/renderer/src/engine/run-index'
import { deriveHumanInbox } from '../src/shared/agent-flow/human-inbox'
import { planGraphPatch } from '../src/renderer/src/canvas/graph-patch'
import { registerAllNodeTypes } from './helpers/registerNodes'

beforeAll(() => registerAllNodeTypes())

const cap = 'flow-fixture'
const oldHash = 'a'.repeat(64)
const nextHash = 'b'.repeat(64)
const port = (id: string, type: PortDecl['type']): PortDecl => ({
  id,
  type,
  name: id,
  dir: 'out',
  required: true,
  cardinality: 'one'
})
function card(type: CanvasNode['type'], ports: PortDecl[], config = ''): CanvasNode {
  return {
    id: 'shape:source',
    type,
    contractVersion: 1,
    title: type,
    x: 0,
    y: 0,
    w: 340,
    h: 300,
    ports,
    params: { config },
    content: { kind: 'text', text: '测试文本' },
    exec: { status: 'idle' },
    meta: {}
  }
}
function build(node: CanvasNode): CompositeManifest {
  const saved = buildCompositeManifestFromGraph({
    capabilityId: cap,
    name: '回归夹具',
    version: '1.0',
    nodes: [node],
    edges: [],
    selectedNodeIds: [node.id]
  })
  if (!saved.ok) throw new Error(JSON.stringify(saved.issues))
  return saved.manifest
}
function edited(node: CanvasNode, old: CompositeManifest): CompositeManifest {
  const value = buildCompositeManifestFromEditor({
    manifest: old,
    nodes: [node],
    edges: [],
    internalIdByShapeId: new Map([[node.id, 'n1']]),
    nextInternalId: () => 'unused'
  })
  expect(value.issues).toEqual([])
  return value.manifest
}
function instance() {
  const prev = build(card('text', [port('out-text', 'text')]))
  const next = { ...prev, version: '2.0' }
  const nodeRun = { runId: 'canvas-run-1', status: 'success', startedAt: 1, inputs: {} }
  const shape = {
    id: 'shape:fixture',
    type: 'node-card',
    x: 0,
    y: 0,
    index: 'a1',
    props: {
      nodeType: 'composite',
      title: '已运行实例',
      w: 340,
      h: 300,
      text: '',
      mediaId: '',
      mediaPath: '',
      mediaMime: '',
      exec: 'success',
      config: JSON.stringify({ capabilityId: cap, version: prev.version, contentHash: oldHash })
    },
    meta: {
      compositeManifest: prev,
      compositeRunId: 'ledger-1',
      nodeRun,
      nodeRunHistory: [nodeRun],
      nodeExtra: JSON.stringify({ 'out-n1-out-text': { kind: 'text', text: 'OLD' } })
    }
  }
  return { shape, prev, next, nodeRun }
}

describe('节点流 · GUI 与 Agent 使用同一个版本切换语义', () => {
  it('保留历史与连接、清当前结果，不把历史台账当新版输出；同一固定版本无副作用', () => {
    const { shape, prev, next, nodeRun } = instance()
    const sameVersion = planCompositeInstanceBinding(shape, prev, oldHash)
    expect(sameVersion.meta.nodeRun).toEqual(nodeRun)
    expect(projectCompositeOutputs({ props: shape.props, meta: shape.meta })).toHaveProperty(
      'out-n1-out-text'
    )
    const upgraded = planCompositeInstanceBinding(shape, next, nextHash)
    expect(upgraded.props.exec).toBe('idle')
    expect(upgraded.meta).toMatchObject({
      compositeResultStale: true,
      compositeRunId: '',
      nodeRun: null,
      nodeRunHistory: [nodeRun]
    })
    expect(
      projectCompositeOutputs({
        props: { ...shape.props, ...upgraded.props },
        meta: { ...shape.meta, ...upgraded.meta }
      })
    ).toEqual({})
  })

  it('可达的 Agent canvas graph.patch 分支原子更新版本和当前状态，正在等人/排队不能改绑', () => {
    const { shape, next, nodeRun } = instance()
    const updates: unknown[] = []
    const editor = {
      getCurrentPageShapes: () => [shape],
      getShape: () => shape,
      updateShape: (patch: unknown) => updates.push(patch)
    } as unknown as Editor
    const check = () =>
      planGraphPatch(
        editor,
        [
          {
            action: 'node.update',
            nodeId: shape.id,
            config: { capabilityId: cap, version: '2.0', contentHash: nextHash }
          }
        ],
        [],
        undefined,
        { [`node:${shape.id}`]: { manifest: next, contentHash: nextHash } }
      )
    const plan = check()
    expect(plan.ok).toBe(true)
    if (plan.ok) plan.plan.apply(editor)
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({
      id: shape.id,
      props: { exec: 'idle' },
      meta: { nodeRun: null, nodeRunHistory: [nodeRun], compositeResultStale: true }
    })
    shape.props.exec = 'queued'
    expect(check()).toMatchObject({ ok: false, issue: { code: 'RESOURCE_BUSY' } })
    shape.props.exec = 'idle'
    const meta: Record<string, unknown> = shape.meta
    meta.nodeRun = { ...nodeRun, status: 'skipped' }
    meta.compositeWaiting = { runId: 'ledger-1', stepKey: 'n1' }
    expect(check()).toMatchObject({ ok: false, issue: { code: 'RESOURCE_BUSY' } })
  })
})

describe('节点流 · 自动边界', () => {
  it.each(['text', 'json', 'image', 'video'] as const)(
    '按人工节点配置公开 %s，首次与编辑一致',
    (kind) => {
      const node = card(
        'human-task',
        HUMAN_TASK_FLOW_PORTS,
        JSON.stringify({ schemaVersion: 1, outputType: kind })
      )
      const initial = build(node)
      const revised = edited(node, initial)
      expect(initial.outputs).toHaveLength(1)
      expect(initial.outputs[0]?.source.portId).toBe(`out-${kind}`)
      expect(revised.outputs).toEqual(initial.outputs)
    }
  )

  it('将旧版错误的图片口更正为新版本文本口，未更写旧版本', () => {
    const node = card(
      'human-task',
      HUMAN_TASK_FLOW_PORTS,
      JSON.stringify({ schemaVersion: 1, outputType: 'text' })
    )
    const prev: CompositeManifest = build(node)
    const legacy = {
      ...prev,
      outputs: prev.outputs.map((output) => ({
        ...output,
        id: 'n1-out-image',
        type: 'image' as const,
        source: { nodeId: 'n1', portId: 'out-image' }
      }))
    }
    expect(edited(node, legacy).outputs.map((output) => output.id)).toEqual(['n1-out-text'])
    expect(legacy.outputs.map((output) => output.id)).toEqual(['n1-out-image'])
  })

  it('同有 image/any 时首选图片；只有处理器的 any 时必须保留可用出口', () => {
    const synthetic = card('image-gen', [port('out-value', 'any'), port('out-image', 'image')])
    const initial = build(synthetic)
    expect(initial.outputs.map((output) => output.type)).toEqual(['image'])
    expect(edited(synthetic, initial).outputs.map((output) => output.type)).toEqual(['image'])
    const processor = card('processor', [port('out-value', 'any')])
    expect(build(processor).outputs.map((output) => output.type)).toEqual(['any'])
  })
})

it('当前组合运行等待，不进入普通跳过筛选；仅已确认等待进入待办', () => {
  const { shape, nodeRun } = instance()
  const pending = {
    ...shape,
    meta: {
      ...shape.meta,
      nodeRun: { ...nodeRun, status: 'skipped' },
      compositeWaiting: { runId: 'ledger-1', stepKey: 'n2' }
    }
  }
  const entries = buildRunIndex([pending as never])
  const filters = { keyword: 'ledger-1' }
  expect(filterRunIndex(entries, { ...filters, status: 'waiting-input' })).toHaveLength(1)
  expect(filterRunIndex(entries, { ...filters, status: 'skipped' })).toEqual([])
  expect(deriveHumanInbox([pending])).toMatchObject([
    { nodeId: shape.id, reason: expect.stringContaining('n2') }
  ])
  expect(
    deriveHumanInbox([{ ...pending, meta: { ...pending.meta, compositeRunId: 'another-run' } }])
  ).toEqual([])
})
