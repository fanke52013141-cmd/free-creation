// @vitest-environment jsdom
// Public acceptance: LocalAccessService + registered Electron handlers + real SQLite
// + renderer/tldraw. Only the Electron channel and provider directory are substituted.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IPC } from '../src/shared/contracts'
import type { AccessResponse } from '../src/shared/agent-access/registry'
import type { NodeValue } from '../src/shared/engine/values'
import type { CanvasEdge, CanvasNode, PortDecl } from '../src/shared/types'
import { nodeContract } from '../src/shared/agent-access/node-contracts'
import { getCompositeRun } from '../src/main/store/composite-run.repo'
import { closeDb, getDb } from '../src/main/store/db'
import { LocalAccessService } from '../src/main/agent-access/service'
import { registerCompositeIpc } from '../src/main/ipc/composite.ipc'
import { parseOpsCallArgs } from '../src/local-agent/mcp-profile'
import { buildCompositeManifestFromEditor } from '@renderer/composite/editor-manifest'
import { buildCompositeManifestFromGraph } from '@renderer/composite/build-manifest'
import { handleHeadlessCompositeExecute } from '@renderer/composite/headless-execute'
import { compositeManifestPorts, verifyCompositeSnapshotTree } from '../src/shared/composite/node-snapshot'
import { planCompositeUnpack } from '../src/shared/composite/unpack'
import type { CompositeManifest } from '../src/shared/composite/manifest'
import { bindSaveCoordinator, installWindowApi, resetEnginePhase, stubProviders } from './helpers/flowHarness'
import { registerAllNodeTypes } from './helpers/registerNodes'

const ipc = vi.hoisted(() => new Map<string, (event: object, input: unknown) => unknown>())
vi.mock('electron', () => ({ app: { on: () => {} }, ipcMain: { handle: (ch, fn) => ipc.set(ch, fn) } }))

const openJson = { id: 'json.any', version: 1 }
const shots = { id: 'storyboard.shots', version: 1 }
const SEP = '\n$$$\n'
const backup = process.env.CANVAS_DATA_DIR
let dir: string
let app: LocalAccessService
let restore: () => void
let jobs: Promise<void>[]
let launches: number
const callIpc = (name: keyof typeof IPC.composite, input: unknown): Promise<any> =>
  Promise.resolve(ipc.get(IPC.composite[name])!({}, input))

