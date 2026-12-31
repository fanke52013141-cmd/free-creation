// @vitest-environment jsdom
// Isolated engineering replay only: test inputs exercise published actions; never a human U/R signoff.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type Database from 'better-sqlite3'
import type { ServerResponse } from 'node:http'
import { writeFileSync } from 'node:fs'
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
it('D0 initial run: a human task, three explicitly scoped agents, one collaborative gate, three actual receipts, and a text-only all-join', async () => {
  const sent: { key: string; raw: string }[] = [],
    boards: string[] = [],
    reachErrors: string[] = []
  let mediaSubmissions = 0
  const f = await mount(pelicanGraph(), {
    buildPersistedProject: async(db,directory)=>{
      state.db=db; state.root=directory; vi.stubEnv('CANVAS_DATA_DIR',directory)
      const loaded=await materializePelican(projectId)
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
          !scope.every((k) => user.includes(QA_CARD.proposal[k])) ||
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
          .filter((s: string) => scope.some((k) => s.includes(QA_CARD.proposal[k])))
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
  expect(graphCanvasVersion(f.db,f.file(),f.root)).toMatchObject({sourceGraph:{definitionId:'pelican-01',version:1},diverged:false})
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
    expect(match.source?.portId).toBe('out-text')
    expect(match.to).toBe('in-text')
    expect(match.ref).toEqual(deliveries.get(k))
    const privateCall=f.observed.find(o=>o.grant.command.targetNodeId===shapeId(k+'-tool'))!
    expect(privateCall.grant.command.agentNodeId).toBe(shapeId(k))
    expect(privateCall.receipt.state).toBe('committed')
    expect(privateCall.receipt.outputRefs).toEqual([match.ref])
    expect(match.ref.sourceNodeId).toBe(shapeId(k+'-tool'))
    expect(f.assets.read(projectId, match.ref.versionId).value).toEqual({kind:'text',text:QA_CARD.proposal[k]})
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
  if (process.env.AF_PELICAN_INITIAL_REPORT)
    writeFileSync(
      process.env.AF_PELICAN_INITIAL_REPORT,
      JSON.stringify(
        {
          level: 'isolated-synthetic-host/renderer-adapter',
          desktop: false,
          humanSignoff: false,
          paidProvider: false,
          observedTerminal: end.task.state,
          observedStageVersions: versions,
          observedBoardRoleVersion:alias(boardRole.versionId),
          observedBusinessChildren: run.children
            .filter((x) => ['script', ...scope, 'board'].some((k) => x.nodeId === shapeId(k)))
            .map((x) => ({ stage: x.nodeId, state: x.state, round: x.round })),
          mediaSubmissions,
          wireCounts: {
            role: sent.filter((x) => x.key === 'role').length,
            scene: sent.filter((x) => x.key === 'scene').length,
            prop: sent.filter((x) => x.key === 'prop').length,
            board: boards.length
          },
          grants: toolTargets,
          logicalInputs: bindings.map(b=>b.source), physicalInputs:bindings.map(b=>b.ref.sourceNodeId),
          roleVersionMatches: boardRole.versionId===deliveries.get('role')!.versionId,
          privateMarkerHits: [...sent.map((x) => x.raw), ...boards].filter((raw) =>
            raw.includes(QA_CARD.privateNote)
          ).length
        },
        null,
        2
      )
    )
}, 45000)
