import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { IPC } from '../src/shared/contracts'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import type {DiagnosticsEventInput} from '../src/shared/observability'
import { ipcMain } from 'electron'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { pathToFileURL } from 'node:url'
import { createFlowRendererTrust } from '../src/main/agent-flow/flow-renderer-trust'
import { registerFlowAgentsIpc } from '../src/main/ipc/flow-agents.ipc'
import { resetFlowAgentAccessPortForTest } from '../src/main/agent-access/flow-bridge'
import { LocalAccessService } from '../src/main/agent-access/service'
import { getDb, closeDb } from '../src/main/store/db'
import { createProject, openProject, saveProject } from '../src/main/store/projects.repo'
import { FlowBuilderHost } from '../src/main/agent-flow/builder-host'
import { MethodPackageHost } from '../src/main/agent-flow/method-package-host'
import {
  exportMethodPackage,
  parseMethodPackage,
  type MethodPackage
} from '../src/main/agent-flow/method-package'
import { canonicalFlowJson } from '../src/shared/agent-flow/semantic-revision'
import { FlowGraphSchema, type FlowGraph } from '../src/shared/agent-flow/flow-graph'
import { pelicanGraph } from './harness/agent-flow/stage-workspace/pelican-graph'
vi.mock('electron', () => ({ app: {on:vi.fn()}, ipcMain:{handle:vi.fn(),on:vi.fn()} }))
let directory: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'fc-method-package-'))
  vi.stubEnv('CANVAS_DATA_DIR', directory)
})
afterEach(() => {
  resetFlowAgentAccessPortForTest()
  closeDb()
  vi.unstubAllEnvs()
  rmSync(directory, { recursive: true, force: true })
})
const PRIVATE = 'SYNTHETIC_PRIVATE_CANARY',
  SOURCE_MODEL = 'source-model-canary',
  SOURCE_GRAPH_ID = 'source-graph-canary',
  SOURCE_ROLE = 'source-role-canary',
  DEF_ID = 'method-definition'
const newModel = 'target-selected-model',
  newProcessing = 'target::selected-processing'
