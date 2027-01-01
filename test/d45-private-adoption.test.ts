// @vitest-environment jsdom
// D4 real temporary SQLite/SDK+synthetic native port. NOT a real owner acceptance.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type Database from 'better-sqlite3'
import type { ServerResponse } from 'node:http'
import { StageRevisionHost } from '../src/main/agent-flow/stage-revision-host'
import { StageWorkspaceHost,stageWorkspaceFlagKey } from '../src/main/agent-flow/stage-workspace-host'
import { WorkspaceTransportAccess } from '../src/main/agent-flow/workspace-transport-access'
import { FlowCollaborationStore } from '../src/main/agent-flow/collaboration-store'
import { FlowTaskStore,agentThread } from '../src/main/agent-flow/task-store'
import type { StageRevisionConfirmation } from '../src/main/agent-flow/stage-revision-host'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { verifyD4EntryAdoption } from './helpers/flow-revision-entry-evidence'
import { verifyD4HistoryEntries } from './helpers/flow-revision-history-entry-evidence'
import { materializePelican } from './helpers/pelican-qa-materialize'
import { projectSemanticRevision } from '../src/main/agent-flow/command-intent'
import { graphCanvasVersion } from '../src/main/agent-flow/graph-canvas-version'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import { admitHumanTaskSubmission } from '../src/shared/agent-flow/human-task-submission'
import { HumanTaskInstanceSchema } from '../src/shared/agent-flow/node-contracts'
import { startChat } from '../src/main/gateway/chat'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import type { GatewayEvent } from '../src/shared/contracts'
import {
  mount,
  projectId,
  sendTool,
  shapeId,
  useNodeFetchAbortSignals
} from './helpers/agent-flow-minimum-input-fixture'
import { pelicanGraph, QA_CARD } from './harness/agent-flow/stage-workspace/pelican-graph'
import { FlowGraphSchema,validateFlowGraph } from '../src/shared/agent-flow/flow-graph'

const state = vi.hoisted(() => ({ db: null as Database.Database | null, root: '' }))
function fixtureDb(): Database.Database {
  if (!state.db) throw Error('fixture not mounted')
  return state.db
}
vi.mock('../src/main/store/db', async (original) => ({
  ...(await original<typeof import('../src/main/store/db')>()),
  getDataDir: () => state.root,
  getDb: fixtureDb,
  // db.ts's exported settings helpers close over its module-private getDb.
  // Keep settings and operation receipts on the same real temporary SQLite,
  // not a second app.db/WAL handle invisible to the fixture's teardown.
  getSetting: (key: string): string | null => {
    const row = fixtureDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      { value: string } | undefined
    return row?.value ?? null
  },
  setSetting: (key: string, value: string): void => {
    fixtureDb().prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(key, value)
  }
}))
beforeEach(useNodeFetchAbortSignals)
afterEach(() => {
  vi.unstubAllEnvs()
  state.db = null
  state.root = ''
})
const scope = ['role', 'scene', 'prop'] as const
const connection = 'pelican-local',
  model = 'fixture-text',
  key = connection + '::' + model
