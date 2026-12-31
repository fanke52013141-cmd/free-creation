import { StageRevisionHost } from '../src/main/agent-flow/stage-revision-host'
import {
  StageWorkspaceHost,
  stageWorkspaceFlagKey
} from '../src/main/agent-flow/stage-workspace-host'
// @vitest-environment jsdom
import {verifyRealUnknownModelCost} from './helpers/flow-refresh-real-unknown-cost'
// Isolated engineering replay only: test inputs exercise published actions; never a human U/R signoff.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import Database from 'better-sqlite3'
import type { ServerResponse } from 'node:http'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FlowCoordinatorHost } from '../src/main/agent-flow/coordinator-host'
import { FlowAgentDesktopHost } from '../src/main/agent-flow/desktop-host'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { FlowTaskStore, agentThread } from '../src/main/agent-flow/task-store'
import { createHash } from 'node:crypto'
import { materializePelican } from './helpers/pelican-qa-materialize'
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

const state = vi.hoisted(() => ({ db: null as Database.Database | null, root: '' }))
vi.mock('../src/main/store/db', async (original) => ({
  ...(await original<typeof import('../src/main/store/db')>()),
  getDataDir: () => state.root,
  getDb: () => {
    if (!state.db) throw Error('fixture not mounted')
    return state.db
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
it.each([false,true])('D5 U09/U10 real text board-only refresh; committed response loss=%s', async (loseCommitted) => {
  const sent: { key: string; raw: string }[] = [],
    boards: string[] = [],
    reachErrors: string[] = []
  let mediaSubmissions = 0
  let expectedRole = QA_CARD.proposal.role
  const f = await mount(pelicanGraph(), {
    buildPersistedProject: async (db, directory) => {
      state.db = db
      state.root = directory
      vi.stubEnv('CANVAS_DATA_DIR', directory)
      const loaded = await materializePelican(projectId)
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
        boards.push(raw)
        if (
          !scope.every((k) => user.includes(k === 'role' ? expectedRole : QA_CARD.proposal[k])) ||
          raw.includes(QA_CARD.privateNote) ||
          (expectedRole !== QA_CARD.proposal.role && raw.includes(QA_CARD.proposal.role))
        ) {
          reachErrors.push('missing-or-excess-board-input')
          res.writeHead(422)
          res.end('{}')
          return
        }
        // Derive the response from the actual request. Never fill a missing stage.
        const parts = user
          .split(/\s+/)
          .filter((s: string) =>
            scope.some((k) => s.includes(k === 'role' ? expectedRole : QA_CARD.proposal[k]))
          )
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
  })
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
  expect(graphCanvasVersion(f.db, f.file(), f.root)).toMatchObject({
    sourceGraph: { definitionId: 'pelican-01', version: 1 },
    diverged: false
  })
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
    value: { kind: 'json', data: QA_CARD }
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
  expect(f.assets.read(projectId, roleRef.versionId).value).toEqual({
    kind: 'text',
    text: QA_CARD.proposal.role
  })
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
  const business = ['script', ...scope, 'board']
  const deliveries = new Map(
    business.map((stage) => {
      const child = run.children.filter((c) => c.nodeId === shapeId(stage))
      expect(child, stage).toHaveLength(1)
      expect(child[0].state).toBe('completed')
      const delivery = run.stageDeliveries?.filter(
        (d) => d.nodeId === shapeId(stage) && d.taskId === child[0].taskId && !d.stale
      )
      expect(delivery, stage).toHaveLength(1)
      expect(delivery![0].stageKey).toBe(shapeId(stage))
      expect(child[0].outputs).toHaveLength(1)
      expect(delivery![0].outputRefs).toEqual(child[0].outputs)
      const ref = child[0].outputs[0]
      expect(f.assets.read(projectId, ref.versionId).ref).toEqual(ref)
      return [stage, ref] as const
    })
  )
  const bindings = actualBoard[0].grant.inputs.flatMap((input) =>
    input.versions.map((version, i) => ({
      source: input.sources?.[i],
      ref: version.ref,
      to: input.targetPortId
    }))
  )
  expect(bindings.map((x) => x.source?.nodeId).sort()).toEqual(scope.map((k) => shapeId(k)).sort())
  for (const k of scope) {
    const match = bindings.find((x) => x.source?.nodeId === shapeId(k))!
    expect(match.source?.portId).toBe('out-text')
    expect(match.to).toBe('in-text')
    expect(match.ref).toEqual(deliveries.get(k))
    const privateCall = f.observed.find(
      (o) => o.grant.command.targetNodeId === shapeId(k + '-tool')
    )!
    expect(privateCall.grant.command.agentNodeId).toBe(shapeId(k))
    expect(privateCall.receipt.state).toBe('committed')
    expect(privateCall.receipt.outputRefs).toEqual([match.ref])
    expect(match.ref.sourceNodeId).toBe(shapeId(k + '-tool'))
    expect(f.assets.read(projectId, match.ref.versionId).value).toEqual({
      kind: 'text',
      text: QA_CARD.proposal[k]
    })
  }
  const professional = run.children.find((c) => c.nodeId === shapeId('role'))!.professionalDelivery!
  expect(professional.binding.subjects.map((s) => s.ref)).toEqual([deliveries.get('role')])
  expect(professional.binding.runId).toBe(run.taskId)
  expect(professional.binding.stageNodeId).toBe(shapeId('role'))
  expect(professional.evidenceId).toBe('synthetic-initial-approve')
  f.db
    .prepare('INSERT INTO settings(key,value) VALUES (?,?)')
    .run(stageWorkspaceFlagKey(projectId), 'true')
  const reader = (id: string) => (id === projectId ? f.file() : null)
  const workspace = new StageWorkspaceHost(f.db, {
    readProject: reader,
    isActive: () => true,
    authorize: (p) => ({ principalId: p.id, readBody: true, write: true, canReadTurn: () => true })
  })
  const p = { source: 'desktop' as const, id: 'qa-desktop-native-test' }
  const target = {
    projectId,
    coordinatorId: f.root,
    nodeId: shapeId('role'),
    stageKey: shapeId('role'),
    identity: { kind: 'run' as const, runId: run.taskId }
  }
  const branch = workspace.open(target, p)
  const draft = '第二版：银色月亮角色设计'
  const saved = workspace.save(
    {
      ...target,
      branchId: branch.branchId,
      expectedRevision: branch.revision,
      operationId: 'save-d4',
      patch: { draft }
    },
    p
  )
  let confirmations = 0,
    allow = false
  const make = () =>
    new StageRevisionHost(f.db, {
      workspace,
      coordinator: f.coordinator,
      readProject: reader,
      confirm: async (prompt) => {
        confirmations++
        expect(prompt.before).toEqual({ kind: 'text', text: QA_CARD.proposal.role })
        expect(prompt.after).toEqual({ kind: 'text', text: draft })
        expect(prompt.affected).toEqual([shapeId('board')])
        return allow // explicitly synthetic native-modal adapter, no claim of human acceptance
      }
    })
  const svc = make(),
    n = sent.length,
    bn = boards.length,
    cn = f.observed.length
  const request = {
    ...target,
    branchId: branch.branchId,
    expectedRevision: saved.revision,
    baseVersionId: deliveries.get('role')!.versionId
  }
  const cancelled = svc.preview({ ...request, operationId: 'd4-cancel' }, p)
  expect(cancelled.state).toBe('previewed')
  expect(await svc.apply({ projectId, revisionId: 'd4-cancel' }, p)).toMatchObject({
    state: 'cancelled'
  })
  expect(f.coordinator.store.latest(projectId, f.root)!.stageDeliveries).toEqual(
    run.stageDeliveries
  )
  allow = true
  const intent = { projectId, revisionId: 'd4-adopt' }
  expect(svc.preview({ ...request, operationId: 'd4-adopt' }, p).state).toBe('previewed')
  await expect(
    svc.apply({ ...intent, humanConfirmed: true }, { source: 'mcp', id: 'qa-external' })
  ).rejects.toThrow()
  expect(await svc.apply(intent, p)).toMatchObject({ state: 'decision_saved' })
  const staged = f.coordinator.store.latest(projectId, f.root)!
  expect(staged.stageDeliveries).toEqual(run.stageDeliveries)
  expect(staged.outputs).toEqual(run.outputs)
  expect(staged.children.findLast((c) => c.nodeId === target.nodeId)?.taskId).not.toBe(
    professional.binding.taskId
  )
  expect(await svc.apply(intent, p)).toMatchObject({ state: 'decision_saved' })
  expect(confirmations).toBe(2)
  // Separate new host instance after A. Full disk reopen and crash injection are separate required work.
  const recovered = await make().recover(intent, p)
  expect(recovered.state).toBe('projected')
  expect(confirmations).toBe(2)
  const final = f.coordinator.store.latest(projectId, f.root)!
  const version = final.stageDeliveries!.find((d) => d.nodeId === target.nodeId && !d.stale)!
  expect(version.outputRefs[0].versionId).not.toBe(deliveries.get('role')!.versionId)
  expect(f.assets.read(projectId, version.outputRefs[0].versionId).value).toEqual({
    kind: 'text',
    text: draft
  })
  expect(final.stageDeliveries!.find((d) => d.nodeId === shapeId('board'))?.stale).toBe(true)
  expect(final.stageRefreshRequired).toEqual([shapeId('board')])
  expect(final.outputs).toEqual([])
  expect(f.assets.read(projectId, deliveries.get('role')!.versionId).value).toEqual({
    kind: 'text',
    text: QA_CARD.proposal.role
  })
  for (const name of ['script', 'scene', 'prop'])
    expect(final.stageDeliveries!.find((d) => d.nodeId === shapeId(name))).toMatchObject({
      outputRefs: [deliveries.get(name)],
      stale: false
    })
  expect(await make().recover(intent, p)).toMatchObject({ state: 'projected' })
  expect(sent).toHaveLength(n)
  expect(boards).toHaveLength(bn)
  expect(f.observed).toHaveLength(cn)
  expect(confirmations).toBe(2)
  await verifyRealUnknownModelCost({
    db:f.db,coordinator:f.coordinator,readProject:reader,
    request:{projectId,coordinatorId:f.root,runId:final.taskId,operationId:'actual-ai-unknown-price',selectedNodeIds:[shapeId('board')]}
  })
  expect(sent).toHaveLength(n)
  expect(boards).toHaveLength(bn)
  expect(f.observed).toHaveLength(cn)
  // D4 control assertions stay unchanged. Two separate refresh decisions follow.
  let refreshConfirms = 0,
    refreshAllowed = false,
    knownQuote = true
  let allowSavedAuthority=true
  const auth: import('../src/main/agent-flow/selective-refresh-host-contract').RefreshAuthority = {
    readSavedProject:id=>allowSavedAuthority?reader(id):null,
    authorize: (principal,_operation,scopeIds) =>
      principal.source==='desktop'&&[p.id,'qa-reopened-owner-session','qa-other-authorized-owner'].includes(principal.id)&&
      scopeIds.every(id=>id===shapeId('board'))
        ? {stablePrincipalScope:principal.id==='qa-other-authorized-owner'?'other-owner':'fixture-owner',
          authorizationRevision:'qa-fixture-explicit-auth'}
        : null,
    quote: () =>
      knownQuote
        ? {
            kind: 'bounded',
            quoteId: 'synthetic-local-no-charge',
            currency: 'CNY',
            maxMinorUnits: 0,
            expiresAt: quoteExpiry
          }
        : { kind: 'unknown' },
    confirm: async (prompt) => {
      refreshConfirms++
      expect(prompt.scope).toMatchObject({
        selected: [shapeId('board')],
        approvedCandidate: [shapeId('board')],
        required: []
      })
      expect(prompt.quote).toMatchObject({ kind: 'bounded', maxMinorUnits: 0 })
      return refreshAllowed
    }
  }
  const quoteExpiry = Date.now() + 120000
  const rInput = {
    projectId,
    coordinatorId: f.root,
    runId: run.taskId,
    operationId: 'refresh-board-v2',
    selectedNodeIds: [shapeId('board')]
  }
  const op = {
    projectId,
    coordinatorId: f.root,
    runId: run.taskId,
    operationId: rInput.operationId
  }
  knownQuote = false
  expect(() => f.coordinator.previewSelectiveRefresh(rInput, p, auth)).toThrow(
    'FLOW_REFRESH_COST_UNVERIFIED'
  )
  knownQuote = true
  allowSavedAuthority=false
  try{expect(()=>f.coordinator.previewSelectiveRefresh(rInput,p,auth)).toThrow('FLOW_REFRESH_SAVED_AUTHORITY_REQUIRED')}
  finally{allowSavedAuthority=true}
  // E16: inject controlled persisted synthetic facts, verify exact stable blockers,
  // then restore each precondition; no provider, current delivery, or ledger mutation
  // beyond the isolated fault fixture itself.
  const oldBoardCommand = f.observed.find((o) => o.grant.command.targetNodeId === shapeId('board'))!
    .grant.command.commandId
  for (const state of ['pending', 'unknown']) {
    f.db
      .prepare('UPDATE flow_commands SET state=? WHERE project_id=? AND command_id=?')
      .run(state, projectId, oldBoardCommand)
    try {
      expect(() => f.coordinator.previewSelectiveRefresh(rInput, p, auth)).toThrow(
        'FLOW_COMMAND_OUTCOME_UNKNOWN'
      )
    } finally {
      f.db
        .prepare('UPDATE flow_commands SET state=? WHERE project_id=? AND command_id=?')
        .run('committed', projectId, oldBoardCommand)
    }
  }
  const mutate = (change: (r: typeof final) => void, reason: string) => {
    const baseline = f.coordinator.store.latest(projectId, f.root)!,
      altered = structuredClone(baseline)
    change(altered)
    f.coordinator.store.save(altered, false)
    try {
      expect(() => f.coordinator.previewSelectiveRefresh(rInput, p, auth)).toThrow(reason)
    } finally {
      f.coordinator.store.save(baseline, false)
    }
  }
  mutate((r) => {
    r.children.find((c) => c.nodeId === shapeId('board'))!.state = 'running'
  }, 'FLOW_STAGE_REWORK_ACTIVE_CHILD')
  mutate((r) => {
    r.reworkRound = 10
  }, 'FLOW_REWORK_BUDGET_EXHAUSTED')
  mutate((r) => {
    r.decisions = r.config.maxSteps
  }, 'AGENT_BUDGET_EXHAUSTED')
  const boardId = shapeId('board')
  f.db
    .prepare('DELETE FROM flow_coordination_scope WHERE project_id=? AND node_id=? AND task_id=?')
    .run(projectId, boardId, run.taskId)
  try {
    expect(() => f.coordinator.previewSelectiveRefresh(rInput, p, auth)).toThrow(
      'FLOW_CONTROL_OCCUPIED'
    )
  } finally {
    f.coordinator.store.reoccupy(f.coordinator.store.latest(projectId, f.root)!, [boardId])
  }
  expect(f.observed).toHaveLength(cn)
  expect(boards).toHaveLength(bn)
  expect(refreshConfirms).toBe(0)
  expect(() =>
    f.coordinator.previewSelectiveRefresh({ ...rInput, humanConfirmed: true }, p, auth)
  ).toThrow()
  expect(() =>
    f.coordinator.previewSelectiveRefresh(rInput, { source: 'mcp', id: 'forged' }, auth)
  ).toThrow('WORKSPACE_FORBIDDEN')
  expect(f.coordinator.previewSelectiveRefresh(rInput, p, auth).plan).toMatchObject({
    required: [],
    approvedCandidate: [shapeId('board')]
  })
  const rejected = await f.coordinator.applySelectiveRefresh(op, p, auth)
  expect(rejected.state).toBe('cancelled')
  expect(refreshConfirms).toBe(1)
  expect(f.observed).toHaveLength(cn)
  expect(boards).toHaveLength(bn)
  expect(f.coordinator.store.latest(projectId, f.root)?.stageDeliveries).toEqual(
    final.stageDeliveries
  )
  expect(f.coordinator.inspectSelectiveRefresh(op,p,auth)).toEqual(rejected)
  expect(await f.coordinator.applySelectiveRefresh(op,p,auth)).toEqual(rejected)
  expect(rejected.approvedNodeIds).toEqual([])
  expect(rejected).not.toHaveProperty('authorizedScopeNodeIds')
  expect(refreshConfirms).toBe(1)
  expectedRole = draft
  refreshAllowed = true
  const second = { ...rInput, operationId: 'refresh-board-confirmed' }
  f.coordinator.previewSelectiveRefresh(second, p, auth)
  if(loseCommitted){
    // A genuine engine/ledger commit occurs; deliberately lose only the host return
    // before dispatchCapability can mark its child completed or D5 can publish a fresh delivery.
    const execute=f.host.executeNodeCommand.bind(f.host)
    const lost=vi.spyOn(f.host,'executeNodeCommand').mockImplementationOnce(async (...args)=>{
      const receipt=await execute(...args)
      expect(receipt.state).toBe('committed')
      throw Error('qa-committed-response-lost')
    })
    const submitted={...op,operationId:second.operationId}
    try { await expect(f.coordinator.applySelectiveRefresh(submitted,p,auth)).rejects.toThrow('qa-committed-response-lost') }
    finally { lost.mockRestore() }
    expect(boards).toHaveLength(bn+1);expect(f.observed).toHaveLength(cn+1);expect(sent).toHaveLength(n)
    const last=f.observed.at(-1)!
    const pending=f.coordinator.store.latest(projectId,f.root)!
    expect(pending.stageRefresh?.state).toBe('recovery_required')
    expect(pending.stageRefreshRequired).toEqual([shapeId('board')])
    expect(pending.children.find(c=>c.nodeId===shapeId('board'))?.state).toBe('ready')
    expect(pending.outputs).toEqual([])
    expect(pending.stageDeliveries?.find(d=>d.nodeId===shapeId('board'))?.stale).toBe(true)
    expect(f.assets.currentProjectionAvailable(projectId,shapeId('board'))).toBe(false)
    const saved=structuredClone(f.file()),dbPath=join(f.directory,'scoped-inputs.sqlite')
    const commandCount=Number(f.db.prepare('SELECT COUNT(*) FROM flow_commands').pluck().get())
    const assetCount=Number(f.db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())
    f.closeForRestart()
    const db=new Database(dbPath)
    try{
      db.pragma('foreign_keys=ON')
      const open=(id:string)=>id===projectId?saved:null
      const forbidden=async()=>{throw Error('D5_RECOVERY_MUST_NOT_EXECUTE')}
      const h=new FlowAgentDesktopHost(db,open,{ledger:new FlowCommandLedger(db,open),isActive:()=>true,deliver:forbidden},forbidden)
      const co=new FlowCoordinatorHost(db,open,()=>true,h,forbidden,forbidden);h.setCoordinator(co)
      const reopenedAuth={...auth,readSavedProject:open}
      const reopenedOwner={...p,id:'qa-reopened-owner-session'}
      const otherOwner={...p,id:'qa-other-authorized-owner'}
      expect(co.inspectSelectiveRefresh(submitted,reopenedOwner,reopenedAuth)?.state).toBe('recovery_required')
      expect(()=>co.recoverSelectiveRefresh(submitted,otherOwner,reopenedAuth)).toThrow('WORKSPACE_FORBIDDEN')
      for(const status of ['pending','unknown']){
        db.prepare('UPDATE flow_commands SET state=? WHERE project_id=? AND command_id=?').run(status,projectId,last.receipt.commandId)
        try{expect(()=>co.recoverSelectiveRefresh(submitted,reopenedOwner,reopenedAuth)).toThrow('FLOW_COMMAND_OUTCOME_UNKNOWN')}
        finally{db.prepare('UPDATE flow_commands SET state=? WHERE project_id=? AND command_id=?').run('committed',projectId,last.receipt.commandId)}
      }
      const card=(saved.tldrawSnapshot as {store:Record<string,{meta:Record<string,unknown>}>}).store[shapeId('board')]
      const previous=card.meta.nodeResult
      card.meta.nodeResult=JSON.stringify({unexpected:'not the committed-output'})
      try{expect(()=>co.recoverSelectiveRefresh(submitted,reopenedOwner,reopenedAuth)).toThrow('FLOW_REFRESH_RECOVERY_REQUIRED')}
      finally{card.meta.nodeResult=previous}
      expect(co.store.latest(projectId,f.root)?.stageRefreshRequired).toEqual([shapeId('board')])
      const recovered=co.recoverSelectiveRefresh(submitted,reopenedOwner,reopenedAuth)
      expect(recovered.state).toBe('completed')
      expect(recovered.completed).toEqual([{nodeId:shapeId('board'),taskId:last.receipt.taskId,outputRefs:last.receipt.outputRefs}])
      expect(co.recoverSelectiveRefresh(submitted,reopenedOwner,reopenedAuth)).toEqual(recovered)
      expect(await co.applySelectiveRefresh(submitted,reopenedOwner,reopenedAuth)).toEqual(recovered)
      const finished=co.store.latest(projectId,f.root)!
      expect(finished.state).toBe('completed');expect(finished.stageRefreshRequired).toBeUndefined()
      expect(finished.outputs).toEqual(last.receipt.outputRefs)
      expect(finished.reworkHistory?.find(d=>d.nodeId===shapeId('board'))?.outputRefs).toEqual([deliveries.get('board')])
      expect(Number(db.prepare('SELECT COUNT(*) FROM flow_commands').pluck().get())).toBe(commandCount)
      expect(Number(db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())).toBe(assetCount)
      expect(refreshConfirms).toBe(2);expect(boards).toHaveLength(bn+1);expect(mediaSubmissions).toBe(0)
    }finally{db.close()}
    return
  }
  const result = await f.coordinator.applySelectiveRefresh(
    { ...op, operationId: second.operationId },
    p,
    auth
  )
  expect(reachErrors).toEqual([])
  expect(result.state).toBe('completed')
  expect(result.completed.map((c) => c.nodeId)).toEqual([shapeId('board')])
  expect(boards).toHaveLength(bn + 1)
  expect(f.observed).toHaveLength(cn + 1)
  expect(sent).toHaveLength(n)
  expect(boards.at(-1)).toContain(draft)
  expect(boards.at(-1)).not.toContain(QA_CARD.proposal.role)
  expect(boards.at(-1)).not.toContain(QA_CARD.privateNote)
  const last = f.observed.at(-1)!
  expect(last.grant.command.targetNodeId).toBe(shapeId('board'))
  expect(last.receipt.state).toBe('committed')
  const inputs = last.grant.inputs.flatMap((x) =>
    x.versions.map((v, i) => ({ nodeId: x.sources?.[i].nodeId, ref: v.ref }))
  )
  expect(inputs.find((x) => x.nodeId === shapeId('role'))?.ref).toEqual(version.outputRefs[0])
  for (const name of ['scene', 'prop'])
    expect(inputs.find((x) => x.nodeId === shapeId(name))?.ref).toEqual(deliveries.get(name))
  const completed = f.coordinator.store.latest(projectId, f.root)!
  expect(completed.state).toBe('completed')
  expect(completed.stageRefreshRequired).toBeUndefined()
  expect(completed.outputs).toEqual(last.receipt.outputRefs)
  expect(completed.outputs[0].versionId).not.toBe(deliveries.get('board')!.versionId)
  expect(completed.reworkHistory?.find((d) => d.nodeId === shapeId('board'))?.outputRefs).toEqual([
    deliveries.get('board')
  ])
  expect(f.assets.read(projectId, deliveries.get('board')!.versionId).ref).toEqual(
    deliveries.get('board')
  )
  for (const name of ['script', 'scene', 'prop'])
    expect(completed.stageDeliveries!.find((d) => d.nodeId === shapeId(name))).toMatchObject({
      outputRefs: [deliveries.get(name)],
      stale: false
    })
  expect(
    await f.coordinator.applySelectiveRefresh({ ...op, operationId: second.operationId }, p, auth)
  ).toEqual(result)
  expect(refreshConfirms).toBe(2)
  expect(f.observed).toHaveLength(cn + 1)
  expect(boards).toHaveLength(bn + 1)
  const capture = join(f.directory, 'd5-final-project.json')
  writeFileSync(capture, JSON.stringify(f.file()))
  const dbPath = join(f.directory, 'scoped-inputs.sqlite')
  const commandCount = Number(f.db.prepare('SELECT COUNT(*) FROM flow_commands').pluck().get())
  const assetCount = Number(f.db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())
  f.closeForRestart()
  const reopened = new Database(dbPath)
  try {
    reopened.pragma('foreign_keys=ON')
    const open = (id: string) =>
      id === projectId
        ? (JSON.parse(readFileSync(capture, 'utf8')) as ReturnType<typeof f.file>)
        : null
    const forbidden = async () => {
      throw Error('D5_VIEW_REPLAY_MUST_NOT_EXECUTE')
    }
    const h = new FlowAgentDesktopHost(
      reopened,
      open,
      { ledger: new FlowCommandLedger(reopened, open), isActive: () => true, deliver: forbidden },
      forbidden
    )
    const c = new FlowCoordinatorHost(reopened, open, () => true, h, forbidden, forbidden)
    h.setCoordinator(c)
    const reopenedAuth={...auth,readSavedProject:open}
    const reopenedOp = { ...op, operationId: second.operationId }
    expect(c.inspectSelectiveRefresh(reopenedOp, p, reopenedAuth)).toEqual(result)
    expect(await c.applySelectiveRefresh(reopenedOp, p, reopenedAuth)).toEqual(result)
    const reopenedOwner={...p,id:'qa-reopened-owner-session'}
    expect(c.inspectSelectiveRefresh(reopenedOp,reopenedOwner,reopenedAuth)).toEqual(result)
    expect(await c.applySelectiveRefresh(reopenedOp,reopenedOwner,reopenedAuth)).toEqual(result)
    expect(()=>c.inspectSelectiveRefresh(reopenedOp,{...p,id:'qa-other-authorized-owner'},reopenedAuth)).toThrow('WORKSPACE_FORBIDDEN')
    await expect(c.applySelectiveRefresh(reopenedOp,{...p,id:'qa-other-authorized-owner'},reopenedAuth)).rejects.toThrow('WORKSPACE_FORBIDDEN')
    expect(Number(reopened.prepare('SELECT COUNT(*) FROM flow_commands').pluck().get())).toBe(
      commandCount
    )
    expect(Number(reopened.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())).toBe(
      assetCount
    )
    expect(c.store.latest(projectId, f.root)?.outputs).toEqual(completed.outputs)
    expect(refreshConfirms).toBe(2)
    expect(boards).toHaveLength(bn + 1)
  } finally {
    reopened.close()
  }
  const remounted=await mount(pelicanGraph(),{resumeDirectory:f.directory,
    scopedModel:()=>{throw Error('U11_MUST_NOT_CALL_MODEL')},
    respond:()=>{throw Error('U11_MUST_NOT_SUBMIT') }})
  state.db=remounted.db;state.root=remounted.directory
  const reopenedReader=(id:string)=>id===projectId?remounted.file():null
  const ws=new StageWorkspaceHost(remounted.db,{readProject:reopenedReader,isActive:()=>true,
    authorize:principal=>({principalId:principal.id,readBody:true,write:true,canReadTurn:()=>true})})
  let historyConfirmations=0
  const history=new StageRevisionHost(remounted.db,{workspace:ws,coordinator:remounted.coordinator,readProject:reopenedReader,
    confirm:async prompt=>{
      historyConfirmations++
      expect(prompt.before).toEqual({kind:'text',text:draft})
      expect(prompt.after).toEqual({kind:'text',text:QA_CARD.proposal.role})
      expect(prompt.affected).toEqual([shapeId('board')])
      return true // controlled QA modal adapter, not a human signoff
    }})
  const currentBranch=ws.open(target,p)
  const source={...target,branchId:currentBranch.branchId}
  const v1=deliveries.get('role')!,v2=version.outputRefs[0]
  expect(history.history(source,p)).toMatchObject({versions:[{versionId:v1.versionId,kind:'text'}]})
  await expect(history.cloneHistory({...source,expectedRevision:currentBranch.revision,historyVersionId:v2.versionId,operationId:'d5-u11-invalid'},p)).rejects.toThrow('WORKSPACE_HISTORY_UNVERIFIED')
  const cloneRequest={...source,expectedRevision:currentBranch.revision,historyVersionId:v1.versionId,operationId:'d5-u11-clone'}
  const clone=await history.cloneHistory(cloneRequest,p)
  expect(clone.branchId).not.toBe(currentBranch.branchId)
  expect(ws.get({...target,branchId:clone.branchId},p).draft).toBe(QA_CARD.proposal.role)
  expect(await history.cloneHistory(cloneRequest,p)).toEqual(clone)
  const v3Intent={projectId,revisionId:'d5-u11-adopt'}
  expect(history.preview({...target,branchId:clone.branchId,expectedRevision:clone.revision,
    baseVersionId:v2.versionId,operationId:v3Intent.revisionId},p).state).toBe('previewed')
  const taskStore=new FlowTaskStore(remounted.db)
  const roleTask=(taskId:string)=>taskStore.read(agentThread({projectId,agentNodeId:target.nodeId,taskId}))
  const gateV1=roleTask(professional.binding.taskId).humanGate!.gateId
  const gateV2=roleTask(version.taskId).humanGate!.gateId
  expect(gateV2).not.toBe(gateV1)
  expect(await history.apply(v3Intent,p)).toMatchObject({state:'decision_saved'})
  const v3Task=remounted.coordinator.store.latest(projectId,remounted.root)!.stageRevision!.newTaskId
  const gateV3=roleTask(v3Task).humanGate!.gateId
  expect(new Set([gateV1,gateV2,gateV3]).size).toBe(3)
  const v3=await history.recover(v3Intent,p)
  expect(v3.state).toBe('projected');expect(v3.versionId).not.toBe(v1.versionId);expect(v3.versionId).not.toBe(v2.versionId)
  expect(remounted.assets.read(projectId,v3.versionId!).value).toEqual({kind:'text',text:QA_CARD.proposal.role})
  expect(remounted.assets.read(projectId,v2.versionId).value).toEqual({kind:'text',text:draft})
  const future=remounted.coordinator.store.latest(projectId,remounted.root)!
  expect(future.stageRefreshRequired).toEqual([shapeId('board')])
  expect(future.stageDeliveries?.find(d=>d.nodeId===shapeId('board'))).toMatchObject({stale:true,outputRefs:completed.outputs})
  expect(future.outputs).toEqual([])
  expect(await history.recover(v3Intent,p)).toEqual(v3)
  expect(Number(remounted.db.prepare('SELECT COUNT(*) FROM flow_commands').pluck().get())).toBe(commandCount)
  expect(Number(remounted.db.prepare('SELECT COUNT(*) FROM flow_asset_versions').pluck().get())).toBe(assetCount+1)
  expect(historyConfirmations).toBe(1);expect(remounted.observed).toHaveLength(0);expect(remounted.requests).toHaveLength(0)
  expect(taskStore.humanAccepted(agentThread(roleTask(v3Task).snapshot),future.stageDeliveries!.find(d=>d.nodeId===target.nodeId&&!d.stale)!.outputRefs)).toBe(true)
  expect(mediaSubmissions).toBe(0)
}, 90000)
