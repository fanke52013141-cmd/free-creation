import { useSaveCoordinator } from '@renderer/stores/save-coordinator'
// @vitest-environment jsdom
// Public acceptance: LocalAccessService + registered Electron handlers + real SQLite
// + renderer/tldraw. Only the Electron channel and provider directory are substituted.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createCanvas } from '@napi-rs/canvas'
import { createProject,openProject,saveProject,saveProjectAsync,saveRecoveryCopySync } from '../src/main/store/projects.repo'
import { getMediaAsset, saveBufferAsset } from '../src/main/store/media.repo'
import { transformImageCrop } from '../src/main/media/image-transform'
import { runCompositeIsolated } from '@renderer/composite/run-composite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IPC } from '../src/shared/contracts'
import type { AccessResponse } from '../src/shared/agent-access/registry'
import type { NodeValue } from '../src/shared/engine/values'
import type { NodeValuePacket } from '../src/shared/engine/inputs'
import type { CanvasEdge, CanvasNode, PortDecl } from '../src/shared/types'
import { nodeContract } from '../src/shared/agent-access/node-contracts'
import { createCompositeRun,finishCompositeRun,getCompositeRun,recordCompositeRunStep,recordCompositeStepOutput,waitCompositeRun } from '../src/main/store/composite-run.repo'
import { openCompositeRunWait } from '../src/main/store/composite-run-wait.repo'
import { closeDb, getDb } from '../src/main/store/db'
import { applyCompositeUpgradeOp } from '../src/main/agent-access/graph-patch-ops'
import { createExternalRun, getExternalRun, reportExternalRun } from '../src/main/agent-access/runs'
import { LocalAccessService } from '../src/main/agent-access/service'
import { registerCompositeIpc } from '../src/main/ipc/composite.ipc'
import { parseOpsCallArgs } from '../src/local-agent/mcp-profile'
import { buildCompositeManifestFromEditor } from '@renderer/composite/editor-manifest'
import { buildCompositeManifestFromGraph } from '@renderer/composite/build-manifest'
import { handleHeadlessCompositeExecute } from '@renderer/composite/headless-execute'
import { compositeManifestPorts, verifyCompositeSnapshotTree } from '../src/shared/composite/node-snapshot'
import { planCompositeUnpack } from '../src/shared/composite/unpack'
import { compositeContentHash, type CompositeManifest } from '../src/shared/composite/manifest'
import { getVerifiedCompositeVersion,publishCompositeVersion } from '../src/main/store/composite.repo'
import { bindSaveCoordinator, fullModelCatalogApi, installWindowApi, makeChatGatewayApi, resetEnginePhase, stubProviders } from './helpers/flowHarness'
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

