import { StageRevisionHost } from '../src/main/agent-flow/stage-revision-host'
import {
  StageWorkspaceHost,
  stageWorkspaceFlagKey
} from '../src/main/agent-flow/stage-workspace-host'
// @vitest-environment jsdom
// Isolated engineering replay only: test inputs exercise published actions; never a human U/R signoff.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type Database from 'better-sqlite3'
import type { ServerResponse } from 'node:http'
import { writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { materializeDualPelican, dualPelicanGraph } from './helpers/dual-pelican-qa-materialize'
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
import { QA_CARD } from './harness/agent-flow/stage-workspace/pelican-graph'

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
it('D5 E20 real dual exits refresh chosen final + necessary board; alternate stays historical', async () => {
  const sent: { key: string; raw: string }[] = [],
    boards: string[] = [],
    reachErrors: string[] = []
  let mediaSubmissions = 0
  let expectedRole = QA_CARD.proposal.role
  const f = await mount(dualPelicanGraph(), {
    buildPersistedProject: async (db, directory) => {
      state.db = db
      state.root = directory
      vi.stubEnv('CANVAS_DATA_DIR', directory)
      const loaded = await materializeDualPelican(projectId)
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
    sourceGraph: { definitionId: 'pelican-two-outputs', version: 1 },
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
  expect(boards).toHaveLength(3)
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
  const business = ['script', ...scope, 'board', 'board-alt', 'board-final']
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
        expect(prompt.affected).toEqual([
          shapeId('board'),
          shapeId('board-alt'),
          shapeId('board-final')
        ])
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
  expect(final.stageRefreshRequired).toEqual([
    shapeId('board'),
    shapeId('board-alt'),
    shapeId('board-final')
  ])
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
  let confirms = 0
  let restrictPredecessor=true
  const quoteExpiry = Date.now() + 120000
  const auth: import('../src/main/agent-flow/selective-refresh-host-contract').RefreshAuthority = {
    readSavedProject:reader,
    authorize: (principal,_operation,scopeIds) =>
      principal.id===p.id&&principal.source==='desktop'&&
      (!restrictPredecessor||!scopeIds.includes(shapeId('board')))
        ? {stablePrincipalScope:'fixture-owner',authorizationRevision:'qa-fixture-explicit-auth'}
        : null,
    quote: () => ({
      kind: 'bounded',
      quoteId: 'synthetic-local-no-charge',
      currency: 'CNY',
      maxMinorUnits: 0,
      expiresAt: quoteExpiry
    }),
    confirm: async (prompt) => {
      confirms++
      if (prompt.request.operationId === 'dual-select')
        expect(prompt.scope).toMatchObject({
          selected: [shapeId('board-final')],
          required: [shapeId('board')],
          approvedCandidate: [shapeId('board'), shapeId('board-final')],
          retainedStale: [shapeId('board-alt')]
        })
      else expect(prompt.scope.approvedCandidate).toEqual([shapeId('board-alt')])
      return true // synthetic adapter only
    }
  }
  const op = { projectId, coordinatorId: f.root, runId: run.taskId, operationId: 'dual-select' }
  expectedRole = draft
  expect(()=>f.coordinator.previewSelectiveRefresh({...op,selectedNodeIds:[shapeId('board-final')]},p,auth))
    .toThrow('WORKSPACE_FORBIDDEN')
  expect(f.observed).toHaveLength(cn);expect(confirms).toBe(0)
  restrictPredecessor=false
  // The native-confirmation adapter changes the currently trusted quote after rendering
  // it; the admission CAS must reject before a ledger/provider call.
  let alteredPrice=0, alteredConfirmations=0
  const changedQuote={...auth,quote:()=>({kind:'bounded' as const,quoteId:'qa-price',currency:'CNY',maxMinorUnits:alteredPrice,expiresAt:quoteExpiry}),
    confirm:async()=>{alteredConfirmations++;alteredPrice=1;return true}}
  const changedOp={...op,operationId:'dual-price-changed'}
  f.coordinator.previewSelectiveRefresh({...changedOp,selectedNodeIds:[shapeId('board-final')]},p,changedQuote)
  await expect(f.coordinator.applySelectiveRefresh(changedOp,p,changedQuote)).rejects.toThrow('FLOW_REFRESH_PREVIEW_CHANGED')
  expect(alteredConfirmations).toBe(1);expect(f.observed).toHaveLength(cn);expect(boards).toHaveLength(bn)
  let grantEpoch='grant-v1'
  const changedGrant={...auth,authorize:(principal:Parameters<typeof auth.authorize>[0],operation:Parameters<typeof auth.authorize>[1],ids:Parameters<typeof auth.authorize>[2],action:Parameters<typeof auth.authorize>[3])=>{
    const grant=auth.authorize(principal,operation,ids,action)
    return grant?{...grant,authorizationRevision:grantEpoch}:null},
    confirm:async()=>{grantEpoch='grant-v2';return true}}
  const grantOp={...op,operationId:'dual-grant-changed'}
  f.coordinator.previewSelectiveRefresh({...grantOp,selectedNodeIds:[shapeId('board-final')]},p,changedGrant)
  await expect(f.coordinator.applySelectiveRefresh(grantOp,p,changedGrant)).rejects.toThrow('FLOW_REFRESH_PREVIEW_CHANGED')
  expect(f.observed).toHaveLength(cn);expect(boards).toHaveLength(bn);expect(confirms).toBe(0)
  const preview = f.coordinator.previewSelectiveRefresh(
    { ...op, selectedNodeIds: [shapeId('board-final')] },
    p,
    auth
  )
  expect(preview.plan.required).toEqual([shapeId('board')])
  const result = await f.coordinator.applySelectiveRefresh(op, p, auth)
  expect(result.state).toBe('partial')
  expect(result.completed.map((c) => c.nodeId)).toEqual([shapeId('board'), shapeId('board-final')])
  expect(result.retainedStale).toEqual([shapeId('board-alt')])
  expect(boards).toHaveLength(bn + 2)
  expect(f.observed).toHaveLength(cn + 2)
  expect(sent).toHaveLength(n)
  expect(f.observed.slice(cn).map((o) => o.grant.command.targetNodeId)).toEqual([
    shapeId('board'),
    shapeId('board-final')
  ])
  const partial = f.coordinator.store.latest(projectId, f.root)!
  expect(partial.state).toBe('blocked')
  expect(partial.outputs).toEqual([])
  expect(partial.stageRefreshRequired).toEqual([shapeId('board-alt')])
  const alt = partial.stageDeliveries!.find((d) => d.nodeId === shapeId('board-alt'))
  expect(alt).toMatchObject({ stale: true, outputRefs: [deliveries.get('board-alt')] })
  expect(f.assets.read(projectId, deliveries.get('board-alt')!.versionId).ref).toEqual(
    deliveries.get('board-alt')
  )
  expect(f.observed[cn + 1].grant.inputs[0].versions[0].ref).toEqual(
    f.observed[cn].receipt.outputRefs[0]
  )
  expect(await f.coordinator.applySelectiveRefresh(op, p, auth)).toEqual(result)
  expect(confirms).toBe(1)
  expect(f.observed).toHaveLength(cn + 2)
  const second = { ...op, operationId: 'dual-alt' }
  f.coordinator.previewSelectiveRefresh(
    { ...second, selectedNodeIds: [shapeId('board-alt')] },
    p,
    auth
  )
  const done = await f.coordinator.applySelectiveRefresh(second, p, auth)
  expect(done.state).toBe('completed')
  expect(done.completed.map((c) => c.nodeId)).toEqual([shapeId('board-alt')])
  expect(f.observed.at(-1)?.grant.command.targetNodeId).toBe(shapeId('board-alt'))
  expect(boards).toHaveLength(bn + 3)
  expect(f.observed).toHaveLength(cn + 3)
  expect(sent).toHaveLength(n)
  const current = f.coordinator.store.latest(projectId, f.root)!
  expect(current.state).toBe('completed')
  expect(current.stageRefreshRequired).toBeUndefined()
  expect(current.outputs).toEqual([
    ...f.observed[cn + 1].receipt.outputRefs,
    ...f.observed[cn + 2].receipt.outputRefs
  ])
  expect(reachErrors).toEqual([])
  expect(confirms).toBe(2)
}, 90000)