function graph(source: boolean): FlowGraph {
  const g = pelicanGraph({
    agent: source ? SOURCE_MODEL : newModel,
    board: source ? SOURCE_MODEL + '::processing' : newProcessing
  })
  const label = source ? PRIVATE : 'Target draft'
  g.graphId = source ? SOURCE_GRAPH_ID : 'target-draft'
  g.name = label
  g.goal = label + ' task'
  g.roles = [
    {
      roleId: source ? SOURCE_ROLE : 'target-reviewer',
      name: label + ' owner',
      description: label + ' review instructions'
    }
  ]
  for (const n of g.nodes) {
    n.title = label + ' title'
    n.goal = label + ' goal'
    n.completion = label + ' completion'
    if (n.nodeId === 'script' || n.nodeId === 'role') n.humanRole = g.roles[0].roleId
    if (n.nodeId === 'role') n.professional!.method = { instructions: label + ' method' }
    for (const s of n.scopedInputs?.selectors ?? []) {
      if (source) s.path = 'proposal.' + PRIVATE + '.' + s.path
      s.purpose = label + ' binding'
    }
  }
  return FlowGraphSchema.parse(g)
}
function getField(g: FlowGraph, field: string): unknown {
  let value: unknown = g
  for (const key of field.split('.')) value = (value as Record<string, unknown>)[key]
  return value
}
function values(p: MethodPackage): Record<string, unknown> {
  const target = graph(false)
  return Object.fromEntries(p.slots.map((s) => [s.id, getField(target, s.field)]))
}
function rehash(p: MethodPackage): MethodPackage {
  const { contentHash: _old, ...body } = p
  return {
    ...body,
    contentHash: 'sha256:' + createHash('sha256').update(canonicalFlowJson(body)).digest('hex')
  }
}
function fixture() {
  const src = createProject('Source ' + PRIVATE).id,
    dst = createProject('Target clean').id
  for (const id of [src, dst])
    expect(saveProject({ id, expectedGraphVersion: 0, tldrawSnapshot: { store: {} } })).toEqual({
      graphVersion: 1
    })
  let active = src,
    calls = 0
  const db = getDb()
  for(const id of [src,dst])db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)').run('stageWorkspaceV1:'+id,'true')
  const builder = new FlowBuilderHost(
    db,
    openProject,
    (id) => active === id,
    async () => {
      calls++
      throw Error('UNEXPECTED_MODEL_CALL')
    }
  )
  const host = new MethodPackageHost(db, {
    readProject: openProject,
    isActive: (id) => active === id,
    builder,
    assertTargetGraph: async () => {}, // narrow injected policy fixture; production policy checked separately
    admitTargetBinding: (projectId, s, v) =>
      projectId === dst &&
      (s.kind !== 'model' ||
        (s.field.endsWith('expectedModelKey') ? v === newProcessing : v === newModel)) &&
      (s.kind !== 'feature' || v === 'text.process')
  })
  const version = host.definitions.publishGraph({
    projectId: src,
    definitionId: DEF_ID,
    name: 'Source ' + PRIVATE,
    graph: graph(true)
  })
  const selector = {
    projectId: src,
    definitionId: version.definitionId,
    version: version.version,
    contentHash: version.contentHash
  }
  const count = (
    table: 'flow_builds' | 'flow_coordination_runs' | 'flow_agent_tasks',
    projectId: string
  ) =>
    (
      db.prepare('SELECT COUNT(*) AS n FROM ' + table + ' WHERE project_id=?').get(projectId) as {
        n: number
      }
    ).n
  return {
    src,
    dst,
    host,
    db,
    builder,
    selector,
    version,
    count,
    setActive: (id: string) => {
      active = id
    },
    calls: () => calls
  }
}
describe('D7 real immutable definition to isolated target preview', () => {
  it('private source content and IDs do not appear in exported reusable structure', () => {
    const f = fixture(),
      original = f.host.definitions.getGraph(f.src, DEF_ID, 1)!,
      before = JSON.stringify(original)
    expect(before).toContain(PRIVATE)
    expect(before).toContain(SOURCE_MODEL)
    const p = f.host.exportVersion(f.selector),
      bytes = JSON.stringify(p)
    for (const marker of [
      PRIVATE,
      SOURCE_MODEL,
      SOURCE_GRAPH_ID,
      SOURCE_ROLE,
      f.src,
      DEF_ID,
      f.version.contentHash
    ])
      expect(bytes).not.toContain(marker)
    expect(p.template.nodes).toHaveLength(8)
    expect(p.template.edges).toHaveLength(9)
    expect(p.capabilities.map((c) => c.id).sort()).toEqual(['ai-process', 'text-pass'])
    expect(p.template.nodes.at(-1)?.params?.jsonSchema).toEqual({ id: 'prompt.bundle', version: 1 })
    expect(p.slots.some((s) => s.kind === 'model')).toBe(true)
    expect(p.slots.some((s) => s.kind === 'field')).toBe(true)
    expect(parseMethodPackage(p)).toEqual(p)
    expect(JSON.stringify(f.host.definitions.getGraph(f.src, DEF_ID, 1))).toBe(before)
    expect(f.count('flow_builds', f.src)).toBe(0)
    expect(f.calls()).toBe(0)
  })
  it('new host namespace and graph, exact replay, cancellation leaves disk and runs unchanged', async () => {
    const f = fixture(),
      p = f.host.exportVersion(f.selector),
      before = JSON.stringify(openProject(f.dst))
    f.setActive(f.dst)
    const q = { projectId: f.dst, requestId: 'request-one', methodPackage: p, bindings: values(p) }
    const preview = await f.host.importPreview(q)
    expect(preview.state).toBe('preview')
    expect(preview.projectId).toBe(f.dst)
    expect(preview.graph.nodes).toHaveLength(8)
    expect(preview.graph.edges).toHaveLength(9)
    const ids = new Set(preview.graph.nodes.map((n) => n.nodeId)),
      roles = new Set(preview.graph.roles!.map((r) => r.roleId))
    expect(f.version.graph.nodes.some((n) => ids.has(n.nodeId))).toBe(false)
    expect(
      preview.graph.nodes
        .filter((n) => n.kind === 'agent')
        .every((n) => n.modelDefinitionId === newModel)
    ).toBe(true)
    for (const n of preview.graph.nodes) {
      if (n.humanRole) expect(roles.has(n.humanRole)).toBe(true)
      if (n.toolOf) expect(ids.has(n.toolOf)).toBe(true)
      for (const id of n.allowedNodeIds ?? []) expect(ids.has(id)).toBe(true)
      for (const s of n.scopedInputs?.selectors ?? []) {
        expect(ids.has(s.sourceStageKey)).toBe(true)
        if (s.consumer.kind !== 'model') expect(ids.has(s.consumer.nodeId)).toBe(true)
      }
    }
    for (const e of preview.graph.edges) {
      expect(ids.has(e.from.nodeId)).toBe(true)
      expect(ids.has(e.to.nodeId)).toBe(true)
    }
    expect(JSON.stringify(preview)).not.toContain(PRIVATE)
    expect(JSON.stringify(preview)).not.toContain(SOURCE_MODEL)
    expect(await f.host.importPreview(q)).toEqual(preview)
    await expect(
      f.host.importPreview({ ...q, bindings: { ...q.bindings, [p.slots[0].id]: 'New title' } })
    ).rejects.toMatchObject({ code: 'REQUEST_ID_CONFLICT' })
    expect(f.count('flow_builds', f.dst)).toBe(1)
    expect(
      (await f.builder.discardGraph({ projectId: f.dst, buildId: preview.buildId })).state
    ).toBe('discarded')
    // The original host safely returns the discarded DTO, never an authorizable preview.
    expect(
      (await f.builder.authorizeGraph({ projectId: f.dst, buildId: preview.buildId })).state
    ).toBe('discarded')
    await expect(
      f.builder.confirmGraph({ projectId: f.dst, buildId: preview.buildId })
    ).rejects.toMatchObject({ code: 'FLOW_BUILD_UNCONFIRMED' })
    expect(JSON.stringify(openProject(f.dst))).toBe(before)
    expect(f.count('flow_coordination_runs', f.dst)).toBe(0)
    expect(f.count('flow_agent_tasks', f.dst)).toBe(0)
    expect(f.calls()).toBe(0)
    const second = await f.host.importPreview({ ...q, requestId: 'request-two' })
    expect(second.buildId).not.toBe(preview.buildId)
    expect(second.graph.nodes.some((n) => ids.has(n.nodeId))).toBe(false)
  })
  it('missing binding, old model, active project, incorrect digest and forged metadata fail before any proposal', async () => {
    const f = fixture()
    expect(() =>
      f.host.exportVersion({ ...f.selector, contentHash: 'sha256:' + '0'.repeat(64) })
    ).toThrow('METHOD_DEFINITION_VERSION_MISMATCH')
    const p = f.host.exportVersion(f.selector)
    f.setActive(f.dst)
    expect(() => f.host.exportVersion(f.selector)).toThrow('FLOW_PROJECT_INACTIVE')
    const q = { projectId: f.dst, requestId: 'bad-request', methodPackage: p, bindings: values(p) }
    const missing = { ...q.bindings }
    delete missing[p.slots[0].id]
    await expect(f.host.importPreview({ ...q, bindings: missing })).rejects.toThrow(
      'METHOD_BINDING_REQUIRED:'
    )
    const model = p.slots.find((s) => s.kind === 'model')!
    await expect(
      f.host.importPreview({ ...q, bindings: { ...q.bindings, [model.id]: SOURCE_MODEL } })
    ).rejects.toThrow('METHOD_BINDING_FORBIDDEN:')
    const forged = structuredClone(p)
    forged.template.goal = PRIVATE
    await expect(f.host.importPreview({ ...q, methodPackage: rehash(forged) })).rejects.toThrow(
      'METHOD_PACKAGE_INVALID'
    )
    const digest = structuredClone(p)
    digest.capabilities[0].contractHash = 'sha256:' + 'a'.repeat(64)
    await expect(f.host.importPreview({ ...q, methodPackage: rehash(digest) })).rejects.toThrow(
      'METHOD_PACKAGE_INVALID'
    )
    await expect(
      f.host.importPreview({ ...q, methodPackage: { ...p, history: [PRIVATE] } })
    ).rejects.toThrow()
    expect(f.count('flow_builds', f.dst)).toBe(0)
    expect(f.count('flow_coordination_runs', f.dst)).toBe(0)
    expect(f.calls()).toBe(0)
  })
  it('materialized source carriers need a separate portable contract', () => {
    const g = graph(true)
    g.nodes[0].carrierNodeId = 'shape:old-materialized-carrier'
    expect(() => exportMethodPackage(g)).toThrow()
  })
})