function node(id: string, type: 'json' | 'text' | 'image' | 'image-gen' | 'image-crop' | 'ai-process' = 'text', text = ''): CanvasNode {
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

it('O04 isolated failed JSON step never delivers the authored document, with adjacent valid input and restart controls', async () => {
  const m=manifest('document-failure-boundary')
  m.graph.nodes[0]!.text='{"kept":"B"}'
  m.inputs=[{id:'x',label:'输入文本',type:'text',required:true,cardinality:'one',targets:[{nodeId:'n1',portId:'in-text'}]}]
  const version=await success('composite.publish',{manifest:m})
  const good=await run(m.capabilityId,[{portId:'in-x',value:textValue('{"kept":"A"}')}])
  expect(good.result.outputs['out-y']).toEqual(jsonValue({kept:'A'}))
  const bad=await run(m.capabilityId,[{portId:'in-x',value:textValue('invalid JSON')}])
  expect(bad.result.outputs).toBeUndefined();expect(bad.ledger.run.outputValues).toBeNull()
  expect(bad.ledger.run.failurePhase).toBe('step')
  expect(bad.ledger.steps).toEqual(expect.arrayContaining([expect.objectContaining({status:'failed'})]))
  closeDb()
  expect(getCompositeRun(good.result.runId)?.run.status).toBe('completed')
  expect(getCompositeRun(bad.result.runId)?.run.outputValues).toBeNull()
  expect((await callIpc('versionGet',version)).data.manifest.graph.nodes[0].text).toBe('{"kept":"B"}')
})

describe('V2 fixed sources before isolated dispatch (real SQLite, local crop; simulated model)', () => {
  it('I01 I02 rejects optional and absent source without spending; owned image is cropped once, original untouched',async()=>{
    const built=build('foundation-crop-counter',[node('shape:crop','image-crop'),node('shape:ai','ai-process','independent fixture')])
    expect(built.ok).toBe(true)
    if(!built.ok) throw Error('invalid crop fixture')
    const m=built.manifest,crop=m.graph.nodes.find(n=>n.nodeType==='image-crop')!, ai=m.graph.nodes.find(n=>n.nodeType==='ai-process')!
    m.executionPolicy={...m.executionPolicy,maxConcurrency:2}
    m.inputs=[{id:'source',label:'原图',type:'image',required:false,cardinality:'one',targets:[{nodeId:crop.id,portId:'in-image'}]}]
    m.inputs.push({id:'prompt',label:'分支',type:'text',required:true,cardinality:'one',defaultValue:'counted fixture input',targets:[{nodeId:ai.id,portId:'in-text'}]})
    m.outputs=[{id:'result',label:'裁剪',type:'image',required:true,cardinality:'one',source:{nodeId:crop.id,portId:'out-image'}}]
    const project=createProject('fixture').id
    const image=createCanvas(4,4);const context=image.getContext('2d');context.fillStyle='#b56';context.fillRect(0,0,4,4)
    const bytes=image.toBuffer('image/png'),asset=await saveBufferAsset(project,bytes,'.png','fixture')
    const api=window.api, {gateway}=makeChatGatewayApi() as {gateway:Record<string,any>}
    const model=vi.fn(gateway.chatStart)
    const cutter=vi.fn(async(input:Parameters<typeof transformImageCrop>[0])=>({ok:true,data:await transformImageCrop(input)}))
    const cleanup=installWindowApi({...api,...fullModelCatalogApi(),cropImage:cutter,gateway:{...api.gateway,...gateway,chatStart:model}})
    try{
      const validate=await callIpc('validate',{manifest:m})
      expect(validate.data.issues.map((x:{code:string})=>x.code)).toContain('REQUIRED_INPUT_UNBOUND')
      expect((await callIpc('publish',{manifest:m})).error.code).toBe('PUBLISH_INVALID')
      const execute=(inputs:Map<string,NodeValuePacket[]>)=>runCompositeIsolated({} as never,project,stubProviders(),{manifest:m,inputs,headless:true})
      // Historical version predates the new publish gate. Store exact immutable bytes/digest only in this disposable DB.
      const history={...structuredClone(m),capabilityId:'historical-crop-counter'}
      const raw=JSON.stringify(history),hash=await compositeContentHash(history)
      getDb().prepare('INSERT INTO composite_capabilities(id,name,description,tags,latest_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(history.capabilityId,history.name,'','[]',history.version,1,1)
      getDb().prepare('INSERT INTO composite_versions(capability_id,version,manifest,content_hash,published_at) VALUES(?,?,?,?,?)').run(history.capabilityId,history.version,raw,hash,1)
      const fixed=getVerifiedCompositeVersion(history.capabilityId,history.version)!
      expect(fixed.contentHash).toBe(hash)
      const old=await runCompositeIsolated({} as never,project,stubProviders(),{manifest:fixed.manifest,inputs:new Map(),headless:true})
      expect(getDb().prepare('SELECT manifest,content_hash FROM composite_versions WHERE capability_id=?').get(history.capabilityId)).toEqual({manifest:raw,content_hash:hash})
      expect(getDb().prepare('SELECT count(*) AS n FROM media WHERE path LIKE ?').get('projects/'+project+'/media/%')).toMatchObject({n:1})
      expect(old,JSON.stringify(old)).toMatchObject({status:'failed',failure:{code:'INPUT_REQUIRED',nodeId:crop.id,portId:'in-image'}})
      expect(getCompositeRun(old.runId)!.steps).toHaveLength(0);expect(model).toHaveBeenCalledTimes(0);expect(cutter).toHaveBeenCalledTimes(0)
      m.inputs[0]!.required=true
      expect((await callIpc('publish',{manifest:m})).ok).toBe(true)
      const empty=await execute(new Map())
      expect(empty).toMatchObject({status:'failed',failure:{code:'INPUT_REQUIRED'}})
      expect(getCompositeRun(empty.runId)!.steps).toHaveLength(0);expect(model).toHaveBeenCalledTimes(0);expect(cutter).toHaveBeenCalledTimes(0)
      const good=await execute(new Map([['in-source',[{type:'image',value:{kind:'image',mediaId:asset.id,mediaPath:asset.path,mime:asset.mime},source:{nodeId:'owned-asset',portId:'out-image',runId:'fixture'},createdAt:1}]]]))
      expect(good,JSON.stringify(good)).toMatchObject({status:'done',outputs:{result:{kind:'image'}}})
      expect(cutter).toHaveBeenCalledTimes(1);expect(cutter.mock.calls[0]![0]).toMatchObject({sourceMediaId:asset.id,projectId:project})
      expect(model,JSON.stringify(getCompositeRun(good.runId)?.steps)).toHaveBeenCalledTimes(1)
      const value=good.outputs!.result!
      if(value.kind!=='image')throw Error('expected image output')
      expect(value.mediaId).not.toBe(asset.id);expect(getMediaAsset(value.mediaId)?.path).toBe(value.mediaPath)
      expect(readFileSync(join(dir,asset.path))).toEqual(bytes)
      expect(readFileSync(join(dir,value.mediaPath)).subarray(1,4).toString()).toBe('PNG')
    }finally{cleanup()}
  },30000)
  it.each([0,false,null])('V04 legacy fixed literal %s reaches registered JSON node unchanged',async(d)=>{
    const m=manifest('fixed-json-'+String(d));m.inputs[0]!.defaultValue=d
    await success('composite.publish',{manifest:m})
    const {result,ledger}=await run(m.capabilityId,[])
    expect(result.outputs['out-y']).toEqual(jsonValue(d))
    expect(ledger.steps.filter(s=>s.status==='completed')).toHaveLength(1)
  })
})

async function isolatedAsrFixture(){
  const project=createProject('V06 disposable group fixture').id
  const audio=await saveBufferAsset(project,Buffer.from('fixture-audio'),'.wav','a.wav')
  const video=await saveBufferAsset(project,Buffer.from('fixture-video'),'.mp4','v.mp4')
  const spec=nodeContract('asr-subtitle')!
  const child=(version:string,combined:boolean):CompositeManifest=>{
    const flow=manifest('group-child')
    flow.version=version; flow.graph.edges=[]
    flow.graph.nodes=(combined?['first']:['first','second']).map(id=>({id,title:id,dx:0,dy:0,w:320,h:220,nodeType:spec.typeId,contractVersion:spec.contractVersion,
      config:JSON.stringify({backend:'local'}), ports:[...spec.ports.in,...spec.ports.out].map(p=>({id:p.id,name:p.id,dir:p.dir,type:p.type as 'audio',required:p.required,cardinality:p.cardinality,
        ...(p.schema?{schemaRef:{id:p.schema.split('@')[0]!,version:Number(p.schema.split('@')[1])}}:{})}))}))
    flow.inputs=(['audio','video'] as const).map(type=>({id:type,label:type,type,required:false,cardinality:'one',targets:[{nodeId:type==='audio'||combined?'first':'second',portId:'in-'+type}]}))
    flow.outputs=[{id:'caption',label:'caption',type:'text',required:true,cardinality:'one',source:{nodeId:'first',portId:'out-text'}}]
    flow.dependencies=[{kind:'node',id:spec.typeId,contractVersion:spec.contractVersion}]
    return flow
  }
  const outer= (c:CompositeManifest,version:string,contentHash:string):CompositeManifest=>{
    const m=structuredClone(c);m.version=version;m.capabilityId='group-parent'
    m.graph.nodes=[{id:'use',title:'use',dx:0,dy:0,w:320,h:220,nodeType:'composite',contractVersion:1,config:JSON.stringify({ref:{capabilityId:c.capabilityId,version:c.version,contentHash}}),
      ports:[...c.inputs.map(p=>({id:'in-'+p.id,name:p.label,dir:'in' as const,type:p.type,required:p.required,cardinality:p.cardinality})),
        ...c.outputs.map(p=>({id:'out-'+p.id,name:p.label,dir:'out' as const,type:p.type,required:p.required,cardinality:p.cardinality}))]}]
    m.inputs.forEach(p=>{p.targets=[{nodeId:'use',portId:'in-'+p.id}]}); m.outputs[0]!.source={nodeId:'use',portId:'out-caption'}
    m.dependencies=[{kind:'node',id:'composite',contractVersion:1},{kind:'capability',id:c.capabilityId,version:c.version}]
    return m
  }
  const transcribe=vi.fn(async()=>({ok:true,data:{backend:'local',text:'stub transcript',subtitle:{text:'stub transcript',sentences:[{text:'stub transcript',start_time:0,end_time:80}]},chunkCount:1,durationMs:125}}))
  const restoreMedia=installWindowApi({...window.api,asrTranscribe:transcribe,getLocalMediaCapabilities:async()=>({ok:true,data:{ffmpeg:{available:true},ffprobe:{available:true}}})})
  const packets=(kinds:('audio'|'video')[]):Map<string,NodeValuePacket[]>=>new Map(kinds.map(type=>{
    const asset=type==='audio'?audio:video
    return ['in-'+type,[{type,value:{kind:type,mediaId:asset.id,mediaPath:asset.path,mime:asset.mime},
      source:{nodeId:'fixture',portId:'out-'+type,runId:'seed'},createdAt:1}]]
  }))
  const execute=(m:CompositeManifest,kinds:('audio'|'video')[])=>runCompositeIsolated({} as never,project,stubProviders(),{manifest:m,inputs:packets(kinds),headless:true})
  return {child,outer,execute,transcribe,restoreMedia}
}

it('V06 same caller ABI: old dual inputs execute twice, rejected minor changes no rows, new fixed single executes once and dual dispatches zero times',async()=>{
  const {child,outer,execute,transcribe,restoreMedia}=await isolatedAsrFixture()
  try{
    const a=child('1.0',false),b=child('2.0',true)
    const childA=await success('composite.publish',{manifest:a})
    const childB=await success('composite.publish',{manifest:b})
    const aParent=outer(a,'1.0',childA.contentHash)
    await success('composite.publish',{manifest:aParent})
    const liveA=await execute(aParent,['audio','video'])
    expect(liveA,JSON.stringify(liveA)).toMatchObject({status:'done',outputs:{caption:{kind:'text',text:'stub transcript'}}})
    expect(transcribe).toHaveBeenCalledTimes(2);transcribe.mockClear()
    const unchanged=getDb().prepare("SELECT * FROM composite_versions WHERE capability_id='group-parent' ORDER BY version").all()
    const bad=await callIpc('publish',{manifest:outer(b,'1.1',childB.contentHash)})
    expect(bad,JSON.stringify(bad)).toMatchObject({ok:false})
    expect(bad).toMatchObject({error:{code:'PUBLISH_INVALID'}})
    await expect(publishCompositeVersion(outer(b,'1.1',childB.contentHash))).rejects.toMatchObject({details:{issues:[{code:'MAJOR_VERSION_REQUIRED'}]}})
    expect(getDb().prepare("SELECT * FROM composite_versions WHERE capability_id='group-parent' ORDER BY version").all()).toEqual(unchanged)
    const bParent=outer(b,'2.0',childB.contentHash)
    await success('composite.publish',{manifest:bParent})
    const single=await execute(bParent,['audio']);expect(single,JSON.stringify(single)).toMatchObject({status:'done',outputs:{caption:{kind:'text',text:'stub transcript'}}})
    expect(transcribe).toHaveBeenCalledTimes(1);transcribe.mockClear()
    const double=await execute(bParent,['audio','video'])
    expect(double,JSON.stringify(double)).toMatchObject({status:'failed',failure:{code:'INPUT_EXCLUSIVE_GROUP'}})
    expect(transcribe).toHaveBeenCalledTimes(0);expect(getCompositeRun(double.runId)?.steps).toEqual([])
    const rootsBefore=getDb().prepare("SELECT * FROM composite_versions WHERE capability_id='group-parent' ORDER BY version").all()
    getDb().prepare("UPDATE composite_versions SET content_hash='bad' WHERE capability_id='group-child' AND version='2.0'").run()
    const repair=outer(a,'3.0',childA.contentHash)
    await expect(publishCompositeVersion(repair)).rejects.toMatchObject({code:'STORAGE_INCONSISTENT'})
    expect(getDb().prepare("SELECT * FROM composite_versions WHERE capability_id='group-parent' ORDER BY version").all()).toEqual(rootsBefore)
  }finally{restoreMedia()}
},30000)

it.each([
  ['empty','{}','A',false],['recorded','{"x":{"kind":"json","data":"ORIGINAL"}}','ORIGINAL',false],['missing',null,'blocked',false],
  ['historical-empty','{}','A',true],['historical-recorded','{"x":{"kind":"json","data":"ORIGINAL"}}','ORIGINAL',true],
  ['historical-missing',null,'blocked',true]
] as const)(
  'I08 real headless consumption after reopen (%s): pinned A or recorded input, never latest B, completed branch not replayed',
  async(label,raw,expected,historical)=>{
    const built=build('resume-consume',[node('shape:result','json'),node('shape:already','ai-process','fixed independent test')])
    if(!built.ok) throw Error('invalid recovery fixture')
    const a=built.manifest, result=a.graph.nodes.find(n=>n.nodeType==='json')!, prior=a.graph.nodes.find(n=>n.nodeType==='ai-process')!
    a.inputs=[{id:'x',label:'x',type:'json',schemaRef:openJson,cardinality:'one',required:true,defaultValue:'A',targets:[{nodeId:result.id,portId:'in-json'}]},
      {id:'tag',label:'tag',type:'text',cardinality:'one',required:true,defaultValue:'counted offline fixture',targets:[{nodeId:prior.id,portId:'in-text'}]}]
    a.outputs=[{id:'result',label:'result',type:'json',schemaRef:openJson,required:true,cardinality:'one',source:{nodeId:result.id,portId:'out-json'}}]
    const complete=structuredClone(a)
    if(historical)for(const n of a.graph.nodes)delete n.ports
    const hash=historical?await seedHistorical(a):(await publishCompositeVersion(a)).record.contentHash
    const project=createProject('isolated recovery').id, runId='resume-'+label
    createCompositeRun({id:runId,projectId:project,capabilityId:a.capabilityId,capabilityVersion:a.version,contentHash:hash})
    expect(recordCompositeRunStep({runId,stepKey:prior.id,nodeType:prior.nodeType,status:'running'})).toBe(true)
    expect(recordCompositeStepOutput({runId,nodeId:prior.id,nodeResult:'{"kind":"text","text":"previous"}',nodeRun:{status:'done'}})).toBe(true)
    expect(recordCompositeRunStep({runId,stepKey:prior.id,nodeType:prior.nodeType,status:'completed'})).toBe(true)
    const completedBefore=getCompositeRun(runId)!.steps
    getDb().prepare('UPDATE composite_runs SET input_values=? WHERE id=?').run(raw,runId)
    expect(waitCompositeRun({runId,stepKey:result.id})).toBe(true)
    openCompositeRunWait({runId,stepKey:result.id,kind:'input',requestId:'input-'+label,fields:[]})
    // Simulated non-human input wait fixture only. No human-approval field or audit row is produced.
    expect(getDb().prepare("UPDATE composite_run_waits SET state='satisfied' WHERE run_id=? AND kind='input'").run(runId).changes).toBe(1)
    await publishCompositeVersion({...complete,version:'1.1',inputs:complete.inputs.map(p=>p.id==='x'?{...p,defaultValue:'B'}:p)})
    const frozen=()=>getDb().prepare('SELECT manifest,content_hash FROM composite_versions WHERE capability_id=? AND version=?').get(a.capabilityId,a.version)
    const untouched=frozen()
    closeDb()
    const {gateway}=makeChatGatewayApi() as {gateway:Record<string,any>}
    const counter=vi.fn(gateway.chatStart)
    const dispose=installWindowApi({...window.api,...fullModelCatalogApi(),gateway:{...window.api.gateway,...gateway,chatStart:counter}})
    try{
      const response=await call('composite.run.resume',{runId})
      await Promise.all(jobs)
      const after=getCompositeRun(runId)!
      if(raw===null) {
        expect(response.error?.code).toBe('INPUTS_NOT_RECORDED');expect(launches).toBe(0)
        expect(after.run.status).toBe('waiting-input');expect(after.steps).toEqual(completedBefore)
      }else{
        expect(response.status,JSON.stringify(response)).toBe('completed');expect(launches).toBe(1)
        expect(after.run.status,JSON.stringify(after)).toBe('completed')
        expect(after.run.outputValues).toEqual({result:jsonValue(expected)})
        expect(after.steps.filter(s=>s.stepKey===result.id && s.status==='completed')).toHaveLength(1)
        expect(after.steps.filter(s=>s.stepKey===prior.id)).toEqual(completedBefore)
      }
      expect(getDb().prepare('SELECT input_values FROM composite_runs WHERE id=?').get(runId)).toEqual({input_values:raw})
      expect(frozen()).toEqual(untouched);expect(counter).toHaveBeenCalledTimes(0)
    }finally{dispose()}
  },30000)

async function persistedBoundProject(m:CompositeManifest,wire=false):Promise<{id:string;nodeId:string;version:number}> {
  let contentHash:string
  if (m.version.split('.').length===3) {
    // Create data as actually persisted by an older version. New publication must not accept this spelling.
    await expect(publishCompositeVersion(m)).rejects.toMatchObject({code:'PUBLISH_INVALID',details:{issues:expect.arrayContaining([expect.objectContaining({code:'VERSION_FORMAT_INVALID'})])}})
    contentHash=await compositeContentHash(m)
    getDb().prepare('INSERT INTO composite_capabilities(id,name,description,tags,latest_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(m.capabilityId,m.name,'','[]',m.version,1,1)
    getDb().prepare('INSERT INTO composite_versions(capability_id,version,manifest,content_hash,published_at) VALUES(?,?,?,?,?)').run(m.capabilityId,m.version,JSON.stringify(m),contentHash,1)
  } else contentHash=(await publishCompositeVersion(m)).record.contentHash
  const project=createProject('version controls'),nodeId='shape:group'
  const p=compositeManifestPorts(m)
  const instance={...node(nodeId),type:'composite',contractVersion:1,params:{config:JSON.stringify({ref:{capabilityId:m.capabilityId,version:m.version,contentHash}})},ports:[...p.in,...p.out]}
  const source=node('shape:source',m.inputs[0]!.type==='json'?'json':'text','explicit')
  const edges=wire?[{id:'shape:wire',from:{nodeId:source.id,portId:'out-'+m.inputs[0]!.type},to:{nodeId,portId:'in-'+m.inputs[0]!.id},connectOrder:1}]:[]
  const version=saveProject({id:project.id,graph:{nodes:[source,instance],edges,groups:[]},expectedGraphVersion:project.graphVersion})
  expect(version).not.toBeNull()
  return {id:project.id,nodeId,version:version!.graphVersion}
}
function defaultFixture(id:string,kind:'text'|'json',value:unknown):CompositeManifest{
  if(kind==='json'){
    const m=manifest(id);m.inputs[0]!.defaultValue=value;return m
  }
  const built=build(id,[node('shape:a','text')]);if(!built.ok)throw Error('text fixture')
  const m=built.manifest
  m.inputs=[{id:'x',label:'x',type:'text',required:true,cardinality:'one',defaultValue:value,targets:[{nodeId:m.graph.nodes[0]!.id,portId:'in-text'}]}]
  return m
}

it.each(['blank','wrapped','wrong-schema'] as const)('V04 invalid default (%s) is rejected even at major publication and existing-instance apply, with fixed records preserved',async(c)=>{
  const m=defaultFixture('invalid-default',c==='wrong-schema'?'json':'text',c==='wrong-schema'?{shots:[]}:'A')
  if(c==='wrong-schema') m.inputs[0]!.schemaRef=shots
  const p=await persistedBoundProject(m), next=structuredClone(m);next.version='2.0'
  next.inputs[0]!.defaultValue=c==='blank'?' \t ':c==='wrapped'?{kind:'text',text:'forged-literal'}:{shots:'bad'}
  const initial=openProject(p.id)
  const before=getDb().prepare('SELECT version,manifest,content_hash FROM composite_versions').all()
  const preview=await success('composite.upgrade.preview',{projectId:p.id,nodeId:p.nodeId,nextManifest:next,includeInputContracts:true})
  expect(preview).toMatchObject({ok:false,application:'blocked',issues:[{code:'INPUT_DEFAULT_INVALID',path:'inputs[0].defaultValue'}],impact:{breaking:[{portId:'in-x'}],defaultChanged:[]}})
  await expect(publishCompositeVersion(next)).rejects.toMatchObject({code:'PUBLISH_INVALID',details:{issues:expect.arrayContaining([expect.objectContaining({code:'INPUT_DEFAULT_INVALID'})])}})
  const apply=await call('composite.upgrade.apply',{projectId:p.id,nodeId:p.nodeId,nextManifest:next,expectedGraphVersion:p.version})
  expect(apply.error?.code).toBe('UPGRADE_BLOCKED')
  expect(openProject(p.id)).toEqual(initial);expect(getDb().prepare('SELECT version,manifest,content_hash FROM composite_versions').all()).toEqual(before)
  const bad=await run(m.capabilityId,[{portId:'x',value:c==='wrong-schema'?jsonValue({shots:[]}):textValue('X')}])
  expect(bad.ledger.steps).toHaveLength(0);expect(bad.result.failure?.code).toBe('INPUT_PORT_UNKNOWN')
})

it.each([false,true])('V02/V03 published vs candidate default removal, real outer edge=%s; eligibility does not execute or accept invalid values',async(wire)=>{
  const m=defaultFixture('removal-control','json',{shots:[]});m.inputs[0]!.schemaRef=shots
  const p=await persistedBoundProject(m,wire), next=structuredClone(m);next.version='2.0';delete next.inputs[0]!.defaultValue
  const before=openProject(p.id)
  const query={projectId:p.id,nodeId:p.nodeId,nextManifest:next,includeInputContracts:true}
  const draft=await success('composite.upgrade.preview',query,'mcp')
  const change={portId:'in-x',change:'removed',callerMustProvide:true,connections:wire?[{nodeId:'shape:source',edgeId:'shape:wire'}]:[]}
  expect(draft).toMatchObject({ok:wire,application:wire?'candidate-only':'blocked',impact:{defaultChanged:[change]}})
  const apply={projectId:p.id,nodeId:p.nodeId,nextManifest:next,expectedGraphVersion:p.version}
  expect((await call('composite.upgrade.apply',apply)).error?.code).toBe(wire?'NOT_FOUND':'UPGRADE_BLOCKED')
  await success('composite.publish',{manifest:next})
  const ready=await success('composite.upgrade.preview',query)
  expect(ready).toMatchObject({ok:wire,application:wire?'eligible':'blocked',previousVersion:'1.0',impact:{defaultChanged:[change]}})
  expect(openProject(p.id)).toEqual(before);expect(launches).toBe(0)
  if(!wire)expect((await call('composite.upgrade.apply',apply)).error?.code).toBe('UPGRADE_BLOCKED')
  else {
    const literal={shots:[],source:'explicit override'}
    const valid=await run(m.capabilityId,[{portId:'in-x',value:jsonValue(literal)}])
    expect(valid.result.outputs['out-y']).toEqual(jsonValue(literal))
    const invalid=await run(m.capabilityId,[{portId:'in-x',value:jsonValue({shots:'bad'})}])
    expect(invalid.result.failure?.code).toBe('INPUT_VALUE_INVALID');expect(invalid.ledger.steps).toHaveLength(0)
  }
},30000)

it.each(['changed','added'] as const)('V05 %s default: GUI IPC, CLI service and MCP operation parser produce the same redacted impact; explicit input wins',async(change)=>{
  const m=defaultFixture('semantic-default','json','private-old-value')
  if(change==='added') delete m.inputs[0]!.defaultValue
  const p=await persistedBoundProject(m),next=structuredClone(m);next.version='1.1';next.inputs[0]!.defaultValue='private-new-value'
  const input={projectId:p.id,nodeId:p.nodeId,nextManifest:next}
  const gui=await callIpc('upgradePreview',input); expect(gui.ok).toBe(true)
  const cli=await success('composite.upgrade.preview',{...input,includeInputContracts:true},'cli')
  const mcp=await success('composite.upgrade.preview',{...input,includeInputContracts:true},'mcp')
  expect(mcp.impact).toEqual(cli.impact);expect(gui.data.impact).toEqual(cli.impact)
  for(const view of [cli,mcp,gui]) {
    expect(JSON.stringify(view)).not.toContain('private-old-value')
    expect(JSON.stringify(view)).not.toContain('private-new-value')
  }
  expect(cli).toMatchObject({ok:true,application:'candidate-only',impact:{defaultChanged:[{portId:'in-x',change,callerMustProvide:false,connections:[]}]}})
  expect(await success('composite.upgrade.preview',input)).not.toHaveProperty('impact.defaultChanged')
  const old=await run(m.capabilityId,[{portId:'in-x',value:jsonValue('X')}])
  expect(old.result.outputs['out-y']).toEqual(jsonValue('X'))
  await success('composite.publish',{manifest:next})
  const fallback=await run(m.capabilityId,[]), explicit=await run(m.capabilityId,[{portId:'in-x',value:jsonValue('X')}])
  expect(fallback.result.outputs['out-y']).toEqual(jsonValue('private-new-value'));expect(explicit.result.outputs['out-y']).toEqual(jsonValue('X'))
},30000)

it('V08 historical major.minor.0 stays byte-identical: unknown candidate and same-version different target cannot be applied',async()=>{
  const base=defaultFixture('legacy-version','json','A');base.version='1.0.0'
  const p=await persistedBoundProject(base);const original=openProject(p.id)
  const fixed=getDb().prepare('SELECT manifest, content_hash FROM composite_versions WHERE capability_id=? AND version=?')
  const row=fixed.get(base.capabilityId,base.version)
  for (const [label,version] of [['draft','2.0'],['same','1.0.0']]) {
    const next=structuredClone(base);next.version=version!;next.name='new display'
    const query={projectId:p.id,nodeId:p.nodeId,nextManifest:next}
    const preview=await success('composite.upgrade.preview',{...query,includeInputContracts:true})
    expect(preview.previousVersion).toBe('1.0.0')
    expect(preview.application).toBe(label==='draft'?'candidate-only':'blocked')
    const apply=await call('composite.upgrade.apply',{...query,expectedGraphVersion:p.version},'mcp')
    expect(apply.error?.code).toBe(label==='draft'?'NOT_FOUND':'UPGRADE_BLOCKED')
    expect(openProject(p.id)).toEqual(original)
    expect(fixed.get(base.capabilityId,base.version)).toEqual(row);expect(launches).toBe(0)
  }
  expect((await run(base.capabilityId,[])).result.outputs['out-y']).toEqual(jsonValue('A'))
  expect(fixed.get(base.capabilityId,base.version)).toEqual(row)
},30000)

it('I03 fixed document text appears once when optional outside input is absent',async()=>{
  const buildResult=build('fixed-text-once',[node('shape:text','text','original literal')])
  if(!buildResult.ok)throw Error('build failed')
  const m=buildResult.manifest,id=m.graph.nodes[0]!.id
  m.inputs=[{id:'optional',label:'optional',type:'text',cardinality:'one',required:false,targets:[{nodeId:id,portId:'in-text'}]}]
  m.outputs=[{id:'body',label:'body',type:'text',required:true,cardinality:'one',source:{nodeId:id,portId:'out-text'}}]
  const r=await publishCompositeVersion(m)
  const frozen=()=>getDb().prepare('SELECT manifest,content_hash FROM composite_versions WHERE capability_id=?').get(m.capabilityId)
  const original=frozen()
  const empty=await run(m.capabilityId,[])
  expect(empty.result.outputs['out-body']).toEqual(textValue('original literal'))
  expect(empty.ledger.steps.filter(s=>s.status==='completed')).toHaveLength(1)
  expect(frozen()).toEqual(original);expect(frozen()).toMatchObject({content_hash:r.record.contentHash})
})

it('I05 separate ASRs and shared broadcast; I07 reusing a fixed child twice reports the failing occurrence before any ASR',async()=>{
  const {child,outer,execute,transcribe,restoreMedia}=await isolatedAsrFixture()
  try{
    const pair=child('1.0',false)
    pair.inputs[0]!.targets.push({nodeId:'second',portId:'in-audio'})
    const nested=child('1.0',true)
    nested.capabilityId='single-child'
    const published=await publishCompositeVersion(nested)
    const outerBase=outer(nested,'1.0',published.record.contentHash)
    const first=outerBase.graph.nodes[0]!, second=structuredClone(first);second.id='other'
    outerBase.graph.nodes.push(second)
    const baseline=structuredClone(outerBase)
    baseline.inputs[0]!.targets.push({nodeId:'other',portId:'in-audio'})
    baseline.inputs[1]!.targets=[{nodeId:'other',portId:'in-video'}]
    await publishCompositeVersion(pair)
    const both=await execute(pair,['audio']);expect(both,JSON.stringify(both)).toMatchObject({status:'done'});expect(transcribe).toHaveBeenCalledTimes(2)
    transcribe.mockClear()
    const secondDual=await execute(pair,['audio','video'])
    expect(secondDual,JSON.stringify(secondDual)).toMatchObject({status:'failed',failure:{code:'INPUT_EXCLUSIVE_GROUP',nodeId:'second'}})
    expect(transcribe).toHaveBeenCalledTimes(0);expect(getCompositeRun(secondDual.runId)!.steps).toHaveLength(0)
    await publishCompositeVersion(baseline)
    const shared=await execute(baseline,['audio'])
    expect(shared,JSON.stringify(shared)).toMatchObject({status:'done'});expect(transcribe).toHaveBeenCalledTimes(2);transcribe.mockClear()
    // Distinct occurrences; only use the first input on the first, second input on the second.
    const missing=structuredClone(baseline);missing.capabilityId='two-calls'
    missing.inputs[0]!.targets=[{nodeId:'use',portId:'in-audio'}]
    const mReceipt=await publishCompositeVersion(missing)
    const actual=await execute(missing,['audio'])
    expect(actual,JSON.stringify(actual)).toMatchObject({status:'failed',failure:{code:'INPUT_EXCLUSIVE_GROUP',nodeId:'other'}})
    expect(actual.reason).toContain('graph.nodes.other.first')
    expect(getCompositeRun(actual.runId)!.run.errorMessage).toContain('graph.nodes.other.first')
    expect(transcribe).toHaveBeenCalledTimes(0);expect(getCompositeRun(actual.runId)!.steps).toHaveLength(0)
    const healthy=await execute(missing,['audio','video'])
    expect(healthy,JSON.stringify(healthy)).toMatchObject({status:'done'});expect(transcribe).toHaveBeenCalledTimes(2);transcribe.mockClear()
    const deep=outer(missing,'1.0',mReceipt.record.contentHash)
    deep.capabilityId='deep-root'
    deep.graph.nodes[0]!.id='middle'
    for(const p of deep.inputs) for(const target of p.targets) target.nodeId='middle'
    deep.outputs[0]!.source.nodeId='middle'
    await publishCompositeVersion(deep)
    const deepHealthy=await execute(deep,['audio','video'])
    expect(deepHealthy,JSON.stringify(deepHealthy)).toMatchObject({status:'done'})
    expect(transcribe).toHaveBeenCalledTimes(2);transcribe.mockClear()
    getDb().prepare("UPDATE composite_versions SET content_hash='bad' WHERE capability_id='single-child' AND version='1.0'").run()
    const corrupt=await execute(deep,['audio','video'])
    expect(corrupt,JSON.stringify(corrupt)).toMatchObject({status:'failed',failure:{code:'COMPOSITE_REF_NOT_RESOLVED'}})
    expect(corrupt.reason).toContain('graph.nodes.middle.graph.nodes.use.config')
    expect(getCompositeRun(corrupt.runId)!.run.errorMessage).toContain('graph.nodes.middle.graph.nodes.use.config')
    expect(transcribe).toHaveBeenCalledTimes(0);expect(getCompositeRun(corrupt.runId)!.steps).toHaveLength(0)
  }finally{restoreMedia()}
},30000)

it.each(['removed','type','cardinality','schema','required','display'] as const)('V06 fixed repository NF-11 with and without persisted edges: %s',async(mode)=>{
  const m=defaultFixture('published-change',mode==='cardinality'?'text':'json',mode==='cardinality'?'A':{shots:[]})
  const emptyProject=await persistedBoundProject(m,false), wiredProject=await persistedBoundProject(m,true)
  const initial=[emptyProject,wiredProject].map(({id})=>openProject(id))
  const next=mode==='type'?defaultFixture(m.capabilityId,'text','A'):structuredClone(m)
  next.version='1.1'
  switch(mode){
    case 'removed':next.inputs=[];break
    case 'type':next.outputs[0]!.id=m.outputs[0]!.id;break
    case 'cardinality':next.inputs[0]!.cardinality='many';break
    case 'schema':next.inputs[0]!.schemaRef=shots;break
    case 'required':next.inputs[0]!.required=false;break
    case 'display':next.name='new display';next.inputs[0]!.label='new label';break
  }
  const durable=()=>getDb().prepare('SELECT version,manifest,content_hash FROM composite_versions ORDER BY version').all()
  const original=durable()
  if(mode!=='display'){
    await expect(publishCompositeVersion(next)).rejects.toMatchObject({code:'PUBLISH_INVALID',details:{issues:expect.arrayContaining([expect.objectContaining({code:'MAJOR_VERSION_REQUIRED'})])}})
    expect(durable()).toEqual(original)
    next.version='2.0'
  }
  await publishCompositeVersion(next)
  for(const [i,p] of [emptyProject,wiredProject].entries()){
    const blocked=i===1&&!['required','display'].includes(mode)
    const preview=await success('composite.upgrade.preview',{projectId:p.id,nodeId:p.nodeId,nextManifest:next,includeInputContracts:true})
    expect(preview,JSON.stringify(preview)).toMatchObject({ok:!blocked,application:blocked?'blocked':'eligible',previousVersion:'1.0',nextVersion:next.version})
    if(blocked)expect(preview.impact.breaking).toEqual(expect.arrayContaining([expect.objectContaining({portId:'in-x',nodeId:'shape:source',edgeId:'shape:wire'})]))
    else expect(preview.impact.breaking).toEqual([])
    if(mode==='required')expect(preview.impact.requiredChanged).toContainEqual({portId:'in-x',from:true,to:false})
    expect(openProject(p.id)).toEqual(initial[i])
  }
  expect(launches).toBe(0);expect(durable()).toHaveLength(2);expect(durable()[0]).toEqual(original[0])
},30000)

it('I05 broadcast into required and optional consumers: optional sibling cannot relax requirement, both receive one explicit packet',async()=>{
  const required=defaultFixture('fixed-required','text',undefined),optional=defaultFixture('fixed-optional','text',undefined)
  optional.inputs[0]!.required=false
  const a=await publishCompositeVersion(required), b=await publishCompositeVersion(optional)
  const consumer=(id:string,m:CompositeManifest,hash:string)=>{
    const ports=compositeManifestPorts(m)
    return {...m.graph.nodes[0]!,id,nodeType:'composite',contractVersion:1,config:JSON.stringify({ref:{capabilityId:m.capabilityId,version:m.version,contentHash:hash}}),
      ports:[...ports.in,...ports.out].map(({schema,description:_description,...p})=>({...p,...(schema?{schemaRef:schema}:{})}))}
  }
  const root=defaultFixture('mixed-broadcast','text',undefined)
  root.graph.nodes=[consumer('strict',required,a.record.contentHash),consumer('relaxed',optional,b.record.contentHash)]
  root.inputs[0]!.targets=[{nodeId:'strict',portId:'in-x'},{nodeId:'relaxed',portId:'in-x'}]
  root.inputs[0]!.required=false
  root.outputs=[required,optional].map((m,i)=>({id:i?'b':'a',type:'text' as const,label:'result',required:true,cardinality:'one' as const,source:{nodeId:i?'relaxed':'strict',portId:'out-'+m.outputs[0]!.id}}))
  root.dependencies=[{kind:'node',id:'composite',contractVersion:1},...[required,optional].map(m=>({kind:'capability' as const,id:m.capabilityId,version:m.version}))]
  await expect(publishCompositeVersion(root)).rejects.toMatchObject({code:'PUBLISH_INVALID',details:{issues:expect.arrayContaining([expect.objectContaining({code:'REQUIRED_INPUT_UNBOUND'})])}})
  root.inputs[0]!.required=true
  await publishCompositeVersion(root)
  const bad=await run(root.capabilityId,[])
  expect(bad.result).toMatchObject({status:'failed',failure:{code:'INPUT_REQUIRED'}})
  expect(bad.ledger.steps).toHaveLength(0)
  const good=await run(root.capabilityId,[{portId:'in-x',value:textValue('one actual packet')}])
  expect(good.result.outputs).toEqual({'out-a':textValue('one actual packet'),'out-b':textValue('one actual packet')})
  expect(good.ledger.steps.filter(s=>s.status==='completed')).toHaveLength(2)
},30000)

it.each(['v1','v2','missing-ports','wrong-contract'] as const)('I08 fresh input vs incorrect bare key on historical fixed %s: real host and isolated canvas runner',async(variant)=>{
  const buildResult=build('fixed-history-'+variant,[node('shape:comment','text','fixed text'),node('shape:photo','image')])
  if(!buildResult.ok)throw Error('shape fixture unavailable')
  const m=buildResult.manifest,body=m.graph.nodes.find(n=>n.nodeType==='text')!, photo=m.graph.nodes.find(n=>n.nodeType==='image')!
  m.runtimeVersion=variant==='v1'?1:2
  const project=createProject('synthetic original').id
  const bytes=createCanvas(2,2).toBuffer('image/png'),asset=await saveBufferAsset(project,bytes,'.png','own fixture')
  photo.mediaRefs=[{mediaId:asset.id,mediaPath:asset.path,mime:asset.mime}]
  m.inputs=[{id:'x',label:'input',type:'text',cardinality:'one',required:true,targets:[{nodeId:body.id,portId:'in-text'}]}]
  m.outputs=[{id:'picture',label:'current fixture',type:'image',required:true,cardinality:'one',source:{nodeId:photo.id,portId:'out-image'}}]
  if(variant==='missing-ports')for(const n of m.graph.nodes)delete n.ports
  if(variant==='wrong-contract'){body.contractVersion=999;const dep=m.dependencies.find(d=>d.id==='text')!;dep.contractVersion=999}
  const raw=JSON.stringify(m), hash=await compositeContentHash(m)
  getDb().prepare('INSERT INTO composite_capabilities(id,name,description,tags,latest_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(m.capabilityId,m.name,'','[]',m.version,1,1)
  getDb().prepare('INSERT INTO composite_versions(capability_id,version,manifest,content_hash,published_at) VALUES(?,?,?,?,?)').run(m.capabilityId,m.version,raw,hash,1)
  const original=()=>getDb().prepare('SELECT manifest,content_hash FROM composite_versions WHERE capability_id=?').get(m.capabilityId)
  for(const [k,valid] of [['in-x',true],['x',false]] as const) {
    const packet={type:'text' as const,value:textValue('actual'),source:{nodeId:'document',portId:'out-text',runId:'fixture'},createdAt:1}
    const gui=await runCompositeIsolated({} as never,project,stubProviders(),{manifest:m,inputs:new Map([[k,[packet]]])})
    if(!valid||variant==='wrong-contract'){
      expect(gui,JSON.stringify(gui)).toMatchObject({status:'failed',failure:{code:!valid?'INPUT_PORT_UNKNOWN':'NODE_CONTRACT_VERSION_UNAVAILABLE'}})
      expect(getCompositeRun(gui.runId)!.steps).toHaveLength(0)
    }else{
      // NF-4.4: the v1 live receipt is `media`; the persisted fixed output map still
      // proves the same picture id. Never equate successful status with an actual product.
      expect(getCompositeRun(gui.runId)!.run.outputValues).toMatchObject({picture:{kind:'image',mediaId:asset.id}})
      if(variant==='v1')expect(gui,JSON.stringify(gui)).toMatchObject({status:'done',media:{mediaId:asset.id,mediaPath:asset.path}})
      else expect(gui,JSON.stringify(gui)).toMatchObject({status:'done',outputs:{picture:{kind:'image',mediaId:asset.id}}})
      expect(getCompositeRun(gui.runId)!.steps.filter(s=>s.status==='completed')).toHaveLength(2)
    }
    const before=launches
    const response=await call('composite.execute',{capabilityId:m.capabilityId,version:m.version,confirmCost:true,inputs:[{portId:k,value:textValue('actual')}]})

    expect(response.status,JSON.stringify(response)).toBe('completed')
    expect(launches).toBe(before+1)
    await Promise.all(jobs)
    const ledger=getCompositeRun((response.data as {runId:string}).runId)!
    if(!valid||variant==='wrong-contract'){
      expect(ledger.run.errorCode,JSON.stringify(ledger)).toBe(!valid?'INPUT_PORT_UNKNOWN':'NODE_CONTRACT_VERSION_UNAVAILABLE')
      expect(ledger.steps).toHaveLength(0)
    }else{
      expect(ledger.run.status,JSON.stringify(ledger)).toBe('completed');expect(ledger.steps.filter(s=>s.status==='completed')).toHaveLength(2)
      expect(ledger.run.outputValues).toMatchObject({picture:{kind:'image',mediaId:asset.id}})
      // The original immutable DTO is readable; port recovery must not change its digest.
      expect(await success('composite.get',{capabilityId:m.capabilityId,version:m.version})).toMatchObject({manifest:m,contentHash:hash})
    }
    expect(original()).toEqual({manifest:raw,content_hash:hash});expect(readFileSync(join(dir,asset.path))).toEqual(bytes)
  }
},30000)

async function seedHistorical(m:CompositeManifest, digest?:string):Promise<string>{
  const hash=digest??await compositeContentHash(m)
  getDb().prepare('INSERT INTO composite_capabilities(id,name,description,tags,latest_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(m.capabilityId,m.name,'','[]',m.version,1,1)
  getDb().prepare('INSERT INTO composite_versions(capability_id,version,manifest,content_hash,published_at) VALUES(?,?,?,?,?)').run(m.capabilityId,m.version,JSON.stringify(m),hash,1)
  return hash
}

it.each(['no-fixed-row','bad-digest','explicit-empty','wrong-contract','wrong-target','bad-version-child'] as const)('NF-4.4 historical recovery refuses %s in isolated and external execution before any step',async(variant)=>{
  const built=build('recover-reject-'+variant,[node('shape:doc','text','fixed source')])
  if(!built.ok)throw Error('fixture')
  const m=built.manifest
  m.graph.nodes[0]!.ports=undefined
  if(variant==='explicit-empty'){
    // Whole omission in one node cannot repair explicitly empty ports in another.
    const original=built.manifest.graph.nodes[0]!
    m.graph.nodes.push({...structuredClone(original),id:'bad',ports:[]})
    m.outputs[0]!.source.nodeId='bad'
  }
  if(variant==='wrong-target')m.outputs[0]!.source.portId='never-declared'
  if(variant==='wrong-contract'){m.graph.nodes[0]!.contractVersion=999;m.dependencies[0]!.contractVersion=999}
  if(variant==='bad-version-child'){
    const child=manifest('bad-ref-child')
    delete child.graph.nodes[0]!.ports
    const hash=await seedHistorical(child)
    const ports=compositeManifestPorts(child)
    m.graph.nodes.push({...m.graph.nodes[0]!,id:'nested',nodeType:'composite',contractVersion:1,ports:undefined,
      config:JSON.stringify({ref:{capabilityId:child.capabilityId,version:child.version,contentHash:hash==='0'.repeat(64)?'1'.repeat(64):'0'.repeat(64)}})})
    m.dependencies.push({kind:'node',id:'composite',contractVersion:1},{kind:'capability',id:child.capabilityId,version:child.version})
    m.inputs=[{id:'json',type:'json',schemaRef:openJson,label:'json',required:true,cardinality:'one',defaultValue:'x',targets:[{nodeId:'nested',portId:ports.in[0]!.id}]}]
  }
  // Canonical JSON cannot contain undefined. Delete fields exactly as historic persisted bytes do.
  for(const n of m.graph.nodes)if(n.ports===undefined)delete n.ports
  if(variant!=='no-fixed-row')await seedHistorical(m,variant==='bad-digest'?'0'.repeat(64):undefined)
  const project=createProject('isolated historical negative').id
  const direct=await runCompositeIsolated({} as never,project,stubProviders(),{manifest:m,inputs:new Map()})
  expect(direct,JSON.stringify(direct)).toMatchObject({status:'failed',failure:{code:variant==='bad-version-child'?'COMPOSITE_REF_NOT_RESOLVED':'STORAGE_INCONSISTENT',phase:'input'}})
  expect(getCompositeRun(direct.runId)!.steps).toHaveLength(0)
  expect(getCompositeRun(direct.runId)!.run.outputValues).toBeNull()
  for(const caller of ['cli','mcp']){
    const before=launches
    const reply=await call('composite.execute',{capabilityId:m.capabilityId,version:m.version,confirmCost:true,inputs:[]},caller)
    expect(reply.error,JSON.stringify(reply)).toMatchObject({code:['no-fixed-row','bad-digest'].includes(variant)?'NOT_FOUND':'STORAGE_INCONSISTENT'})
    expect(launches).toBe(before)
  }
},30000)

it('NF-4.4 nested historical fixed proof derives only actual registered JSON/child ports; current version may not replace it',async()=>{
  const child=manifest('fixed-legacy-child')
  // All registered JSON ports derive exactly from fixed contract, not arbitrary public labels.
  delete child.graph.nodes[0]!.ports
  const hash=await seedHistorical(child)
  const root=manifest('fixed-legacy-parent')
  const consumer=root.graph.nodes[0]!
  consumer.nodeType='composite'
  consumer.contractVersion=1
  consumer.config=JSON.stringify({ref:{capabilityId:child.capabilityId,version:child.version,contentHash:hash}})
  delete consumer.ports
  root.inputs[0]!.targets=[{nodeId:consumer.id,portId:'in-x'}]
  root.outputs[0]!.source={nodeId:consumer.id,portId:'out-y'}
  root.dependencies=[{kind:'node',id:'composite',contractVersion:1},{kind:'capability',id:child.capabilityId,version:child.version}]
  const rootHash=await seedHistorical(root)
  const newer=manifest(child.capabilityId)
  newer.version='1.1';newer.inputs[0]!.defaultValue='NEW'
  await publishCompositeVersion(newer)
  const before=getDb().prepare('SELECT * FROM composite_versions ORDER BY capability_id,version').all()
  const packet={type:'json' as const,value:jsonValue({value:'old fixed'}),source:{nodeId:'local',portId:'out-json',runId:'fixture'},createdAt:1}
  const gui=await runCompositeIsolated({} as never,createProject('nested old').id,stubProviders(),{manifest:root,inputs:new Map([['in-x',[packet]]])})
  expect(gui.status,JSON.stringify(gui)).toBe('done')
  expect(gui.outputs).toEqual({y:packet.value})
  for(const caller of ['cli','mcp']){
    const received=await success('composite.execute',{capabilityId:root.capabilityId,version:root.version,confirmCost:true,
      inputs:[{portId:'in-x',value:packet.value}]},caller)
    await Promise.all(jobs)
    const stored=getCompositeRun(received.runId)!
    expect(stored.run.status,JSON.stringify(stored)).toBe('completed')
    expect(stored.run.outputValues).toEqual({y:packet.value})
    expect(stored.steps).toHaveLength(1)
    expect(await success('composite.get',{capabilityId:root.capabilityId,version:root.version},caller)).toMatchObject({manifest:root,contentHash:rootHash})
  }
  expect(getDb().prepare('SELECT * FROM composite_versions ORDER BY capability_id,version').all()).toEqual(before)
},30000)

it('NF-6.2 fixed source MIME uses the actual first asset and never dispatches a required consumer for absent/wrong media',async()=>{
  const built=build('fixed-mime-source',[node('shape:source','image'),node('shape:crop','image-crop')])
  if(!built.ok)throw Error('fixed asset fixture')
  const m=built.manifest
  const source=m.graph.nodes.find(n=>n.nodeType==='image')!
  const crop=m.graph.nodes.find(n=>n.nodeType==='image-crop')!
  const project=createProject('fixed MIME fixture').id
  const bytes=createCanvas(8,8).toBuffer('image/png'), asset=await saveBufferAsset(project,bytes,'.png','own image')
  source.mediaRefs=[{mediaId:asset.id,mediaPath:asset.path,mime:asset.mime}]
  m.inputs=[]
  m.graph.edges=[{from:{nodeId:source.id,portId:'out-image'},to:{nodeId:crop.id,portId:'in-image'}}]
  m.outputs=[{id:'image',label:'裁剪',type:'image',required:true,cardinality:'one',source:{nodeId:crop.id,portId:'out-image'}}]
  const api=window.api
  const cutter=vi.fn(async(input:Parameters<typeof transformImageCrop>[0])=>({ok:true,data:await transformImageCrop(input)}))
  const cleanup=installWindowApi({...api,cropImage:cutter})
  try {
    await publishCompositeVersion(m)
    const good=await runCompositeIsolated({} as never,project,stubProviders(),{manifest:m,inputs:new Map()})
    expect(good,JSON.stringify(good)).toMatchObject({status:'done',outputs:{image:{kind:'image'}}})
    expect(cutter).toHaveBeenCalledTimes(1)
    expect(cutter.mock.calls[0]![0]).toMatchObject({sourceMediaId:asset.id,projectId:project})
    expect(getCompositeRun(good.runId)!.steps.map(s=>s.status)).toEqual(['completed','completed'])
    for(const mode of ['wrong-mime','missing','first-invalid','direct-output'] as const){
      cutter.mockClear()
      const bad=structuredClone(m)
      bad.capabilityId='fixed-mime-'+mode
      const current=bad.graph.nodes.find(n=>n.id===source.id)!
      if(mode==='missing')delete current.mediaRefs
      else{
        const valid=structuredClone(current.mediaRefs![0]!)
        current.mediaRefs![0]!.mime='audio/wav'
        if(mode==='first-invalid')current.mediaRefs!.push(valid)
      }
      if(mode==='direct-output'){
        bad.graph.nodes=[current];bad.graph.edges=[];bad.dependencies=[{kind:'node',id:'image',contractVersion:current.contractVersion}]
        bad.outputs[0]!.source={nodeId:source.id,portId:'out-image'}
      }
      const publicationCode=mode==='direct-output'?'PORT_TYPE_MISMATCH':'REQUIRED_INPUT_UNBOUND'
      await expect(publishCompositeVersion(bad)).rejects.toMatchObject({code:'PUBLISH_INVALID',details:{issues:expect.arrayContaining([expect.objectContaining({code:publicationCode})])}})
      const hash=await seedHistorical(bad)
      const before=getDb().prepare('SELECT manifest,content_hash FROM composite_versions WHERE capability_id=?').get(bad.capabilityId)
      const direct=await runCompositeIsolated({} as never,project,stubProviders(),{manifest:bad,inputs:new Map()})
      const code=mode==='direct-output'?'PORT_TYPE_MISMATCH':'INPUT_REQUIRED'
      expect(direct,JSON.stringify(direct)).toMatchObject({status:'failed',failure:{code,phase:'input'},stepCount:0})
      expect(getCompositeRun(direct.runId)!.steps).toEqual([])
      expect(cutter).toHaveBeenCalledTimes(0)
      const external=await success('composite.execute',{capabilityId:bad.capabilityId,version:bad.version,confirmCost:true,inputs:[]},'mcp')
      await Promise.all(jobs)
      const failed=getCompositeRun(external.runId)!
      expect(failed.run).toMatchObject({status:'failed',errorCode:code,outputValues:null,contentHash:hash})
      expect(failed.steps).toEqual([])
      expect(cutter).toHaveBeenCalledTimes(0)
      expect(getDb().prepare('SELECT manifest,content_hash FROM composite_versions WHERE capability_id=?').get(bad.capabilityId)).toEqual(before)
    }
    expect(readFileSync(join(dir,asset.path))).toEqual(bytes)
  }finally{cleanup()}
},30000)

// V07: a clean preview does not reserve the pinned version. Occupancy may appear
// after it, before either the interactive/asynchronous or synchronous durable save.
// Only the temporary project and its own SQLite rows are used; no real approval.
it.each([
  ['sync','running'], ['async','running'], ['sync','waiting-input'], ['async','waiting-input']
] as const)('V07 %s persistence rejects a late %s owner, keeps old binding + edge + ledger across reopen',async (writer,status)=>{
  const a=defaultFixture('v07-late-owner','json','A'), p=await persistedBoundProject(a,true)
  const b={...a,version:'2.0'}
  const aRecord=getVerifiedCompositeVersion(a.capabilityId,a.version)!
  const bRecord=(await publishCompositeVersion(b)).record
  const preview=await success('composite.upgrade.preview',{projectId:p.id,nodeId:p.nodeId,nextManifest:b,includeInputContracts:true})
  expect(preview).toMatchObject({ok:true,application:'eligible'})
  const before=openProject(p.id)!, runId='v07-active'
  createCompositeRun({id:runId,projectId:p.id,instanceNodeId:p.nodeId,capabilityId:a.capabilityId,capabilityVersion:a.version,contentHash:aRecord.contentHash})
  if(status==='waiting-input')expect(waitCompositeRun({runId,stepKey:'n1'})).toBe(true)
  expect(getCompositeRun(runId)!.run.status).toBe(status)
  const save=async (nodes:CanvasNode[],revision:number)=> (writer==='sync'?saveProject:saveProjectAsync)({
    id:p.id,graph:{nodes,edges:before.edges,groups:before.groups},expectedGraphVersion:revision
  })
  // An ordinary title edit is still legal while a run owns the same instance.
  const edited=before.nodes.map(n=>n.id===p.nodeId?{...n,title:'retained edit'}:n)
  const ordinary=await save(edited,p.version);expect(ordinary).not.toBeNull()
  const snapshot=openProject(p.id)!
  const change=edited.map(n=>n.id!==p.nodeId?n:{...n,params:{...n.params,config:JSON.stringify({capabilityId:b.capabilityId,version:b.version,contentHash:bRecord.contentHash})}})
  await expect(save(change,ordinary!.graphVersion)).rejects.toThrow('COMPOSITE_INSTANCE_BUSY')
  closeDb()
  expect(openProject(p.id)).toEqual(snapshot)
  expect(getCompositeRun(runId)!.run).toMatchObject({status,capabilityVersion:a.version,contentHash:aRecord.contentHash})
  expect(getVerifiedCompositeVersion(a.capabilityId,a.version)!.contentHash).toBe(aRecord.contentHash)
  expect(getVerifiedCompositeVersion(b.capabilityId,b.version)!.contentHash).toBe(bRecord.contentHash)
  expect(launches).toBe(0)
})

it.each(['sync','async'] as const)('V07 %s save fault, stale revision and successful re-open preserve historical result + actual asset + wire',async(writer)=>{
  const a=defaultFixture('v07-fault','json','A'), p=await persistedBoundProject(a,true)
  const b={...a,version:'2.0'}
  const fixedA=getVerifiedCompositeVersion(a.capabilityId,a.version)!, fixedB=(await publishCompositeVersion(b)).record
  const asset=await saveBufferAsset(p.id,createCanvas(2,2).toBuffer('image/png'),'.png','v07 history')
  const runId='v07-old-output'
  createCompositeRun({id:runId,projectId:p.id,instanceNodeId:p.nodeId,capabilityId:a.capabilityId,capabilityVersion:a.version,contentHash:fixedA.contentHash})
  expect(finishCompositeRun({runId,status:'completed',outputValues:{y:{kind:'json',data:{asset:asset.id}}}})).toBe(true)
  const oldRun=getCompositeRun(runId),oldAsset=getMediaAsset(asset.id)
  const base=openProject(p.id)!
  const nodes=base.nodes.map(n=>n.id!==p.nodeId?n:{...n,params:{...n.params,config:JSON.stringify({capabilityId:b.capabilityId,version:b.version,contentHash:fixedB.contentHash})}})
  const save=async(version:number)=>(writer==='sync'?saveProject:saveProjectAsync)({id:p.id,expectedGraphVersion:version,graph:{nodes,edges:base.edges,groups:base.groups}})
  await expect(save(p.version-1)).rejects.toThrow()
  expect(openProject(p.id)).toEqual(base)
  // Fail at the last index write, after the new JSON has been promoted. SQLite
  // raises the error; no mocks may manufacture a passing rollback or readback.
  getDb().exec("CREATE TEMP TRIGGER v07_fault BEFORE UPDATE OF graph_version ON projects BEGIN SELECT RAISE(ABORT,'controlled v07 failure'); END;")
  await expect(save(p.version)).rejects.toMatchObject({phase:'update-db',rollbackFailed:false})
  closeDb() // TEMP trigger disappears with the connection.
  expect(openProject(p.id)).toEqual(base)
  expect(getCompositeRun(runId)).toEqual(oldRun)
  expect(getMediaAsset(asset.id)).toEqual(oldAsset)
  expect((await save(p.version))?.graphVersion).toBe(p.version+1)
  closeDb()
  const reopened=openProject(p.id)!
  expect(reopened.meta.graphVersion).toBe(p.version+1)
  expect(reopened.nodes).toEqual(nodes);expect(reopened.edges).toEqual(base.edges)
  expect(getCompositeRun(runId)).toEqual(oldRun)
  expect(getMediaAsset(asset.id)).toEqual(oldAsset)
  expect(readFileSync(join(dir,asset.path))).toEqual(createCanvas(2,2).toBuffer('image/png'))
  expect(getVerifiedCompositeVersion(a.capabilityId,a.version)!.contentHash).toBe(fixedA.contentHash)
  expect(getVerifiedCompositeVersion(b.capabilityId,b.version)!.contentHash).toBe(fixedB.contentHash)
})

it.each(['running','waiting-input'] as const)('V07 late %s ownership denies the actual upgrade admission callback before commit', async state => {
  const a=defaultFixture('v07-admission','json','A'), p=await persistedBoundProject(a,true)
  const b={...a,version:'2.0'}, hash=getVerifiedCompositeVersion(a.capabilityId,a.version)!.contentHash
  await publishCompositeVersion(b)
  const before=openProject(p.id), mark=vi.fn()
  await expect(applyCompositeUpgradeOp({
    activeProjectId:()=>p.id,
    desktop:{ async run(request,admit) {
      expect(request.action).toBe('graph-patch')
      const runId='claim-at-admission'
      createCompositeRun({id:runId,projectId:p.id,instanceNodeId:p.nodeId,capabilityId:a.capabilityId,capabilityVersion:a.version,contentHash:hash})
      if(state==='waiting-input')expect(waitCompositeRun({runId,stepKey:'n1'})).toBe(true)
      if(!admit)throw Error('fixture: missing production callback')
      admit(p.version)
      throw Error('BUG: admitted late-running owner')
    }}
  },{projectId:p.id,nodeId:p.nodeId,nextManifest:b,expectedGraphVersion:p.version},mark)).rejects.toMatchObject({code:'UPGRADE_BLOCKED'})
  expect(mark).not.toHaveBeenCalled()
  closeDb();expect(openProject(p.id)).toEqual(before)
  expect(getCompositeRun('claim-at-admission')!.run).toMatchObject({status:state,capabilityVersion:'1.0',contentHash:hash})
})

it('V07 durable claim during asynchronous file write leaves the old graph and SQLite revision after reopen',async()=>{
  const a=defaultFixture('v07-during-write','json','A'),p=await persistedBoundProject(a,true)
  const b={...a,version:'2.0'},fixedB=(await publishCompositeVersion(b)).record
  const fixedA=getVerifiedCompositeVersion(a.capabilityId,a.version)!,before=openProject(p.id)!
  const nodes=before.nodes.map(n=>n.id!==p.nodeId?n:{...n,params:{...n.params,config:JSON.stringify({capabilityId:b.capabilityId,version:b.version,contentHash:fixedB.contentHash})}})
  // saveProjectAsync checks the revision and first claim check synchronously.
  // Its file write yields: claim now, before the final DB transaction, deterministically.
  const pending=saveProjectAsync({id:p.id,expectedGraphVersion:p.version,graph:{nodes,edges:before.edges,groups:before.groups}})
  createCompositeRun({id:'late-in-flight',projectId:p.id,instanceNodeId:p.nodeId,
    capabilityId:a.capabilityId,capabilityVersion:a.version,contentHash:fixedA.contentHash})
  await expect(pending).rejects.toMatchObject({phase:'update-db',rollbackFailed:false})
  closeDb()
  expect(getDb().prepare('SELECT graph_version FROM projects WHERE id=?').get(p.id)).toEqual({graph_version:p.version})
  expect(openProject(p.id)).toEqual(before)
  expect(getCompositeRun('late-in-flight')!.run).toMatchObject({status:'running',capabilityVersion:'1.0'})
})


it('V07 rejects stale top-level canvas runStart after a committed binding replacement; the current version still runs',async()=>{
  const a=defaultFixture('v07-stale-canvas-start','json','A'), p=await persistedBoundProject(a,true)
  const b={...a,version:'2.0'}, fixedA=getVerifiedCompositeVersion(a.capabilityId,a.version)!
  const fixedB=(await publishCompositeVersion(b)).record
  const before=openProject(p.id)!
  const nodes=before.nodes.map(n=>n.id!==p.nodeId?n:{...n,params:{...n.params,config:JSON.stringify({capabilityId:b.capabilityId,version:b.version,contentHash:fixedB.contentHash})}})
  await saveProjectAsync({id:p.id,expectedGraphVersion:p.version,graph:{nodes,edges:before.edges,groups:before.groups}})
  closeDb()
  const start={id:'stale-start',projectId:p.id,instanceNodeId:p.nodeId,capabilityId:a.capabilityId,capabilityVersion:a.version,contentHash:fixedA.contentHash}
  const rejected=await callIpc('runStart',start)
  expect(rejected).toMatchObject({ok:false})
  expect(getCompositeRun(start.id)).toBeNull()
  const admitted=await callIpc('runStart',{...start,id:'current-start',capabilityVersion:b.version,contentHash:fixedB.contentHash})
  expect(admitted).toMatchObject({ok:true,data:{id:'current-start',status:'running'}})
  expect(getCompositeRun('current-start')!.run.contentHash).toBe(fixedB.contentHash)
})

it('V07 background canvas runs its own pinned version without saving the unrelated active project',async()=>{
  const m=defaultFixture('v07-bg-owner','text','background'),p=await persistedBoundProject(m)
  const active=createProject('unrelated active editor'),unexpected=vi.fn(async()=>{throw Error('unexpected foreign flush')})
  useSaveCoordinator.getState().bind({projectId:active.id,save:unexpected,onConflict:()=>{},onFailure:()=>{}})
  useSaveCoordinator.getState().markDirty()
  try{
    const before=openProject(active.id)
    const out=await runCompositeIsolated({} as never,p.id,stubProviders(),{manifest:m,instanceNodeId:p.nodeId,inputs:new Map()})
    expect(out.status,JSON.stringify(out)).toBe('done')
    expect(Object.values(out.outputs??{})).toContainEqual({kind:'text',text:'background'})
    expect(getCompositeRun(out.runId)!.run).toMatchObject({projectId:p.id,instanceNodeId:p.nodeId,capabilityVersion:m.version,status:'completed'})
    expect(unexpected).not.toHaveBeenCalled()
    expect(openProject(active.id)).toEqual(before)
    expect(useSaveCoordinator.getState().phase).toBe('dirty')
  }finally{bindSaveCoordinator()}
})

describe('E2 fixed-input validation across GUI IPC and both service adapters',()=>{
  it('preserves business validation and bounded node coordinates in all three projections, rejects weakened publication, writes nothing',async()=>{
    const weak=build('v2-e2-strict-dto',[node('shape:crop','image-crop')])
    if(!weak.ok)throw Error('invalid test graph')
    const m=weak.manifest, crop=m.graph.nodes[0]!
    m.inputs=[{id:'source',label:'原图',type:'image',required:false,cardinality:'one',targets:[{nodeId:crop.id,portId:'in-image'}]}]
    const before=getDb().prepare('SELECT count(*) AS n FROM composite_versions').get()
    const gui=await callIpc('validate',{manifest:m});expect(gui.ok).toBe(true)
    expect(gui.data.issues).toContainEqual(expect.objectContaining({code:'REQUIRED_INPUT_UNBOUND',nodeId:crop.id,portId:'in-image'}))
    for(const route of ['cli','mcp']){
      const validation=await success('composite.validate',{manifest:m},route)
      expect(validation).toEqual(gui.data)
      expect((await call('composite.publish',{manifest:m},route)).error?.code).toBe('PUBLISH_INVALID')
    }
    expect(getDb().prepare('SELECT count(*) AS n FROM composite_versions').get()).toEqual(before)
    expect(launches).toBe(0)
    m.inputs[0]!.required=true;for(const route of ['cli','mcp']){
      expect(await success('composite.validate',{manifest:m},route)).toEqual({ok:true,issues:[]})
    }
  })
  it('continues rejecting unidentified extra fields, invalid identifiers and overlong port identifiers',async()=>{
    const {COMPOSITE_OUTPUTS}=await import('../src/shared/agent-access/ops/composite')
    const status=COMPOSITE_OUTPUTS['composite.validate'],known={code:'REQUIRED_INPUT_UNBOUND',path:'graph.nodes.n1',message:'缺少图像'}
    const issue=(extra:object)=>status.safeParse({ok:false,issues:[{...known,...extra}]}).success
    expect(issue({})).toBe(true);expect(issue({nodeId:'n1',portId:'in-image'})).toBe(true)
    for(const x of [{extra:'private'},{nodeId:'invalid/name'},{nodeId:'n'.repeat(81)},{portId:''},{portId:'x'.repeat(81)}])expect(issue(x)).toBe(false)
  })
})

describe('E2 registered image into local crop through the public headless run',()=>{
  it.each(['cli','mcp'])('cropping the single declared media via %s preserves source and output ownership; unrelated and terminal runs cannot borrow it',async(route)=>{
    const built=build('e2-native-owned-image',[node('shape:crop','image-crop')])
    if(!built.ok)throw Error('invalid test image-crop')
    const m=built.manifest,crop=m.graph.nodes[0]!,outId=m.outputs[0]!.id
    m.inputs=[{id:'source',label:'原图',type:'image',required:true,cardinality:'one',targets:[{nodeId:crop.id,portId:'in-image'}]}]
    await success('composite.publish',{manifest:m},route)
    const {parseImageCropConfig}=await import('../src/shared/image-crop')
    const synthetic=createCanvas(5,5);synthetic.getContext('2d').fillRect(1,1,2,2);const bytes=synthetic.toBuffer('image/png')
    const src=createProject('only this input is declared').id,other=createProject('not used in this run').id
    const image=await saveBufferAsset(src,bytes,'.png','first'),hidden=await saveBufferAsset(other,bytes,'.png','other')
    const fmt=(scope:string,id:string)=>transformImageCrop({projectId:scope,sourceMediaId:id,config:parseImageCropConfig('{}')})
    await expect(fmt(other,image.id)).rejects.toThrow('不属于当前项目')
    const inventory=(project:string)=>getDb().prepare("SELECT id,path FROM media WHERE substr(path,1,length(?))=? ORDER BY id").all('projects/'+project+'/media/','projects/'+project+'/media/')
    const before=inventory(src),otherBefore=inventory(other)
    let calls=0,unexpectedOutputs=0
    const restoreCrop=installWindowApi({...window.api,cropImage:async(input:Parameters<typeof transformImageCrop>[0])=>{
      calls++;expect(input.projectId).toMatch(/^headless-/);expect(input.sourceMediaId).toBe(image.id)
      const count=inventory(input.projectId).length
      await expect(fmt(input.projectId,hidden.id)).rejects.toThrow('不属于当前项目')
      await expect(fmt('headless-'+randomUUID(),image.id)).rejects.toThrow('不属于当前项目')
      unexpectedOutputs+=inventory(input.projectId).length-count
      return {ok:true,data:await transformImageCrop(input)}
    }})
    try {
      const {runId}=await success('composite.execute',{capabilityId:m.capabilityId,version:m.version,inputs:[{portId:'in-source',value:{kind:'media',mediaId:image.id}}],confirmCost:true},route)
      await Promise.all(jobs)
      const r=await success('composite.execute.wait',{runId,timeoutMs:100},route),scope='headless-'+runId
      expect(r,JSON.stringify(r)).toMatchObject({status:'completed'})
      const result=r.outputs['out-'+outId]
      expect(result.kind).toBe('image');expect(result.mediaId).not.toBe(image.id)
      expect(result.mediaPath.startsWith('projects/'+scope+'/media/')).toBe(true)
      expect(inventory(scope)).toEqual([{id:result.mediaId,path:result.mediaPath}])
      expect(readFileSync(join(dir,result.mediaPath)).subarray(0,8).toString('hex')).toBe('89504e470d0a1a0a')
      expect(readFileSync(join(dir,image.path))).toEqual(bytes);expect(inventory(src)).toEqual(before);expect(inventory(other)).toEqual(otherBefore)
      expect(getCompositeRun(runId)?.run.inputValues).toEqual({'in-source':{kind:'media',mediaId:image.id}})
      expect(calls).toBe(1);expect(unexpectedOutputs).toBe(0)
      await expect(fmt(scope,image.id)).rejects.toThrow('不属于当前项目')
      closeDb()
      await expect(fmt(scope,image.id)).rejects.toThrow('不属于当前项目')
      expect(inventory(scope)).toHaveLength(1)
    } finally {restoreCrop()}
  },30000)
})

describe('E2 read authorizations are typed, local to the connection and active root run', () => {
  it.each(['cancelled','failed'] as const)('typed any, explicit port, private run scope, replacement and %s', async (status) => {
    const { bindHeadlessImageInputs, declaredHeadlessImageOwner } = await import('../src/main/media/headless-image-inputs')
    const built = build('e2-source-lifecycle',[node('shape:crop','image-crop')])
    if (!built.ok) throw Error('invalid fixture')
    const manifest = built.manifest
    manifest.inputs = [{ id:'source', label:'源', type:'any', cardinality:'one', required:true, targets:[{nodeId:manifest.graph.nodes[0]!.id,portId:'in-image'}] }]
    const owner = createProject('single scoped source').id
    const src = await saveBufferAsset(owner,createCanvas(3,3).toBuffer('image/png'),'.png','declared')
    const runId = randomUUID(), scope = 'headless-'+runId, hash = await compositeContentHash(manifest)
    const row = {id:runId,projectId:scope,capabilityId:manifest.capabilityId,capabilityVersion:manifest.version,contentHash:hash}
    createCompositeRun(row)
    const input = {portId:'in-source',value:{kind:'image',mediaId:src.id}}
    const source = () => declaredHeadlessImageOwner(scope,src.id)
    bindHeadlessImageInputs(runId,hash,manifest,[{...input,portId:'in-no-such-port'}]);expect(source()).toBeNull()
    bindHeadlessImageInputs(runId,hash,manifest,[{portId:'in-source',value:{kind:'json',data:input.value}},{portId:'in-source',value:{kind:'text',text:src.id}}]);expect(source()).toBeNull()
    bindHeadlessImageInputs(runId,hash+'different',manifest,[input]);expect(source()).toBeNull()
    bindHeadlessImageInputs(runId,hash,manifest,[input]);expect(source()).toBe(owner)
    bindHeadlessImageInputs(runId,hash,manifest,[]);expect(source()).toBeNull()
    bindHeadlessImageInputs(runId,hash,manifest,[input]);expect(source()).toBe(owner)
    const child = randomUUID()
    createCompositeRun({...row,id:child,projectId:'headless-'+child,parentRunId:runId,instanceNodeId:'shape:embedded'})
    bindHeadlessImageInputs(child,hash,manifest,[input]);expect(declaredHeadlessImageOwner('headless-'+child,src.id)).toBeNull()
    closeDb();expect(source()).toBeNull() // test never reinstates a human approval or auto-resumes a run
    bindHeadlessImageInputs(runId,hash,manifest,[input])
    expect(finishCompositeRun({runId,status})).toBe(true)
    expect(source()).toBeNull()
  })
})

it.each(['write-tmp-marker','write-tmp-lost','lost-after-save','false-marker-after-save','marker-with-journal','marker-with-tmp-file','marker-with-modified-file','marker-with-local-recovery','marker-with-recovery-tmp','marker-with-bak-tmp','marker-with-journal-tmp','marker-with-modified-backup','marker-with-commit-token','marker-active-changed','marker-index-mismatch','marker-index-name-change','stale-before-admission'] as const)('V07 exact public upgrade rollback proof / %s',async(mode)=>{
 const {mkdirSync,rmdirSync,existsSync,writeFileSync}=await import('node:fs')
 const {stageBatchSnapshot}=await import('../src/main/store/project-batch-journal')
 const {DesktopAccessError}=await import('../src/main/agent-access/desktop')
 const m=defaultFixture('triage-disk','text','fallback'),p=await persistedBoundProject(m,true)
 const next={...m,version:'2.0'},record=(await publishCompositeVersion(next)).record
 const base=openProject(p.id)!,nodes=base.nodes.map(n=>n.id!==p.nodeId?n:{...n,params:{...n.params,config:JSON.stringify({capabilityId:next.capabilityId,version:next.version,contentHash:record.contentHash})}})
 const path=join(dir,'projects',p.id,'project.json'),deny=path+'.tmp',originalBytes=readFileSync(path),originalBackup=readFileSync(path+'.bak')
 const events:string[]=[]
 const sidecarSuffixes={ 'marker-with-local-recovery':'.local-recovery', 'marker-with-recovery-tmp':'.local-recovery.tmp', 'marker-with-bak-tmp':'.bak.restore-tmp', 'marker-with-journal-tmp':'.batch-rollback.restore-tmp' } as const
 const sidecar=mode in sidecarSuffixes ? path + sidecarSuffixes[mode as keyof typeof sidecarSuffixes] : null
 let active=p.id
 app=new LocalAccessService({instanceId:'triage',appVersion:'qa',exportDirectory:join(dir,'exports'),activeProjectId:()=>active,
 desktop:{probeWorkbench:async()=>true,async run(request,admit){
  expect(request.action).toBe('graph-patch');const v=openProject(p.id)!.meta.graphVersion
  if(request.expectedGraphVersion!==v)throw new DesktopAccessError('REVISION_CONFLICT',false,'stale',v)
  expect(admit).toBeTypeOf('function');admit!(v);events.push('admitted')
  if(mode==='marker-with-journal'){
    stageBatchSnapshot(path,'unsettled-synthetic-writer',JSON.parse(originalBytes.toString('utf8')))
    throw new DesktopAccessError('COMPOSITE_REBIND_ROLLBACK_CANDIDATE',true)
  }
  if(sidecar){
    writeFileSync(sidecar,originalBytes)
    throw new DesktopAccessError('COMPOSITE_REBIND_ROLLBACK_CANDIDATE',true)
  }
  if(mode==='marker-active-changed'){
    active=createProject('unrelated project switched after admission').id
    throw new DesktopAccessError('COMPOSITE_REBIND_ROLLBACK_CANDIDATE',true)
  }
  if(mode==='marker-with-modified-backup'){
    const backup=JSON.parse(readFileSync(path+'.bak','utf8'));backup.meta.name='different backup'
    writeFileSync(path+'.bak',JSON.stringify(backup))
    throw new DesktopAccessError('COMPOSITE_REBIND_ROLLBACK_CANDIDATE',true)
  }
  if(mode==='marker-with-commit-token'){
    getDb().prepare('INSERT INTO project_batch_commits (project_id,token) VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET token=excluded.token').run(p.id,'different-durable-commit')
    throw new DesktopAccessError('COMPOSITE_REBIND_ROLLBACK_CANDIDATE',true)
  }
  if(mode==='marker-with-tmp-file'){
    writeFileSync(deny, Buffer.from('unreconciled partial write'))
    throw new DesktopAccessError('COMPOSITE_REBIND_ROLLBACK_CANDIDATE',true)
  }
  if(mode==='marker-with-modified-file'){
    const modified=JSON.parse(originalBytes.toString('utf8'));modified.nodes[0].title='other durable mutation'
    writeFileSync(path,JSON.stringify(modified))
    throw new DesktopAccessError('COMPOSITE_REBIND_ROLLBACK_CANDIDATE',true)
  }
  if(mode==='marker-index-name-change'){
    getDb().prepare('UPDATE projects SET name=? WHERE id=?').run('changed index name',p.id)
    throw new DesktopAccessError('COMPOSITE_REBIND_ROLLBACK_CANDIDATE',true)
  }
  if(mode==='marker-index-mismatch'){
    getDb().prepare('UPDATE projects SET graph_version=? WHERE id=?').run(v+1,p.id)
    throw new DesktopAccessError('COMPOSITE_REBIND_ROLLBACK_CANDIDATE',true)
  }
  if(mode==='write-tmp-marker'||mode==='write-tmp-lost'){
    mkdirSync(deny)
    await expect(saveProjectAsync({id:p.id,expectedGraphVersion:v,graph:{nodes,edges:base.edges,groups:base.groups}})).rejects.toMatchObject({phase:'write-tmp'})
    events.push('write-tmp-failed')
    // Desktop reply is the boundary under test; storage and the service are real.
    const code=mode==='write-tmp-marker'?'COMPOSITE_REBIND_ROLLBACK_CANDIDATE':'DESKTOP_LOST'
    throw new DesktopAccessError(code,true)
  }
  await saveProjectAsync({id:p.id,expectedGraphVersion:v,graph:{nodes,edges:base.edges,groups:base.groups}})
  events.push('saved');throw new DesktopAccessError(mode==='false-marker-after-save'?'COMPOSITE_REBIND_ROLLBACK_CANDIDATE':'DESKTOP_LOST',true)
 }}})
 const got=await call('composite.upgrade.apply',{projectId:p.id,nodeId:p.nodeId,nextManifest:next,expectedGraphVersion:mode==='stale-before-admission'?p.version-1:p.version})
 if(mode==='write-tmp-marker'||mode==='write-tmp-lost')rmdirSync(deny)
 expect(got.error?.retryable).toBe(false)
 if(mode==='marker-with-journal'){
   expect(events).toEqual(['admitted']);expect(existsSync(path+'.batch-rollback')).toBe(true);expect(readFileSync(path)).toEqual(originalBytes)
   expect(got).toMatchObject({status:'unknown',error:{code:'OUTCOME_UNKNOWN'}})
 } else if(sidecar||mode==='marker-active-changed'||mode==='marker-with-modified-backup'||mode==='marker-with-commit-token'){
   expect(events).toEqual(['admitted']);expect(readFileSync(path)).toEqual(originalBytes)
   if(sidecar)expect(readFileSync(sidecar)).toEqual(originalBytes)
   if(mode==='marker-active-changed')expect(active).not.toBe(p.id)
   if(mode==='marker-with-modified-backup')expect(JSON.parse(readFileSync(path+'.bak','utf8')).meta.name).toBe('different backup')
   if(mode==='marker-with-commit-token')expect(getDb().prepare('SELECT token FROM project_batch_commits WHERE project_id=?').get(p.id)).toEqual({token:'different-durable-commit'})
   expect(got).toMatchObject({status:'unknown',error:{code:'OUTCOME_UNKNOWN'}})
 } else if(mode==='marker-with-tmp-file'){
   expect(events).toEqual(['admitted']);expect(existsSync(deny)).toBe(true);expect(readFileSync(path)).toEqual(originalBytes)
   expect(got).toMatchObject({status:'unknown',error:{code:'OUTCOME_UNKNOWN'}})
 } else if(mode==='marker-with-modified-file'){
   expect(events).toEqual(['admitted']);expect(readFileSync(path)).not.toEqual(originalBytes)
   expect(getDb().prepare('SELECT graph_version FROM projects WHERE id=?').get(p.id)).toEqual({graph_version:p.version})
   expect(got).toMatchObject({status:'unknown',error:{code:'OUTCOME_UNKNOWN'}})
 } else if(mode==='marker-index-name-change'){
   expect(events).toEqual(['admitted']);expect(readFileSync(path)).toEqual(originalBytes)
   expect(getDb().prepare('SELECT name,graph_version FROM projects WHERE id=?').get(p.id)).toEqual({name:'changed index name',graph_version:p.version})
   expect(got).toMatchObject({status:'unknown',error:{code:'OUTCOME_UNKNOWN'}})
 } else if(mode==='marker-index-mismatch'){
   expect(events).toEqual(['admitted']);expect(readFileSync(path)).toEqual(originalBytes)
   expect(getDb().prepare('SELECT graph_version FROM projects WHERE id=?').get(p.id)).toEqual({graph_version:p.version+1})
   expect(got).toMatchObject({status:'unknown',error:{code:'OUTCOME_UNKNOWN'}})
 } else if(mode==='write-tmp-marker'||mode==='write-tmp-lost'){
   expect(events).toEqual(['admitted','write-tmp-failed']);expect(readFileSync(path)).toEqual(originalBytes);expect(openProject(p.id)).toEqual(base)
   expect(existsSync(path+'.batch-rollback')).toBe(false);expect(readFileSync(path+'.bak')).toEqual(originalBackup)
   expect(got).toMatchObject(mode==='write-tmp-marker'?{status:'failed',error:{code:'COMPOSITE_UPGRADE_ROLLED_BACK',phase:'patch-verify'}}:{status:'unknown',error:{code:'OUTCOME_UNKNOWN'}})
 } else if(mode==='lost-after-save'||mode==='false-marker-after-save'){
   expect(events).toEqual(['admitted','saved']);expect(openProject(p.id)?.meta.graphVersion).toBe(p.version+1)
   expect(readFileSync(path)).not.toEqual(originalBytes);expect(got).toMatchObject({status:'unknown',error:{code:'OUTCOME_UNKNOWN'}})
 } else {
   expect(events).toEqual([]);expect(readFileSync(path)).toEqual(originalBytes);expect(openProject(p.id)).toEqual(base)
   expect(got).toMatchObject({status:'failed',error:{code:'REVISION_CONFLICT'}})
 }
})

// Covers public admission against both real ledgers; a composite alone does not
// reproduce a desktop node run because its project-wide external task is also busy.
it.each([
  ['cli', 'running'], ['mcp', 'waiting-input'], ['cli', 'other-node'],
  ['mcp', 'other-project'], ['mcp', 'finished-owner'], ['cli', 'recovery'],
  ['cli', 'ordinary-write'], ['mcp', 'late-owner'], ['cli', 'late-other-node'], ['mcp', 'inactive-project']
] as const)('V07 busy parity %s/%s: precise instance refusal without admitting a write', async (client, mode) => {
  const a = defaultFixture('v07-parity', 'json', 'A'), p = await persistedBoundProject(a, true)
  const b = { ...a, version: '2.0' }, fixed = getVerifiedCompositeVersion(a.capabilityId, a.version)!
  await publishCompositeVersion(b)
  const before = openProject(p.id)!
  const late = mode.startsWith('late-'), otherNode = mode === 'other-node' || mode === 'late-other-node'
  const ownerProject = mode === 'other-project' ? createProject('other').id : p.id
  const claim = () => {
    const task = createExternalRun({ projectId: p.id, mode: 'single', nodeIds: [p.nodeId] })
    expect(reportExternalRun(task.id, 'running')?.status).toBe('running')
    createCompositeRun({ id: 'owner', projectId: ownerProject,
      instanceNodeId: otherNode ? 'shape:different' : p.nodeId,
      capabilityId: a.capabilityId, capabilityVersion: a.version, contentHash: fixed.contentHash })
    if (mode === 'waiting-input') expect(waitCompositeRun({ runId: 'owner', stepKey: 'n1' })).toBe(true)
    if (mode === 'finished-owner') expect(finishCompositeRun({ runId: 'owner', status: 'completed' })).toBe(true)
    if (mode === 'recovery') expect(saveRecoveryCopySync({ id: p.id, graph: { nodes: before.nodes, edges: before.edges, groups: before.groups } })).toBe(true)
    return task.id
  }
  let taskId = late ? '' : claim(), desktopCalls = 0
  app = new LocalAccessService({ instanceId: 'v07-parity', appVersion: 'test',
    exportDirectory: join(dir, 'exports'), activeProjectId: () => mode === 'inactive-project' ? null : p.id,
    desktop: { async ask() { throw Error('unexpected approval request') }, async run(req, admit) {
      desktopCalls++
      expect(late && req.action === 'graph-patch').toBe(true)
      taskId = claim()
      if (!admit) throw Error('missing admission')
      admit(p.version)
      throw Error('unexpected write admission')
    } } })
  const response = mode === 'ordinary-write'
    ? await call('project.rename', { projectId:p.id, name:'must not be saved', expectedGraphVersion:p.version }, client)
    : await call('composite.upgrade.apply', { projectId:p.id, nodeId:p.nodeId, nextManifest:b, expectedGraphVersion:p.version }, client)
  const scoped = mode === 'running' || mode === 'waiting-input' || mode === 'late-owner'
  expect(response).toMatchObject({ status:'failed', error: scoped
    ? { code:'UPGRADE_BLOCKED', detail:'RESOURCE_BUSY' }
    : { code:'RESOURCE_BUSY', phase: mode === 'recovery' ? 'recovery-ownership' : 'task-occupancy' } })
  expect(desktopCalls).toBe(late ? 1 : 0)
  closeDb()
  expect(openProject(p.id)).toEqual(before)
  expect(getExternalRun(taskId)?.status).toBe('running')
  expect(getCompositeRun('owner')?.run).toMatchObject({ projectId:ownerProject, capabilityVersion:'1.0',
    contentHash:fixed.contentHash, status:mode === 'finished-owner' ? 'completed' : mode === 'waiting-input' ? 'waiting-input' : 'running' })
})