beforeAll(() => {
  registerCompositeIpc()
  registerAllNodeTypes()
  bindSaveCoordinator()
})
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'canvas-composite-boundary-'))
  process.env.CANVAS_DATA_DIR = dir
  resetEnginePhase()
  jobs = []
  launches = 0
  const acknowledgements = new Map<string, (reply: { ok: boolean; graphVersion?: number }) => void>()
  restore = installWindowApi({
    gateway: { listProviders: async () => ({ ok: true, data: stubProviders() }), onEvent: () => () => {} },
    composite: Object.fromEntries(Object.keys(IPC.composite).map((key) => [
      key, (input: unknown) => callIpc(key as keyof typeof IPC.composite, input)
    ])),
    replyLocalAgentDesktop(reply: { requestId: string; ok: boolean; graphVersion?: number }) {
      const ack = acknowledgements.get(reply.requestId)
      acknowledgements.delete(reply.requestId)
      ack?.(reply)
    }
  })
  app = new LocalAccessService({
    instanceId: 'composite-boundary',
    appVersion: 'test',
    exportDirectory: join(dir, 'exports'),
    activeProjectId: () => null,
    desktop: {
      probeWorkbench: async () => true,
      async run(request) {
        expect(request.action).toBe('execute-composite-headless')
        const requestId = randomUUID()
        const ack = new Promise<{ ok: boolean; graphVersion?: number }>((resolve) => acknowledgements.set(requestId, resolve))
        launches++
        jobs.push(handleHeadlessCompositeExecute({ ...request, requestId, expiresAt: Date.now() + 5000 }))
        const accepted = await ack
        expect(accepted.ok).toBe(true)
        return { graphVersion: accepted.graphVersion ?? 0 }
      }
    }
  })
})
afterEach(async () => {
  await Promise.allSettled(jobs)
  restore()
  closeDb()
  if (backup === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = backup
  rmSync(dir, { recursive: true, force: true })
})

async function call(id: string, input: unknown, clientId = 'cli'): Promise<AccessResponse> {
  const args = { input, requestId: randomUUID(), idempotencyKey: Date.now() + ':' + randomUUID() }
  if (clientId === 'mcp') {
    const parsed = parseOpsCallArgs({ operationId: id, ...args })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw Error('MCP dispatch rejected')
    return app.dispatch({ apiVersion: 1, operationVersion: 1, operationId: parsed.operationId,
      expectedDataStoreId: app.dataStoreId, clientId, ...parsed.args })
  }
  return app.dispatch({ apiVersion: 1, operationVersion: 1, operationId: id,
    expectedDataStoreId: app.dataStoreId, clientId, ...args })
}

async function success(id: string, input: unknown, clientId?: string): Promise<any> {
  const result = await call(id, input, clientId)
  expect(result.status, JSON.stringify(result.error)).toBe('completed')
  return result.data
}

const textValue = (text: string): NodeValue => ({ kind: 'text', text })
const jsonValue = (data: unknown): NodeValue => ({ kind: 'json', data })

async function run(capabilityId: string, inputs: Array<{ portId: string; value: NodeValue }>) {
  const { runId } = await success('composite.execute', { capabilityId, confirmCost: true, inputs }, 'mcp')
  await Promise.all(jobs)
  const result = await success('composite.execute.wait', { runId, timeoutMs: 100 })
  return { result, ledger: getCompositeRun(runId)! }
}

function node(id: string, type: 'json' | 'text' | 'image' | 'image-gen' = 'text', text = ''): CanvasNode {
  const spec = nodeContract(type)!
  const ports = [...spec.ports.in, ...spec.ports.out].map(({ schema, ...port }) => {
    const [id, version] = schema?.split('@') ?? []
    return { ...port, name: port.name ?? port.id, description: port.description ?? port.id,
      ...(id ? { schema: { id, version: Number(version) } } : {}) }
  }) as PortDecl[]
  return {
    id, type, title: id, contractVersion: spec.contractVersion, ...spec.defaultSize, x: 0, y: 0,
    params: {}, ports, content: text ? { kind: 'text', text } : { kind: 'empty' },
    meta: { source: 'input', createdAt: 0 }, exec: { status: 'idle' }
  }
}

function build(id: string, nodes: CanvasNode[], edges: CanvasEdge[] = [], selectedNodeIds = nodes.map((n) => n.id)) {
  return buildCompositeManifestFromGraph({ capabilityId: id, version: '1.0', name: id,
    nodes, edges, selectedNodeIds })
}
function manifest(id: string): CompositeManifest {
  const built = build(id, [node('shape:json', 'json')])
  if (!built.ok) throw Error('Unable to build JSON flow')
  built.manifest.inputs = [{ id: 'x', label: '输入', type: 'json', schemaRef: openJson, required: true,
    cardinality: 'one', targets: [{ nodeId: 'n1', portId: 'in-json' }] }]
  built.manifest.outputs[0]!.id = 'y'
  return built.manifest
}

const edge = (a: string, b: string, connectOrder: number): CanvasEdge => ({
  id: 'shape:edge-' + a + '-' + b, from: { nodeId: a, portId: 'out-text' },
  to: { nodeId: b, portId: 'in-text' }, connectOrder
})

describe('节点流公开契约', () => {
  it('in-json 不把任何单个合法 JSON 字符串二次解析，并保留其他标量与数组', async () => {
    await success('composite.publish', { manifest: manifest('lossless-json') })
    for (const data of ['hello', 'true', '0', '[1,2]', '{"id":"A"}', '12e3', null, [1, 2], false]) {
      const { result } = await run('lossless-json', [{ portId: 'in-x', value: jsonValue(data) }])
      expect(result.outputs['out-y']).toEqual(jsonValue(data))
    }
  })

  it('验证失败在正确阶段停止，支持读回公开/内部端口而不保存错误输出', async () => {
    const input = manifest('input-schema')
    input.inputs[0]!.schemaRef = shots
    expect((await callIpc('publish', { manifest: input })).ok).toBe(true)
    const wrong = await run(input.capabilityId, [{ portId: 'in-x', value: jsonValue({ shots: 'invalid' }) }])
    expect(wrong.result.failure).toEqual({ code: 'INPUT_VALUE_INVALID', phase: 'input', publicPortId: 'x' })
    expect(wrong.ledger.steps).toHaveLength(0)
    expect((await callIpc('runGet', wrong.result.runId)).data.run.failurePublicPortId).toBe('x')
    const inputOk = await run(input.capabilityId, [{ portId: 'in-x', value: jsonValue({ shots: [] }) }])
    expect(inputOk.result.outputs['out-y']).toEqual(jsonValue({ shots: [] }))

    const output = manifest('output-schema')
    output.outputs[0]!.schemaRef = shots
    await success('composite.publish', { manifest: output }, 'mcp')
    const bad = await run(output.capabilityId, [{ portId: 'in-x', value: jsonValue({ shots: 'invalid' }) }])
    expect(bad.result.failure).toEqual({
      code: 'OUTPUT_VALUE_INVALID', phase: 'output', publicPortId: 'y', nodeId: 'n1', portId: 'out-json'
    })
    expect(bad.result.outputs).toBeUndefined()
    expect(bad.ledger.run.status).toBe('failed')
    expect(bad.ledger.run.outputValues).toBeNull()
    const result = await success('composite.run.get', { runId: bad.result.runId }, 'mcp')
    expect(result.run).toMatchObject({ failurePublicPortId: 'y', failureNodeId: 'n1', failurePortId: 'out-json' })
  })

  it('裸端口拒绝，合法默认值与规范键行为不变；不允许假版本与未注册内容发布', async () => {
    const m = manifest('default-json')
    m.inputs[0]!.defaultValue = 'DEFAULT'
    await success('composite.publish', { manifest: m })
    const bare = await run(m.capabilityId, [{ portId: 'x', value: jsonValue('EXPLICIT') }])
    expect(bare.result.failure).toEqual({ code: 'INPUT_PORT_UNKNOWN', phase: 'input', publicPortId: 'x' })
    expect(bare.ledger.steps).toHaveLength(0)
    expect((await run(m.capabilityId, [])).result.outputs['out-y']).toEqual(jsonValue('DEFAULT'))
    expect((await run(m.capabilityId, [{ portId: 'in-x', value: jsonValue('EXPLICIT') }]))
      .result.outputs['out-y']).toEqual(jsonValue('EXPLICIT'))
    const defects: Array<(m: CompositeManifest) => void> = [
      (m) => { m.inputs[0]!.schemaRef = { id: 'unknown.schema', version: 1 } },
      (m) => { m.outputs[0]!.schemaRef = undefined },
      (m) => { m.inputs[0]!.defaultValue = { shots: false }; m.inputs[0]!.schemaRef = shots },
      (m) => { m.outputs[0]!.defaultValue = 123 },
      (m) => { m.graph.nodes[0]!.contractVersion = 999; m.dependencies![0]!.contractVersion = 999 },
      (m) => { m.graph.nodes[0]!.ports!.find((p) => p.id === 'out-json')!.schemaRef = shots }
    ]
    for (const [i, defect] of defects.entries()) {
      const changed = manifest('bad-' + i); defect(changed)
      const gui = await callIpc('validate', { manifest: changed })
      expect(gui.data).toEqual(await success('composite.validate', { manifest: changed }))
      expect(gui.data.ok).toBe(false)
      expect((await callIpc('publish', { manifest: changed })).error.code).toBe('PUBLISH_INVALID')
      expect((await call('composite.publish', { manifest: changed }, 'mcp')).error?.code).toBe('PUBLISH_INVALID')
    }
    expect(launches).toBe(3)
  })

  it('已冻结的深层节点契约错误能定位到根图实例，不扫描不参加执行的版本', () => {
    const deep = manifest('deep')
    deep.inputs = []
    deep.graph.nodes[0]!.contractVersion = 999
    const nestedNode = (id: string, child: CompositeManifest, wrapped: boolean) => {
      const ref = { capabilityId: child.capabilityId, version: child.version }
      const ports = compositeManifestPorts(child)
      return { ...child.graph.nodes[0]!, id, nodeType: 'composite', contractVersion: 1,
        ports: [...ports.in, ...ports.out].map(({ schema, description: _description, ...port }) =>
          ({ ...port, ...(schema ? { schemaRef: schema } : {}) })),
        config: JSON.stringify(wrapped ? { ref } : ref) }
    }
    const middle = manifest('middle')
    middle.inputs = []
    middle.graph.nodes[0] = nestedNode('middle-child', deep, true)
    middle.outputs[0]!.source = { nodeId: 'middle-child', portId: 'out-y' }
    const root = manifest('root')
    root.graph.nodes.push(nestedNode('root-child', middle, false))
    expect(verifyCompositeSnapshotTree(root, (id) => id === 'middle' ? middle : id === 'deep' ? deep : null))
      .toMatchObject({ nodeId: 'root-child', code: 'NODE_CONTRACT_VERSION_UNAVAILABLE' })
  })

  it('缺固定版本在大量发布项下仍是 CAPABILITY_UNKNOWN，非存储异常', async () => {
    for (let i = 0; i < 20; i++) await success('composite.publish', { manifest: manifest('bound-' + i) })
    const graph = { schemaVersion: 1, graphId: 'missing', name: '缺失', goal: '核对',
      nodes: ['a', 'b'].map((nodeId) => ({ nodeId, title: nodeId, kind: 'capability',
        participation: 'autonomous', capabilityRef: { kind: 'composite', id: 'bound-0', version: '9.0' },
        goal: '整理', completion: '文本' })), entry: 'a', exits: ['b'],
      edges: [{ from: { nodeId: 'a', portId: 'out-y' }, to: { nodeId: 'b', portId: 'in-x' } }] }
    for (const id of ['flowGraph.validate', 'flowGraph.compile']) {
      const response = await success(id, { graph }, 'mcp')
      expect(response.ok).toBe(false)
      expect(response.errors[0]).toMatchObject({ nodeId: 'a', code: 'CAPABILITY_UNKNOWN' })
      expect(response.errors[0].message.length).toBeLessThanOrEqual(512)
    }
    expect(getDb().pragma('integrity_check', { simple: true })).toBe('ok')
  })
})

describe('封装扇入的顺序和广播身份', () => {
  it.each([false, true])('跨界一端两包、剥离源接两端，外部在前=%s；发布、编辑重开、拆分保序', async (outsideFirst) => {
    const s = node('shape:s'), x = node('shape:x', 'text', 'FIRST'), y = node('shape:y', 'text', 'SECOND')
    const a = node('shape:a', 'text', 'A'), b = node('shape:b', 'text', 'B')
    const positions = outsideFirst ? [3, 1, 2] : [1, 2, 3]
    const built = build('mixed', [s, x, y, a, b], [
      edge(s.id, a.id, positions[0]!), edge(x.id, a.id, positions[1]!),
      edge(y.id, a.id, positions[2]!), edge(s.id, b.id, 1)
    ], [s.id, a.id, b.id])
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.warnings.join('')).toContain('文本输入中继')
    const draft = await callIpc('draftSave', { manifest: built.manifest, expectedRevision: 0 })
    expect(draft.ok).toBe(true)
    const record = await success('composite.publish', { manifest: built.manifest, expectedRevision: draft.data.revision }, 'mcp')
    const saved = (await callIpc('versionGet', record)).data.manifest as CompositeManifest
    const ext = saved.inputs.find((p) => p.targets[0]?.nodeId === 'n2')!
    expect(ext.targets[0]!.afterInternal).toBe(outsideFirst ? 0 : 1)
    const inputs = [{ portId: 'in-n1', value: textValue('S') },
      { portId: 'in-' + ext.id, value: textValue('FIRST') }, { portId: 'in-' + ext.id, value: textValue('SECOND') }]
    function check(output: Record<string, NodeValue>): void {
      const value = (id: string): NodeValue => output['out-' + saved.outputs.find((p) => p.source.nodeId === id)!.id]
      expect(value('n2')).toEqual(textValue((outsideFirst ? ['FIRST', 'SECOND', 'S', 'A'] : ['S', 'FIRST', 'SECOND', 'A']).join(SEP)))
      expect(value('n3')).toEqual(textValue('S' + SEP + 'B'))
    }
    check((await run(saved.capabilityId, inputs)).result.outputs)
    const editorNodes = saved.graph.nodes.map((n) => node('shape:' + n.id, 'text', n.text))
    const rebuilt = buildCompositeManifestFromEditor({ manifest: saved, nodes: editorNodes,
      edges: saved.graph.edges.map((e, i) => ({
        ...e, id: 'shape:edge-' + i, from: { ...e.from, nodeId: 'shape:' + e.from.nodeId },
        to: { ...e.to, nodeId: 'shape:' + e.to.nodeId }, connectOrder: e.order
      })),
      internalIdByShapeId: new Map(saved.graph.nodes.map((n) => ['shape:' + n.id, n.id])),
      nextInternalId: () => 'unused', explicitInputs: saved.inputs
    })
    expect(rebuilt.issues).toEqual([])
    expect(rebuilt.manifest.inputs).toEqual(saved.inputs)

    const ports = compositeManifestPorts(saved)
    const instance = { ...node('shape:instance'), type: 'composite' as const, contractVersion: 1,
      ports: [...ports.in, ...ports.out] }
    const unpacked = planCompositeUnpack({ nodes: [{ ...s, content: { kind: 'text', text: 'S' } }, x, y, instance],
      groups: [], edges: [
        { ...edge(s.id, instance.id, 1), to: { nodeId: instance.id, portId: 'in-n1' } },
        { ...edge(x.id, instance.id, 7), to: { nodeId: instance.id, portId: 'in-' + ext.id } },
        { ...edge(y.id, instance.id, 8), to: { nodeId: instance.id, portId: 'in-' + ext.id } }
      ] }, [{ node: instance, manifest: saved }], {
        nextId: randomUUID, now: 0, resolvePorts: () => ({ type: 'text', version: 3, ports: s.ports })
      })
    const receiver = unpacked.replacements.get(instance.id)!.find((item) => item.title === a.id)!
    const relay = unpacked.replacements.get(instance.id)!.find((item) => item.title === s.id)!
    const order = unpacked.edges.filter((e) => e.to.nodeId === receiver.id)
      .sort((l, r) => l.connectOrder! - r.connectOrder!).map((e) => e.from.nodeId)
    expect(order).toEqual(outsideFirst ? [x.id, y.id, relay.id] : [relay.id, x.id, y.id])
  })

  it('固定来源穿插两路外部输入时拒绝封装，而不是调换或丢弃一条线', () => {
    const s = node('shape:s', 'text', 'FIXED'), x = node('shape:x', 'text', 'FIRST')
    const y = node('shape:y', 'text', 'LAST'), a = node('shape:a', 'text', 'A')
    const built = build('interleaved', [s, x, y, a], [
      edge(x.id, a.id, 1), edge(s.id, a.id, 2), edge(y.id, a.id, 3)
    ], [s.id, a.id])
    expect(built.ok).toBe(false)
    if (!built.ok) expect(built.issues[0]?.message).toContain('交错')
  })
})