describe('D7 versioned text-only method', () => {
  it('new project keeps a same-named existing shape; V2 definition does not mutate export of V1', async () => {
    const f = fixture()
    const text = (privateSource: boolean) =>
      FlowGraphSchema.parse({
        schemaVersion: 1,
        inputProtocol: 'scoped-v2',
        graphId: 'text-recipe',
        name: privateSource ? PRIVATE : 'Text result',
        goal: privateSource ? PRIVATE : 'Prepare a result',
        nodes: [
          {
            nodeId: 'same',
            kind: 'human-task',
            participation: 'human',
            title: privateSource ? PRIVATE : 'Input',
            goal: 'Supply text',
            completion: 'One text',
            humanOutputType: 'text',
            scopedInputs: { selectors: [], budgetBytes: 1024 }
          },
          {
            nodeId: 'format',
            kind: 'capability',
            participation: 'autonomous',
            title: 'Format',
            goal: 'Format text',
            completion: 'One text',
            capability: 'text-template@1',
            params: {
              operation: 'template',
              template: privateSource ? PRIVATE + ' {{value}}' : 'Result: {{value}}'
            },
            scopedInputs: {
              selectors: [
                {
                  sourceStageKey: 'same',
                  sourcePortId: 'out-text',
                  path: 'text',
                  required: true,
                  as: 'text',
                  consumer: { kind: 'tool', nodeId: 'format', targetPortId: 'in-value' }
                }
              ],
              budgetBytes: 2048
            }
          }
        ],
        edges: [
          {
            from: { nodeId: 'same', portId: 'out-text' },
            to: { nodeId: 'format', portId: 'in-value' }
          }
        ],
        entry: 'same',
        exits: ['format'],
        budgets: { maxSteps: 8, maxActiveMs: 60000 }
      })
    const v1 = f.host.definitions.publishGraph({
      projectId: f.src,
      definitionId: 'text-method',
      name: 'text-v1',
      graph: text(true)
    })
    const p1 = f.host.exportVersion({
      projectId: f.src,
      definitionId: 'text-method',
      version: 1,
      contentHash: v1.contentHash
    })
    const v2 = f.host.definitions.publishGraph({
      projectId: f.src,
      definitionId: 'text-method',
      name: 'text-v2',
      graph: text(false)
    })
    expect(v2.version).toBe(2)
    expect(f.host.definitions.getGraph(f.src, 'text-method', 1)).toEqual(v1)
    expect(
      f.host.exportVersion({
        projectId: f.src,
        definitionId: 'text-method',
        version: 1,
        contentHash: v1.contentHash
      })
    ).toEqual(p1)
    expect(JSON.stringify(p1)).not.toContain(PRIVATE)
    f.setActive(f.dst)
    expect(
      saveProject({
        id: f.dst,
        expectedGraphVersion: 1,
        tldrawSnapshot: {
          store: {
            'shape:same': {
              id: 'shape:same',
              type: 'node-card',
              x: 0,
              y: 0,
              props: { nodeType: 'text', w: 340, h: 260, text: 'existing target', config: '{}' }
            }
          }
        }
      })
    ).toEqual({ graphVersion: 2 })
    const before = JSON.stringify(openProject(f.dst)),
      target = text(false)
    const bindings = Object.fromEntries(p1.slots.map((s) => [s.id, getField(target, s.field)]))
    const preview = await f.host.importPreview({
      projectId: f.dst,
      requestId: 'text-rebind',
      methodPackage: p1,
      bindings
    })
    expect(preview.nodes.some((n) => n.id === 'shape:same')).toBe(false)
    expect(preview.graph.nodes[1].params).toEqual({
      operation: 'template',
      template: 'Result: {{value}}'
    })
    expect(preview.graph.nodes.every((n) => n.kind !== 'agent' && n.kind !== 'review')).toBe(true)
    expect(f.calls()).toBe(0)
    expect(JSON.stringify(openProject(f.dst))).toBe(before)
    expect(f.count('flow_coordination_runs', f.dst)).toBe(0)
  })
})