function emitReply(res: ServerResponse, data: unknown, i: number) {
  const s = (delta: object, finish_reason: string | null) =>
    'data: ' +
    JSON.stringify({
      id: 'pelican-' + i,
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason }]
    }) +
    '\n\n'
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(
    s({ role: 'assistant', content: JSON.stringify(data) }, null) +
      s({}, 'stop') +
      'data: [DONE]\n\n'
  )
}
it.each(['A','afterA','afterB','afterProjection','race','history','current_gate','json_contract','withdrawal'] as const)('D4 synthetic real SQLite/SDK role revision and %s', async (cut) => {
  const sent: { key: string; raw: string }[] = [],
    boards: string[] = [],
    reachErrors: string[] = []
  let mediaSubmissions = 0
  const jsonContract=cut==='json_contract'
  const rawGraph=pelicanGraph()
  if(jsonContract){
    // Use real AI Processing JSON output instead of the role's text passthrough.
    // Other branches, exact role gate, immutable output/board join and local SDK remain real.
    rawGraph.graphId='pelican-json-01'
    const role=rawGraph.nodes.find(n=>n.nodeId==='role')!,tool=rawGraph.nodes.find(n=>n.nodeId==='role-tool')!,board=rawGraph.nodes.find(n=>n.nodeId==='board')!
    role.professional={profile:'professional-v1',approval:'human',outputs:[{portId:'out-json',kind:'json',minCount:1,maxCount:1,schemaRef:{id:'prompt.bundle',version:1}}]}
    tool.capability='ai-process@1';tool.params={featureKey:'text.process',expectedModelKey:key,requestBudgetBytes:12288,jsonSchema:{id:'prompt.bundle',version:1},mode:'json',maxTokens:1024}
    // Correct physical ports: a JSON link must feed a JSON slot. The role model
    // receives only the declared text property; the tool receives one role object.
    for(const selector of role.scopedInputs!.selectors){
      if(selector.consumer.kind==='tool'){selector.consumer.targetPortId='in-json';selector.as='json'}
      else if(selector.consumer.kind==='model')selector.path='proposal.role.prompt'
    }
    for(const selector of board.scopedInputs!.selectors)if(selector.sourceStageKey==='role'){
      selector.sourcePortId='out-json';selector.path='';selector.as='json'
      if(selector.consumer.kind==='tool')selector.consumer.targetPortId='in-json'
    }
    for(const edge of rawGraph.edges){if(edge.to.nodeId==='role-tool')edge.to.portId='in-json';if(edge.from.nodeId==='role'&&edge.to.nodeId==='board'){edge.from.portId='out-json';edge.to.portId='in-json'}}
    // The first attempt really failed these two forbidden physical edges; keep them
    // as regression negatives, not a product compatibility relaxation.
    const bad=structuredClone(rawGraph)
    for(const edge of bad.edges)if(edge.to.nodeId==='role-tool'||edge.from.nodeId==='role'&&edge.to.nodeId==='board')edge.to.portId='in-text'
    // A mismatched selector/edge fails at the first shared schema boundary.
    expect(()=>FlowGraphSchema.parse(bad)).toThrow('Scoped selector must identify exactly one actual source-port to consumer edge')
    // Now align the selectors to the still-illegal ports to exercise the independent
    // physical graph type boundary, rather than bypassing the first validation layer.
    for(const step of bad.nodes){
      if(step.nodeId==='role')for(const selector of step.scopedInputs!.selectors)if(selector.consumer.kind==='tool'){
        selector.consumer.targetPortId='in-text';selector.path='proposal.role.prompt';selector.as='text'
      }
      if(step.nodeId==='board')for(const selector of step.scopedInputs!.selectors)if(selector.sourceStageKey==='role'&&selector.consumer.kind==='tool'){
        selector.consumer.targetPortId='in-text';selector.path='prompt';selector.as='text'
      }
    }
    const illegal=validateFlowGraph(FlowGraphSchema.parse(bad))
    expect(illegal.ok).toBe(false)
    if(!illegal.ok)expect(illegal.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({code:'PORT_TYPE_MISMATCH',nodeId:'script'}),
      expect.objectContaining({code:'PORT_TYPE_MISMATCH',nodeId:'role'})
    ]))
  }
  const graph=FlowGraphSchema.parse(rawGraph)
  let roleJsonCalls=0
  let expectedRole=QA_CARD.proposal.role
  let race=false
  const opts:NonNullable<Parameters<typeof mount>[1]> = {
    beforeRevisionProjection:(shape)=>{if(race){const result=JSON.parse(String(shape.meta.nodeResult));result.outputs['out-text']={kind:'text',text:'独立编辑：不能覆盖'};shape.meta.nodeResult=JSON.stringify(result)}},
    buildPersistedProject: async(db,directory)=>{
      state.db=db; state.root=directory; vi.stubEnv('CANVAS_DATA_DIR',directory)
      const loaded=await materializePelican(projectId,()=>{},graph)
      return loaded.file
    },
    scopedModel: (url, assets, taskId) => {
      const t = createScopedAgentFetchTransport(
        (fetch) =>
          createOpenAICompatible({ name: 'pelican', baseURL: url, fetch }).chatModel('fixture'),
        fetch
      )
      return new AgentSdkModel(
        t.model,
        projectId,
        assets,
        { traceId: 'pelican-qa', taskId },
        undefined,
        t
      )
    },
    providers: [
      {
        id: connection,
        name: '离线验收',
        specId: 'relay',
        baseURL: 'http://127.0.0.1',
        createdAt: 1,
        hasApiKey: true,
        models: [{ id: model, modality: 'text', operations: ['text.generate'] }]
      }
    ],
    respond: (raw, res, i) => {
      const frame = JSON.parse(raw)
      const user = frame.messages.find((m: { role: string }) => m.role === 'user').content
      if (frame.model === model) {
        if(jsonContract&&raw.includes(QA_CARD.proposal.role)&&!raw.includes(QA_CARD.proposal.scene)&&!raw.includes(QA_CARD.proposal.prop)){
          roleJsonCalls++
          return emitReply(res,{prompt:QA_CARD.proposal.role},i)
        }
        boards.push(raw)
        if (
          !scope.every((k) => user.includes(k==='role'?expectedRole:QA_CARD.proposal[k])) ||
          raw.includes(QA_CARD.privateNote)
        ) {
          reachErrors.push('missing-or-excess-board-input')
          res.writeHead(422)
          res.end('{}')
          return
        }
        // Derive the response from the actual request. Never fill a missing stage.
        const parts = user
          .split(/\s+/)
          .filter((s: string) => scope.some((k) => s.includes(k==='role'?expectedRole:QA_CARD.proposal[k])))
        return emitReply(res, { prompt: parts.join(' ') }, i)
      }
      const packet = JSON.parse(user)
      const target: string = packet.targets[0].nodeId
      const id = scope.find((k) => target === shapeId(k + '-tool'))
      if (
        !id ||
        !raw.includes(QA_CARD.proposal[id]) ||
        scope.some((k) => k !== id && raw.includes(QA_CARD.proposal[k])) ||
        raw.includes(QA_CARD.privateNote)
      ) {
        reachErrors.push('undeclared specialist input')
        res.writeHead(422)
        res.end('{}')
        return
      }
      sent.push({ key: id, raw })
      const receipt = packet.receipts.at(-1)
      return receipt
        ? sendTool(res, 'finish_task', { outputs: receipt.outputRefs }, i)
        : sendTool(res, 'execute_node', { targetNodeId: target }, i)
    }
  }
  let f=await mount(graph,opts)
  state.db = f.db
  state.root = f.directory
  f.db
    .prepare(
      'INSERT INTO model_connections(id,name,protocol,base_url,created_at,updated_at) VALUES (?,?,?,?,0,0)'
    )
    .run(connection, '本机合成替身', 'openai-compatible', f.url)
  f.db
    .prepare(
      'INSERT INTO model_definitions(id,connection_id,model_id,name,capabilities_json,created_at,updated_at) VALUES (?,?,?,?,?,0,0)'
    )
    .run(model, connection, model, model, '[{"operation":"text.generate"}]')
  f.db
    .prepare(
      "INSERT INTO model_validations(connection_id,model_definition_id,operation,status,checked_at) VALUES (?,?,'text.generate','verified','known-good')"
    )
    .run(connection, model)
  f.db
    .prepare(
      "INSERT INTO model_feature_bindings(feature_key,connection_id,model_definition_id,operation,updated_at) VALUES (?,?,?,'text.generate','known-good')"
    )
    .run('text.process', connection, model)
  vi.spyOn(SqliteModelHost.prototype, 'readSecretForRequest').mockImplementation(async (id, url) =>
    id === connection && url === f.url ? 'fixture-only' : null
  )
  const listeners = new Set<(event: GatewayEvent) => void>()
  Object.assign(window.api, {
    models: {
      resolveBinding: async () => ({
        ok: true,
        data: {
          featureKey: 'text.process',
          providerId: connection,
          modelId: model,
          modelKey: key,
          operation: 'text.generate'
        }
      })
    },
    gateway: {
      imageGenerate: async () => {
        mediaSubmissions++
        throw Error('media generation forbidden')
      },
      chatStart: async (input: Parameters<typeof startChat>[1]) => ({
        ok: true,
        data: {
          taskId: startChat((e) => {
            for (const l of listeners) l(e)
          }, input)
        }
      }),
      chatCancel: async () => ({ ok: true, data: true }),
      onEvent: (l: (e: GatewayEvent) => void) => {
        listeners.add(l)
        return () => listeners.delete(l)
      }
    }
  })
  expect(graphCanvasVersion(f.db,f.file(),f.root)).toMatchObject({sourceGraph:{definitionId:graph.graphId,version:1},diverged:false})
  const waiting = await f.start()
  expect(waiting.task.state).toBe('waiting')
  expect(sent).toHaveLength(0)
  expect(boards).toHaveLength(0)
  const c = f.card(shapeId('script'))
  const h = HumanTaskInstanceSchema.parse(JSON.parse(String(c.meta.humanTask)))
  const admit = admitHumanTaskSubmission(c, {
    submissionId: 'synthetic-card-01',
    expectedRevision: h.revision,
    binding: h.binding,
    value: { kind: 'json', data: jsonContract?{...QA_CARD,proposal:{...QA_CARD.proposal,role:{prompt:QA_CARD.proposal.role}}}:QA_CARD }
  })
  if (!admit.ok) throw Error(admit.code)
  c.meta.humanTaskPending = JSON.stringify(admit.pending)
  const roleWait = await f.advance(waiting.task)
  expect(roleWait.task.state, JSON.stringify({ tip: roleWait.task.code, reachErrors })).toBe(
    'waiting'
  )
  const identity = { projectId, nodeId: shapeId('role') },
    collab = f.host.collaboration(identity)!
  const gate = collab.task.humanGate!
  expect(gate.purpose).toBe('adoption')
  expect(boards).toHaveLength(0)
  const roleRef = gate.proposalRefs[0]
  expect(f.assets.read(projectId, roleRef.versionId).value).toEqual(jsonContract?{kind:'json',data:{prompt:QA_CARD.proposal.role}}:{kind:'text',text:QA_CARD.proposal.role})
  // Original waiting gate remains the same exact task. Do not let D4 consume it or dispatch.
  if(cut==='current_gate'){
    f.db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(stageWorkspaceFlagKey(projectId),'true')
    const reader=(id:string)=>id===projectId?f.file():null
    const workspace=new StageWorkspaceHost(f.db,{readProject:reader,isActive:()=>true,authorize:p=>({principalId:p.id,readBody:true,write:true,canReadTurn:()=>true})})
    const principal={source:'desktop' as const,id:'synthetic-owner'}
    const query={projectId,coordinatorId:f.root,nodeId:identity.nodeId,stageKey:identity.nodeId,identity:{kind:'run' as const,runId:roleWait.task.taskId}}
    const view=workspace.open(query,principal),draft='新版角色：银色月亮'
    const save=workspace.save({...query,branchId:view.branchId,expectedRevision:view.revision,operationId:'waiting-save',patch:{draft}},principal)
    const svc=new StageRevisionHost(f.db,{workspace,coordinator:f.coordinator,readProject:reader,confirm:async()=>true})
    const op={projectId,revisionId:'waiting-edit'},beforeCalls=f.observed.length,beforeRequests=sent.length,beforeBoard=boards.length
    expect(svc.preview({...query,branchId:view.branchId,expectedRevision:save.revision,operationId:op.revisionId,baseVersionId:roleRef.versionId},principal)).toMatchObject({state:'previewed',route:'current_gate'})
    expect(await svc.apply(op,principal)).toMatchObject({state:'decision_saved',route:'current_gate'})
    expect(await svc.recover(op,principal)).toMatchObject({state:'decision_saved'})
    expect(f.host.collaboration(identity)!.task.taskId).toBe(collab.task.taskId)
    expect(f.host.collaboration(identity)!.task.humanGate?.gateId).toBe(gate.gateId)
    expect(f.observed.length).toBe(beforeCalls);expect(sent.length).toBe(beforeRequests);expect(boards.length).toBe(beforeBoard)
    expectedRole=draft
    const explicit=await f.advance(roleWait.task);expect(explicit.task.state).toBe('completed')
    expect(boards).toHaveLength(1);expect(boards[0]).toContain(draft)
    expect(await svc.recover(op,principal)).toMatchObject({state:'projected'})
    expect(mediaSubmissions).toBe(0);return
  }
  // Test the existing decision handler with a clearly synthetic intent in an ephemeral DB.
  // A real operator still has to perform and sign U01 on the desktop.
  await f.host.cooperate({
    ...identity,
    action: 'submit',
    taskId: collab.task.taskId,
    waitRevision: collab.task.waitRevision,
    revision: collab.revision,
    eventId: 'synthetic-initial-approve',
    gateId: gate.gateId,
    decision: 'approve',
    text: '夹具采用原文',
    selectedOutputs: [roleRef]
  })
  const end = await f.advance(roleWait.task)
  expect(
    end.task.state,
    JSON.stringify({ tip: end.task.code, reachErrors, counts: [sent.length, boards.length] })
  ).toBe('completed')
  expect(reachErrors).toEqual([])
  expect(boards).toHaveLength(1)
  for (const k of scope) expect(sent.filter((s) => s.key === k)).toHaveLength(2)
  const toolTargets = f.observed.map((x) => x.grant.command.targetNodeId)
  for (const k of scope)
    expect(toolTargets.filter((t) => t === shapeId(k + '-tool'))).toHaveLength(1)
  const actualBoard = f.observed.filter((x) => x.grant.command.targetNodeId === shapeId('board'))
  expect(actualBoard).toHaveLength(1)
  // Logical input edges bind business stages; the immutable bytes may be owned by a
  // private tool. Join by the persisted delivery for this run/task, never by guessing
  // the ref's producer from its title, value text, timestamp or stage name.
  const run = f.coordinator.store.latest(projectId, f.root)!
  const business = ['script',...scope,'board']
  const deliveries = new Map(business.map(stage => {
    const child = run.children.filter(c=>c.nodeId===shapeId(stage))
    expect(child,stage).toHaveLength(1)
    expect(child[0].state).toBe('completed')
    const delivery = run.stageDeliveries?.filter(d=>d.nodeId===shapeId(stage) && d.taskId===child[0].taskId && !d.stale)
    expect(delivery,stage).toHaveLength(1)
    expect(delivery![0].stageKey).toBe(shapeId(stage))
    expect(child[0].outputs).toHaveLength(1)
    expect(delivery![0].outputRefs).toEqual(child[0].outputs)
    const ref=child[0].outputs[0]
    expect(f.assets.read(projectId,ref.versionId).ref).toEqual(ref)
    return [stage,ref] as const
  }))
  const bindings=actualBoard[0].grant.inputs.flatMap(input => input.versions.map((version,i)=>({
    source:input.sources?.[i],ref:version.ref,to:input.targetPortId
  })))
  expect(bindings.map(x=>x.source?.nodeId).sort()).toEqual(scope.map(k=>shapeId(k)).sort())
  for (const k of scope) {
    const match=bindings.find(x=>x.source?.nodeId===shapeId(k))!
    expect(match.source?.portId).toBe(jsonContract&&k==='role'?'out-json':'out-text')
    expect(match.to).toBe(jsonContract&&k==='role'?'in-json':'in-text')
    expect(match.ref).toEqual(deliveries.get(k))
    const privateCall=f.observed.find(o=>o.grant.command.targetNodeId===shapeId(k+'-tool'))!
    expect(privateCall.grant.command.agentNodeId).toBe(shapeId(k))
    expect(privateCall.receipt.state).toBe('committed')
    expect(privateCall.receipt.outputRefs).toEqual([match.ref])
    expect(match.ref.sourceNodeId).toBe(shapeId(k+'-tool'))
    expect(f.assets.read(projectId, match.ref.versionId).value).toEqual(jsonContract&&k==='role'?{kind:'json',data:{prompt:QA_CARD.proposal.role}}:{kind:'text',text:QA_CARD.proposal[k]})
  }
  const professional=run.children.find(c=>c.nodeId===shapeId('role'))!.professionalDelivery!
  expect(professional.binding.subjects.map(s=>s.ref)).toEqual([deliveries.get('role')])
  expect(professional.binding.runId).toBe(run.taskId)
  expect(professional.binding.stageNodeId).toBe(shapeId('role'))
  expect(professional.evidenceId).toBe('synthetic-initial-approve')
  const alias = (id: string) => 'v-' + createHash('sha256').update(id).digest('hex').slice(0, 12)
  const versions=Object.fromEntries([...deliveries].map(([stage,ref])=>[stage,alias(ref.versionId)]))
  const boardRole=bindings.find(x=>x.source?.nodeId===shapeId('role'))!.ref
  expect(mediaSubmissions).toBe(0)
  for (const k of scope)
    expect(JSON.stringify(end.outputs['out-json'])).toContain(QA_CARD.proposal[k])
  // Once all five actual business deliveries exist, test a separate revision intent. All
  // confirmations below are synthetic test ports; do not count as genuine human U signoffs.
  f.db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(stageWorkspaceFlagKey(projectId),'true')
  const principal={source:'desktop' as const,id:'synthetic-owner'},reader=(id:string)=>id===projectId?f.file():null
  const query={projectId,coordinatorId:f.root,nodeId:shapeId('role'),stageKey:shapeId('role'),identity:{kind:'run' as const,runId:run.taskId}}
  const makeWorkspace=()=>new StageWorkspaceHost(f.db,{readProject:reader,isActive:()=>true,authorize:p=>({principalId:p.id,readBody:true,write:true,canReadTurn:()=>true})})
  let workspace=makeWorkspace()
  const branch=workspace.open(query,principal)
  if(jsonContract){
    expect(roleJsonCalls).toBe(1)
    const svc=new StageRevisionHost(f.db,{workspace,coordinator:f.coordinator,readProject:reader,confirm:async(p)=>{expect(p.before).toEqual({kind:'json',data:{prompt:QA_CARD.proposal.role}});expect(p.cost).toBe('none');return true}})
    const before=structuredClone(run.stageDeliveries),beforeCommands=f.observed.length,beforeRequests=sent.length,beforeBoards=boards.length,baseVersionId=deliveries.get('role')!.versionId
    let revision=branch.revision
    for(const [i,draft] of ['{broken','{}','{"prompt":""}'].entries()){
      const saved=workspace.save({...query,branchId:branch.branchId,expectedRevision:revision,operationId:'json-bad-save-'+i,patch:{draft}},principal);revision=saved.revision
      expect(()=>svc.preview({...query,branchId:branch.branchId,expectedRevision:revision,operationId:'json-bad-'+i,baseVersionId},principal)).toThrow('FLOW_STAGE_REVISION_INVALID_DRAFT')
      expect(f.coordinator.store.latest(projectId,f.root)!.stageDeliveries).toEqual(before)
    }
    const unchanged=workspace.save({...query,branchId:branch.branchId,expectedRevision:revision,operationId:'json-same-save',patch:{draft:JSON.stringify({prompt:QA_CARD.proposal.role},null,2)}},principal)
    expect(svc.preview({...query,branchId:branch.branchId,expectedRevision:unchanged.revision,operationId:'json-same',baseVersionId},principal)).toEqual({state:'unchanged'})
    const value={prompt:'新版角色：银色月亮'}
    const saved=workspace.save({...query,branchId:branch.branchId,expectedRevision:unchanged.revision,operationId:'json-valid-save',patch:{draft:JSON.stringify(value)}},principal)
    const op={projectId,revisionId:'json-adopt'}
    expect(svc.preview({...query,branchId:branch.branchId,expectedRevision:saved.revision,operationId:op.revisionId,baseVersionId},principal)).toMatchObject({state:'previewed',after:{kind:'json',data:value}})
    expect(await svc.apply(op,principal)).toMatchObject({state:'decision_saved'})
    expect(f.coordinator.store.latest(projectId,f.root)!.stageDeliveries).toEqual(before)
    const adopted=await svc.recover(op,principal)
    expect(adopted.state).toBe('projected');expect(adopted.versionId).not.toBe(baseVersionId)
    expect(f.assets.read(projectId,adopted.versionId!).value).toEqual({kind:'json',data:value})
    expect(f.assets.read(projectId,baseVersionId).value).toEqual({kind:'json',data:{prompt:QA_CARD.proposal.role}})
    expect(f.coordinator.store.latest(projectId,f.root)!.stageRefreshRequired).toEqual([shapeId('board')])
    expect(await svc.recover(op,principal)).toEqual(adopted)
    expect(f.observed.length).toBe(beforeCommands);expect(sent.length).toBe(beforeRequests);expect(boards.length).toBe(beforeBoards);expect(roleJsonCalls).toBe(1);expect(mediaSubmissions).toBe(0);return
  }
  const save=workspace.save({...query,branchId:branch.branchId,expectedRevision:branch.revision,operationId:'d4-stage-save',patch:{draft:'第二版角色：银色月亮'}},principal)
  let confirm=true,confirmed=0,armed=['A','afterA','afterB','afterProjection'].includes(cut)
  const makeHost=()=>new StageRevisionHost(f.db,{workspace,coordinator:f.coordinator,readProject:reader,confirm:async(p:StageRevisionConfirmation)=>{confirmed++;expect(p.cost).toBe('none');expect(p.affected).toEqual([shapeId('board')]);return confirm},fault:(point)=>{if(armed&&point===cut){armed=false;throw Error('fault-'+point)}}})
  let svc=makeHost()
  const req={...query,branchId:branch.branchId,expectedRevision:save.revision,baseVersionId:deliveries.get('role')!.versionId}
  const original=structuredClone(run.stageDeliveries),calls=f.observed.length,requests=sent.length,boardCount=boards.length
  const verifyNoNewCalls=()=>{expect(f.observed.length).toBe(f.directory===initialDirectory?calls:0);expect(sent.length).toBe(requests);expect(boards.length).toBe(boardCount);expect(mediaSubmissions).toBe(0)}
  const initialDirectory=f.directory
  if(cut==='withdrawal'){
    // Synthetic consent port only; use the real branch-bound WindowLifetime grant manager,
    // not an always-allowed desktop principal for external access.
    const actor={source:'mcp' as const,id:'withdrawal-actor'}
    let activeWindow:object|null={}
    const grants=new WorkspaceTransportAccess(()=>activeWindow)
    const realWorkspace=()=>new StageWorkspaceHost(f.db,{readProject:reader,isActive:()=>true,
      authorize:(p,b,_action,branchId)=>grants.rights(p,b,branchId)})
    workspace=realWorkspace();svc=makeHost()
    const binding=workspace.resolve(query,principal,'save',branch.branchId,true).binding
    await grants.request(actor,binding,branch.branchId,'edit','withdraw-qa-authority',false,
      async()=>true,()=>true)
    const intent={projectId,revisionId:'d4-withdrawal'}
    const prior=structuredClone(f.coordinator.store.latest(projectId,f.root)!)
    const owners=()=>Object.fromEntries(prior.scopeIds.map(id=>[id,f.coordinator.store.owner(projectId,id)??null]))
    const originalOwners=owners()
    const counts=()=>({
      commands:f.db.prepare('SELECT count(*) FROM flow_commands WHERE project_id=?').pluck().get(projectId),
      decisions:f.db.prepare('SELECT count(*) FROM flow_agent_collaboration').pluck().get()
    })
    // A direct outside command cannot reuse a scoped private board input; preserve
    // the exact original refusal. Use only the lawful physical public input below.
    const scopedBoard=actualBoard[0].grant.command
    expect(()=>f.ledger.prepare({schemaVersion:1,kind:'node.execute',commandId:'e15-forbidden-board',projectId,taskId:'e15-forbidden-task',agentNodeId:scopedBoard.agentNodeId,targetNodeId:scopedBoard.targetNodeId,contractVersion:scopedBoard.contractVersion,expectedSemanticRevision:projectSemanticRevision(f.file()),inputs:scopedBoard.inputs,traceId:scopedBoard.traceId,spanId:scopedBoard.spanId},'external')).toThrow('FLOW_INPUT_SOURCE_MISMATCH')
    // The legal public script→role-tool physical edge has an independent external taskId.
    // Never dispatch it. Actual pending/unknown must both block adoption until reconciled.
    const previousBoard=f.observed.find(x=>x.grant.command.targetNodeId===shapeId('role-tool'))!.grant.command
    const independent={schemaVersion:1 as const,kind:'node.execute' as const,commandId:'e15-unsettled-external',
      projectId,taskId:'e15-independent-task',agentNodeId:previousBoard.agentNodeId,targetNodeId:previousBoard.targetNodeId,
      contractVersion:previousBoard.contractVersion,expectedSemanticRevision:projectSemanticRevision(f.file()),
      inputs:[{targetPortId:'in-value',assets:[deliveries.get('script')!]}],traceId:previousBoard.traceId,spanId:previousBoard.spanId}
    expect(prior.scopeIds).toContain(independent.targetNodeId)
    const prep=f.ledger.prepare(independent,'external')
    expect(prep.state).toBe('ready')
    if(prep.state!=='ready')throw Error('E15_EXTERNAL_COMMAND_NOT_PREPARED')
    expect(()=>f.coordinator.assertRevisionCommandsKnown(prior)).toThrow('FLOW_COMMAND_OUTCOME_UNKNOWN')
    // Read-only narrowed guard control: a scope which does not contain this
    // independently prepared target must not be refused merely by projectId.
    // Not a claim that this synthetic variant is an independently executable graph.
    expect(()=>f.coordinator.assertRevisionCommandsKnown({...prior,scopeIds:prior.scopeIds.filter(id=>id!==independent.targetNodeId)})).not.toThrow()
    expect(f.ledger.unknown({projectId,commandId:independent.commandId,leaseId:prep.grant.leaseId}).state).toBe('unknown')
    expect(()=>f.coordinator.assertRevisionCommandsKnown(prior)).toThrow('FLOW_COMMAND_OUTCOME_UNKNOWN')
    expect(f.ledger.abandonExternal({projectId,commandId:independent.commandId}).state).toBe('skipped')
    expect(()=>f.coordinator.assertRevisionCommandsKnown(prior)).not.toThrow()
    const originalCounts=counts()
    expect(svc.preview({...req,operationId:intent.revisionId},actor)).toMatchObject({state:'previewed'})
    expect(await svc.apply(intent,actor)).toMatchObject({state:'decision_saved'})
    const ticket=()=>JSON.parse((f.db.prepare('SELECT body_json FROM flow_stage_revisions WHERE project_id=? AND revision_id=?').get(projectId,intent.revisionId) as {body_json:string}).body_json)
    const newTaskId=ticket().newTaskId as string,newRef=ticket().newRef
    const thread=agentThread({projectId,agentNodeId:query.nodeId,taskId:newTaskId})
    const afterA=counts(),decision=new FlowCollaborationStore(f.db).read(thread)
    expect(afterA.commands).toBe(originalCounts.commands)
    expect(decision.filter(e=>e.humanDecision?.action==='edit')).toHaveLength(1)
    expect(owners()).toEqual(Object.fromEntries(prior.scopeIds.map(id=>[id,prior.taskId])))
    const nativeConfirmCount=confirmed
    expect(await svc.apply(intent,actor)).toMatchObject({state:'decision_saved'})
    expect(confirmed).toBe(nativeConfirmCount)
    expect(()=>svc.cancel(intent,actor)).toThrow('FLOW_STAGE_REVISION_CANCEL_UNAVAILABLE')
    grants.revoke(principal,binding,branch.branchId);activeWindow=null
    await expect(svc.recover(intent,actor)).rejects.toThrow('WORKSPACE_FORBIDDEN')
    await expect(svc.recover(intent,principal)).rejects.toThrow('WORKSPACE_FORBIDDEN')
    expect(()=>f.assets.read(projectId,newRef.versionId)).toThrow()
    expect(f.coordinator.store.latest(projectId,f.root)!.stageDeliveries).toEqual(original)

    // Fault injection on an actual previously settled command from this very run.
    // The real unknown/pending guard must refuse a withdrawal without changing anything;
    // no fake provider completion, no new network request. Reinstall the exact original
    // settled row state to represent the fixture's subsequent verified reconciliation.
    const row=f.db.prepare("SELECT command_id,state FROM flow_commands WHERE project_id=? AND state='committed' AND task_id IN ("+prior.children.map(()=>'?').join(',')+") LIMIT 1").get(projectId,...prior.children.map(c=>c.taskId)) as {command_id:string,state:string}|undefined
    expect(row).toBeDefined()
    const inject=f.db.prepare('UPDATE flow_commands SET state=? WHERE project_id=? AND command_id=?')
    for(const state of ['pending','unknown']){
      expect(inject.run(state,projectId,row!.command_id).changes).toBe(1)
      expect(()=>svc.cancel(intent,principal)).toThrow('FLOW_COMMAND_OUTCOME_UNKNOWN')
      expect(ticket().phase).toBe('decision_saved')
      expect(f.coordinator.store.latest(projectId,f.root)!.stageRevision?.newTaskId).toBe(newTaskId)
      expect(owners()).toEqual(Object.fromEntries(prior.scopeIds.map(id=>[id,prior.taskId])))
      expect(counts()).toEqual(afterA)
    }
    expect(inject.run(row!.state,projectId,row!.command_id).changes).toBe(1)

    // Trusted desktop may withdraw the old external actor's unrecoverable decision.
    // It must never acquire the revoked actor's publication authority.
    const cancelled=svc.cancel(intent,principal)
    expect(cancelled).toMatchObject({state:'withdrawn'})
    expect(()=>f.assets.read(projectId,newRef.versionId)).toThrow()
    const restored=f.coordinator.store.latest(projectId,f.root)!
    expect(restored.state).toBe(prior.state)
    expect(restored.children).toEqual(prior.children)
    expect(restored.stageDeliveries).toEqual(prior.stageDeliveries)
    expect(restored.outputs).toEqual(prior.outputs)
    expect(restored.stageRevision).toBeUndefined()
    expect(restored.waitRevision).toBeGreaterThan(prior.waitRevision)
    expect(owners()).toEqual(originalOwners)
    expect(new FlowTaskStore(f.db).read(thread)).toMatchObject({state:'cancelled',code:'STAGE_REVISION_WITHDRAWN'})
    expect(new FlowCollaborationStore(f.db).read(thread)).toEqual(decision)
    expect(counts()).toEqual(afterA)
    expect(f.host.inspect({projectId,nodeId:query.nodeId})?.taskId).toBe(ticket().oldTaskId)
    expect(f.host.collaboration({projectId,nodeId:query.nodeId})?.task.taskId).toBe(ticket().oldTaskId)
    expect(f.assets.read(projectId,req.baseVersionId).value).toEqual({kind:'text',text:QA_CARD.proposal.role})

    // New host and database connection after true disk reopen: the external grant
    // cannot magically revive; the same trusted withdrawal returns only its receipt.
    const directory=f.closeForRestart()
    f=await mount(graph,{...opts,buildPersistedProject:undefined,resumeDirectory:directory})
    state.db=f.db;state.root=f.directory;workspace=realWorkspace();svc=makeHost()
    expect(svc.inspect(intent,principal)).toEqual(cancelled)
    expect(svc.cancel(intent,principal)).toEqual(cancelled)
    await expect(svc.recover(intent,principal)).rejects.toThrow('WORKSPACE_FORBIDDEN')
    expect(()=>svc.cancel(intent,actor)).toThrow('WORKSPACE_FORBIDDEN')
    expect(f.host.inspect({projectId,nodeId:query.nodeId})?.taskId).toBe(ticket().oldTaskId)
    expect(f.host.collaboration({projectId,nodeId:query.nodeId})?.task.taskId).toBe(ticket().oldTaskId)
    expect(new FlowCollaborationStore(f.db).read(thread)).toEqual(decision)
    expect(f.coordinator.store.latest(projectId,f.root)!.stageDeliveries).toEqual(original)
    expect(owners()).toEqual(originalOwners)
    expect(counts()).toEqual(afterA)
    const old=workspace.get({...query,branchId:branch.branchId},principal)
    expect(old.draft).toBe('第二版角色：银色月亮')
    const next=workspace.fork({...query,branchId:old.branchId,expectedRevision:old.revision,forkSeq:0,operationId:'withdraw-fork'},principal)
    expect(next.branchId).not.toBe(old.branchId)
    expect(workspace.get({...query,branchId:next.branchId},principal)).toMatchObject({branchId:next.branchId,draft:''})
    expect(f.assets.read(projectId,req.baseVersionId).value).toEqual({kind:'text',text:QA_CARD.proposal.role})
    expect(confirmed).toBe(nativeConfirmCount)
    expect(f.observed).toHaveLength(0);expect(sent).toHaveLength(requests);expect(boards).toHaveLength(boardCount);expect(mediaSubmissions).toBe(0);return
  }
  if(cut==='history')await verifyD4EntryAdoption({
    directory:f.directory,db:f.db,coordinator:f.coordinator,readProject:reader,
    request:req,expectedBefore:QA_CARD.proposal.role,expectedAfter:'第二版角色：银色月亮'
  })
  confirm=false
  const cancel={projectId,revisionId:'d4-cancel'}
  expect(svc.preview({...req,operationId:cancel.revisionId},principal)).toMatchObject({state:'previewed',before:{kind:'text',text:QA_CARD.proposal.role},after:{kind:'text',text:'第二版角色：银色月亮'}})
  expect(await svc.apply(cancel,principal)).toMatchObject({state:'cancelled'})
  expect(f.coordinator.store.latest(projectId,f.root)!.stageDeliveries).toEqual(original)
  confirm=true
  const op={projectId,revisionId:'d4-adopt'}
  expect(svc.preview({...req,operationId:op.revisionId},principal)).toMatchObject({state:'previewed'})
  await expect(svc.apply({...op,humanConfirmed:true},principal)).rejects.toThrow()
  if(cut==='A'||cut==='afterA'){
    await expect(svc.apply(op,principal)).rejects.toThrow('fault-'+cut)
    expect(f.coordinator.store.latest(projectId,f.root)!.stageDeliveries).toEqual(original)
  }else expect(await svc.apply(op,principal)).toMatchObject({state:'decision_saved'})
  if(cut==='A'){expect(svc.inspect(op,principal)).toMatchObject({state:'previewed'});expect(await svc.apply(op,principal)).toMatchObject({state:'decision_saved'})}
  const pending=svc.inspect(op,principal)!
  expect(pending.state).toBe('decision_saved')
  expect(f.coordinator.store.latest(projectId,f.root)!.stageDeliveries).toEqual(original)
  const decisionRow=f.db.prepare('SELECT body_json FROM flow_stage_revisions WHERE project_id=? AND revision_id=?').get(projectId,op.revisionId) as {body_json:string}
  const staged=JSON.parse(decisionRow.body_json),newVersion=staged.newRef.versionId
  expect(()=>f.assets.read(projectId,newVersion)).toThrow()
  const beforeConfirm=confirmed
  expect(await svc.apply(op,principal)).toMatchObject({state:'decision_saved'});expect(confirmed).toBe(beforeConfirm)
  if(cut==='afterB'||cut==='afterProjection')await expect(svc.recover(op,principal)).rejects.toThrow('fault-'+cut)
  if(cut==='race'){
    race=true;await expect(svc.recover(op,principal)).rejects.toThrow('FLOW_STAGE_REVISION_PROJECTION_PENDING')
    expect(String(f.card(query.nodeId).meta.nodeResult)).toContain('独立编辑：不能覆盖')
    expect(svc.inspect(op,principal)).toMatchObject({state:'published'})
    expect(f.coordinator.store.latest(projectId,f.root)!.stageDeliveries?.find(d=>d.nodeId===query.nodeId)?.outputRefs[0].versionId).toBe(newVersion)
    verifyNoNewCalls();return
  }
  if(cut==='history'){
    expect(await svc.recover(op,principal)).toMatchObject({state:'projected'})
    const next=workspace.open(query,principal),source={...query,branchId:next.branchId}
    expect(svc.history(source,principal)).toMatchObject({versions:[{versionId:req.baseVersionId}]})
    await verifyD4HistoryEntries({
      db:f.db,directory:f.directory,readProject:reader,coordinator:f.coordinator,
      query:{...source,expectedRevision:next.revision,historyVersionId:req.baseVersionId},
      oldText:QA_CARD.proposal.role,expectedBase:newVersion
    })
    const clone=await svc.cloneHistory({...source,expectedRevision:next.revision,historyVersionId:req.baseVersionId,operationId:'history-copy'},principal)
    expect(clone.branchId).not.toBe(next.branchId);expect(clone.revision).toBe(1)
    expect(workspace.get({...query,branchId:clone.branchId},principal).draft).toBe(QA_CARD.proposal.role)
    expect(await svc.cloneHistory({...source,expectedRevision:next.revision,historyVersionId:req.baseVersionId,operationId:'history-copy'},principal)).toEqual(clone)
    const v3={projectId,revisionId:'history-adopt'}
    expect(svc.preview({...query,branchId:clone.branchId,expectedRevision:1,baseVersionId:newVersion,operationId:v3.revisionId},principal)).toMatchObject({state:'previewed'})
    expect(await svc.apply(v3,principal)).toMatchObject({state:'decision_saved'})
    const restored=await svc.recover(v3,principal)
    expect(restored.state).toBe('projected');expect(restored.versionId).not.toBe(req.baseVersionId);expect(restored.versionId).not.toBe(newVersion)
    expect(f.assets.read(projectId,restored.versionId!).value).toEqual({kind:'text',text:QA_CARD.proposal.role})
    expect(f.assets.read(projectId,newVersion).value).toEqual({kind:'text',text:'第二版角色：银色月亮'})
    // Both real LocalAccessService instances used this database. Do not leak
    // the generated key into assertion messages; no sidecar is allowed.
    expect(f.db.prepare(
      'SELECT count(*) FROM settings WHERE key IN (?, ?) AND length(value) > 0'
    ).pluck().get('local-agent-data-store-id', 'local-agent-intent-key')).toBe(2)
    for (const name of ['app.db', 'app.db-wal', 'app.db-shm'])
      expect(existsSync(join(f.directory, name))).toBe(false)
    verifyNoNewCalls();return
  }
  // Close the real SQLite and remount a fresh host/editor from the persisted snapshot.
  const directory=f.closeForRestart()
  f=await mount(graph,{...opts,buildPersistedProject:undefined,resumeDirectory:directory})
  state.db=f.db;state.root=f.directory;workspace=makeWorkspace();svc=makeHost()
  const final=await svc.recover(op,principal);expect(final).toMatchObject({state:'projected',versionId:newVersion})
  expect(confirmed).toBe(beforeConfirm)
  const latest=f.coordinator.store.latest(projectId,f.root)!
  expect(latest.stageDeliveries?.find(d=>d.nodeId===query.nodeId)?.outputRefs[0].versionId).toBe(newVersion)
  expect(latest.stageRefreshRequired).toEqual([shapeId('board')]);expect(latest.outputs).toEqual([])
  expect(latest.stageDeliveries?.find(d=>d.nodeId===shapeId('board'))?.stale).toBe(true)
  for(const name of ['script','scene','prop'])expect(latest.stageDeliveries?.find(d=>d.nodeId===shapeId(name))).toMatchObject({outputRefs:[deliveries.get(name)],stale:false})
  expect(f.assets.read(projectId,req.baseVersionId).value).toEqual({kind:'text',text:QA_CARD.proposal.role})
  expect(f.assets.read(projectId,newVersion).value).toEqual({kind:'text',text:'第二版角色：银色月亮'})
  expect(await svc.recover(op,principal)).toEqual(final)
  const taskStore=new FlowTaskStore(f.db),thread=agentThread({projectId,agentNodeId:query.nodeId,taskId:staged.newTaskId})
  expect(taskStore.read(thread).state).toBe('completed');expect(taskStore.humanAccepted(thread,[staged.newRef])).toBe(true)
  expect(f.db.prepare('SELECT count(*) FROM flow_agent_responses WHERE thread=?').pluck().get(thread)).toBe(1)
  expect(f.observed).toHaveLength(0);expect(sent).toHaveLength(requests);expect(boards).toHaveLength(boardCount);expect(mediaSubmissions).toBe(0)
}, 45000)