describe('D7 installed method host and common external access service',()=>{
  it('desktop main-frame export/inspect/import match the registry output; target catalog metadata has no secrets and preview never edits canvas',async()=>{
    const f=fixture()
    let active=f.src
    const rendererFile=resolve('synthetic/out/renderer/index.html'), rendererUrl=pathToFileURL(rendererFile).href
    const frame={url:rendererUrl},wc={mainFrame:frame,getURL:()=>frame.url}
    const w={webContents:wc,isDestroyed:()=>false}
    const events:DiagnosticsEventInput[]=[]
    setGatewayEventSink({emit(e){if(e)events.push(e)}})
    try{
      registerFlowAgentsIpc(()=>w as never,{ledger:new FlowCommandLedger(f.db,openProject),isActive:id=>id===active,deliver:async()=>{throw Error('unexpected command')}}, undefined, createFlowRendererTrust({kind:'file',path:rendererFile}))
      const invoke=(channel:string,raw:unknown,source:unknown={sender:wc,senderFrame:frame})=>{
        const row=vi.mocked(ipcMain.handle).mock.calls.findLast(([c])=>c===channel)
        expect(row).toBeDefined()
        return row![1](source as never,raw)
      }
      const source=await invoke(IPC.flowAgents.methodExport,f.selector)
      expect(source.ok).toBe(true)
      const pkg=source.data as MethodPackage
      expect(pkg).toEqual(f.host.exportVersion(f.selector))
      expect(JSON.stringify(pkg)).not.toContain(PRIVATE)
      expect(await invoke(IPC.flowAgents.methodExport,f.selector,{sender:wc,senderFrame:{url:frame.url}})).toMatchObject({ok:false,error:{code:'FLOW_SENDER_REJECTED'}})
      for (const invalidPage of [pathToFileURL(resolve('synthetic/out/main/renderer/index.html')).href,rendererUrl+'?different','http://127.0.0.1:4173/']) {
        frame.url=invalidPage
        expect(await invoke(IPC.flowAgents.methodExport,f.selector)).toMatchObject({ok:false,error:{code:'FLOW_SENDER_REJECTED'}})
      }
      frame.url=rendererUrl+'#route'
      expect(await invoke(IPC.flowAgents.methodExport,f.selector,{sender:{mainFrame:frame},senderFrame:frame})).toMatchObject({ok:false,error:{code:'FLOW_SENDER_REJECTED'}})
      expect(await invoke(IPC.flowAgents.methodExport,f.selector)).toMatchObject({ok:true})
      active=f.dst
      const catalog=new SqliteModelHost(f.db)
      await catalog.saveConnection({id:'target',name:'Synthetic target',protocol:'openai-compatible',baseUrl:'http://127.0.0.1:9/v1'})
      for(const [id,modelId] of [[newModel,'agent-model'],['target-board','selected-processing']])
        catalog.saveModel({id,connectionId:'target',modelId,name:id,
          capabilities:[{operation:'text.generate',asynchronous:false,streaming:false,acceptedAssetKinds:[],producedAssetKinds:[],controls:{}}]})
      const input={projectId:f.dst,methodPackage:pkg}
      const secret=vi.spyOn(SqliteModelHost.prototype,'readSecretForRequest')
      const before=JSON.stringify(openProject(f.dst))
      const missing=await invoke(IPC.flowAgents.methodInspect,input)
      expect(missing).toMatchObject({ok:true,data:{options:{agents:[],processors:[],features:[]}}})
      catalog.saveAgentToolCallingValidation({connectionId:'target',modelDefinitionId:newModel,snapshot:{status:'verified'},expectedConnectionRevision:0,expectedModelRevision:0})
      const date=new Date().toISOString()
      await catalog.saveValidation({connectionId:'target',modelDefinitionId:'target-board',operation:'text.generate',status:'verified',checkedAt:date,verifiedAt:date})
      catalog.saveBinding({featureKey:'text.process',connectionId:'target',modelDefinitionId:'target-board',operation:'text.generate'})
      const ready=await invoke(IPC.flowAgents.methodInspect,input)
      expect(ready).toMatchObject({ok:true,data:{methodPackage:pkg,options:{agents:[{id:newModel}],processors:[{id:newProcessing}],features:[{id:'text.process'}]}}})
      expect(JSON.stringify(ready)).not.toContain('127.0.0.1')
      const q={...input,requestId:'gui-target-preview',bindings:values(pkg)}
      const proposal=await invoke(IPC.flowAgents.methodImportPreview,q)
      expect(proposal).toMatchObject({ok:true,data:{projectId:f.dst,buildId:expect.stringMatching(/^graph-/)}})
      expect(await invoke(IPC.flowAgents.methodImportPreview,q)).toEqual(proposal)
      expect(JSON.stringify(openProject(f.dst))).toBe(before)
      expect(f.count('flow_builds',f.dst)).toBe(1);expect(f.count('flow_coordination_runs',f.dst)).toBe(0)
      expect(secret).not.toHaveBeenCalled();secret.mockRestore()
      const e=events.filter(e=>e.attributes?.phase==='method-import')
      expect(e.filter(e=>e.event==='agent.desktop.started')).toHaveLength(2)
      expect(e.filter(e=>e.event==='agent.desktop.completed')).toHaveLength(2)
      for(const leaked of [PRIVATE,'127.0.0.1','target-preview',newProcessing])expect(JSON.stringify(e)).not.toContain(leaked)
    }finally{setGatewayEventSink(null)}
  })
  it('exports only the saved version; requires real target catalog pins for imports; valid import saves only a preview',async()=>{
    const f=fixture()
    let active=f.src
    const deliver=vi.fn(async()=>{throw Error('UNEXPECTED_EXECUTION')})
    registerFlowAgentsIpc(()=>null,{ledger:new FlowCommandLedger(f.db,openProject),isActive:id=>id===active,deliver})
    const service=new LocalAccessService({instanceId:randomUUID(),appVersion:'d7-local',exportDirectory:join(directory,'exports'),activeProjectId:()=>active})
    const call=(operationId:string,input:unknown,key=Date.now()+':'+randomUUID())=>service.dispatch({apiVersion:1,operationVersion:1,operationId,input,
      requestId:randomUUID(),expectedDataStoreId:service.dataStoreId,
      ...(operationId==='flowMethod.importPreview'?{idempotencyKey:key}: {})})
    const result=await call('flowMethod.export',f.selector)
    expect(result).toMatchObject({status:'completed'})
    const pkg=(result.data as {methodPackage:MethodPackage}).methodPackage
    expect(JSON.stringify(pkg)).not.toContain(PRIVATE)
    active=f.dst
    const catalog=new SqliteModelHost(f.db)
    const secret=vi.spyOn(SqliteModelHost.prototype,'readSecretForRequest')
    const snapshot=JSON.stringify(openProject(f.dst))
    const query={projectId:f.dst,requestId:'target-preview',methodPackage:pkg,bindings:values(pkg)}
    expect(await call('flowMethod.importPreview',query)).toMatchObject({status:'failed',error:{code:'AGENT_MODEL_UNAVAILABLE'}})
    expect(f.count('flow_builds',f.dst)).toBe(0)
    await catalog.saveConnection({id:'target',name:'synthetic catalog',protocol:'openai-compatible',baseUrl:'http://127.0.0.1:9/v1'})
    for(const [id,modelId] of [[newModel,'agent-model'],['target-board','selected-processing']]){
      catalog.saveModel({id,connectionId:'target',modelId,name:'local '+id,
        capabilities:[{operation:'text.generate',asynchronous:false,streaming:false,acceptedAssetKinds:[],producedAssetKinds:[],controls:{}}]})
    }
    expect(await call('flowMethod.importPreview',query)).toMatchObject({status:'failed',error:{code:'AGENT_MODEL_TOOL_UNVERIFIED'}})
    // Synthetic catalog records, not a provider validation or a human approval.
    catalog.saveAgentToolCallingValidation({connectionId:'target',modelDefinitionId:newModel,snapshot:{status:'verified'},expectedConnectionRevision:0,expectedModelRevision:0})
    expect(await call('flowMethod.importPreview',query)).toMatchObject({status:'failed',error:{code:'METHOD_TARGET_BINDING_UNAVAILABLE'}})
    const now=new Date().toISOString()
    await catalog.saveValidation({connectionId:'target',modelDefinitionId:'target-board',operation:'text.generate',status:'verified',checkedAt:now,verifiedAt:now})
    catalog.saveBinding({featureKey:'text.process',connectionId:'target',modelDefinitionId:'target-board',operation:'text.generate'})
    const modelSlot=pkg.slots.find(s=>s.field.endsWith('expectedModelKey'))!
    expect(await call('flowMethod.importPreview',{...query,bindings:{...query.bindings,[modelSlot.id]:'source::model'}})).toMatchObject({status:'failed',error:{code:'METHOD_TARGET_BINDING_UNAVAILABLE'}})
    expect(f.count('flow_builds',f.dst)).toBe(0)
    const replayKey=Date.now()+':'+randomUUID()
    const good=await call('flowMethod.importPreview',query,replayKey)
    expect(good).toMatchObject({status:'completed',data:{projectId:f.dst,preview:{state:'preview'}}})
    expect(await call('flowMethod.importPreview',query)).toMatchObject({status:'completed',data:good.data})
    expect(JSON.stringify(good.data)).not.toContain(PRIVATE)
    expect(f.count('flow_builds',f.dst)).toBe(1)
    expect(f.count('flow_coordination_runs',f.dst)).toBe(0)
    expect(f.count('flow_agent_tasks',f.dst)).toBe(0)
    expect(JSON.stringify(openProject(f.dst))).toBe(snapshot)
    f.db.prepare('UPDATE settings SET value=? WHERE key=?').run('false','stageWorkspaceV1:'+f.dst)
    expect(await call('flowMethod.importPreview',query,replayKey)).toMatchObject({status:'failed',error:{code:'WORKSPACE_DISABLED'}})
    // The second production builder uses its own active-window accessor; point
    // it at the same target as the registered main host before testing flag denial.
    f.setActive(f.dst)
    const id=(good.data as {preview:{buildId:string}}).preview.buildId
    await expect(f.builder.authorizeGraph({projectId:f.dst,buildId:id})).rejects.toMatchObject({code:'WORKSPACE_DISABLED'})
    expect(JSON.stringify(openProject(f.dst))).toBe(snapshot)
    expect((await f.builder.previewGraph({projectId:f.dst,buildId:id}))?.state).toBe('preview')
    active=f.src
    expect(await call('flowMethod.importPreview',query,replayKey)).toMatchObject({status:'failed',error:{code:'FLOW_PROJECT_INACTIVE'}})
    active=f.dst
    f.db.prepare('UPDATE settings SET value=? WHERE key=?').run('true','stageWorkspaceV1:'+f.dst)
    expect((await f.builder.discardGraph({projectId:f.dst,buildId:id})).state).toBe('discarded')
    const current=f.db.prepare('SELECT body_json FROM flow_builds WHERE project_id=? AND build_id=?').pluck().get(f.dst,id)
    expect(await call('flowMethod.importPreview',query,replayKey)).toMatchObject({status:'completed',data:{projectId:f.dst,preview:{buildId:id,state:'discarded'}}})
    expect(f.db.prepare('SELECT body_json FROM flow_builds WHERE project_id=? AND build_id=?').pluck().get(f.dst,id)).toEqual(current)
    expect(f.count('flow_builds',f.dst)).toBe(1)
    // A missing durable preview cannot be recreated from a stale cached result.
    f.db.prepare('DELETE FROM flow_builds WHERE project_id=? AND build_id=?').run(f.dst,id)
    expect(await call('flowMethod.importPreview',query,replayKey)).toMatchObject({status:'failed',error:{code:'NOT_FOUND'}})
    expect(f.count('flow_builds',f.dst)).toBe(0)
    expect(JSON.stringify(openProject(f.dst))).toBe(snapshot)
    expect(deliver).not.toHaveBeenCalled()
    expect(secret).not.toHaveBeenCalled()
    secret.mockRestore()
  })
})
