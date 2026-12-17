// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { ServerResponse } from 'node:http'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { FlowAgentCollaboration, FlowAgentReply } from '../src/shared/agent-flow/desktop-tasks'
import { HumanTaskInstanceSchema } from '../src/shared/agent-flow/node-contracts'
import { admitHumanTaskSubmission } from '../src/shared/agent-flow/human-task-submission'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'
import { compileFlowGraph } from '../src/shared/agent-flow/flow-graph-compiler'
import { buildCapabilityCatalog } from '../src/shared/agent-flow/capability-catalog'
import { FlowDefinitionStore } from '../src/main/agent-flow/definition-store'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import {
  agent, allowed, hidden, internal, mount, projectId, scopedGraph, sendTool, shapeId, sink, writer
} from './helpers/agent-flow-minimum-input-fixture'

/* Independent acceptance: real SQLite on disk, desktop/coordinator hosts, renderer command
 * implementation, SDK and bounded loopback SSE. Synthetic model frames + Electron bridge fixture.
 * No external providers, credentials, real projects or native-window IPC claims. */
const ROOT_GOAL_V2 = 'Independent V2 template goal, never used on active V1'
const EDIT = { kind: 'text', text: 'P3 已采用的人工 V2 🎬' } as const
const DRAFT = { kind: 'text', text: allowed } as const
const HUMAN = { kind: 'text', text: 'P3 独立人工产出 🎭' } as const
const FEEDBACK = 'P3_NOT_A_FORMAL_DELIVERABLE'
const STAGE = shapeId(agent)
const FLOW_INPUT = { projectId, nodeId: STAGE }
const FAIL_IF_EXPOSED = hidden.slice(0, 40)
type Mode = 'human' | 'autonomous' | 'collaborative'
type Mounted = Awaited<ReturnType<typeof mount>>
type Frame = { body: string; action: 'execute' | 'finish' | 'discuss'; parsed: unknown }

function p3Graph(mode: Mode) {
  const base = scopedGraph()
  return FlowGraphSchema.parse({
    ...base,
    graphId: 'qa-human-delivery',
    name: 'P3 same source→stage→sink',
    nodes: base.nodes.flatMap((node) => {
      if (mode === 'human' && node.nodeId === internal) return []
      if (node.nodeId !== agent || mode === 'autonomous') return [node]
      if (mode === 'collaborative')
        return [{ ...node, participation: mode, decisions: { allowed: ['approve', 'edit', 'reject', 'respond'] } }]
      const humanStage = {
        nodeId: node.nodeId,
        title: node.title,
        goal: node.goal,
        completion: node.completion,
        kind: 'human-task',
        participation: 'human',
        humanOutputType: 'text',
        scopedInputs: {
          budgetBytes: 2048,
          requestBudgetBytes: 32768,
          selectors: [{
            sourceStageKey: writer,
            sourcePortId: 'out-json',
            path: 'evidence',
            required: true,
            as: 'json',
            consumer: { kind: 'human', nodeId: agent, targetPortId: 'in-json' }
          }]
        }
      }
      return [humanStage]
    }),
    edges: mode === 'human' ? base.edges.filter(({ to }) => to.nodeId !== internal) : base.edges
  })
}

function sseReply(res: ServerResponse, ordinal: number, text: string) {
  const frame = (delta: object, end: string | null) => 'data: ' + JSON.stringify({
    id: 'p3-fixture-' + ordinal,
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fixture',
    choices: [{ index: 0, delta, finish_reason: end }]
  }) + '\n\n'
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(frame({ content: text }, null) + frame({}, 'stop') + 'data: [DONE]\n\n')
}

async function harness(mode: Mode) {
  const graph = p3Graph(mode)
  const wire: Frame[] = []
  const f = await mount(graph, {
    scopedModel(url, assets, taskId) {
      const transport = createScopedAgentFetchTransport(
        (fetcher) => createOpenAICompatible({ name: 'p3-local', baseURL: url, fetch: fetcher }).chatModel('fixture'),
        fetch
      )
      return new AgentSdkModel(transport.model, projectId, assets, {
        taskId, traceId: 'p3-fixture'
      }, undefined, transport)
    },
    respond(raw, res, ordinal) {
      const request = JSON.parse(raw) as {
        tools?: unknown[]
        messages: Array<{ role: string; content: string }>
      }
      const user = request.messages.find(({ role }) => role === 'user')
      if (!user) throw new Error('Missing debate/decision payload')
      const parsed = JSON.parse(user.content) as {
        receipts?: Array<{ outputRefs: unknown[] }>
      }
      const receipt = parsed.receipts?.at(-1)
      const action = !request.tools?.length ? 'discuss' : receipt ? 'finish' : 'execute'
      wire.push({ body: raw, parsed, action })
      if (action === 'discuss') return sseReply(res, ordinal, '仅讨论，不是交付')
      if (action === 'finish') return sendTool(res, 'finish_task', { outputs: receipt!.outputRefs }, ordinal)
      return sendTool(res, 'execute_node', { targetNodeId: shapeId(internal) }, ordinal)
    }
  })
  return { f, graph, wire }
}

function continuation(f: Mounted, view: FlowAgentReply['task'], eventId: string, patch = {}) {
  return f.host.run({
    projectId,
    nodeId: f.root,
    action: 'continue',
    traceId: 'p3-resume',
    spanId: 'p3-resume',
    requestId: eventId,
    eventId,
    expectedTaskId: view.taskId,
    expectedWaitRevision: view.waitRevision,
    humanConfirmed: 'gui',
    ...patch
  })
}

function current(f: Mounted) {
  const value = f.host.collaboration(FLOW_INPUT)
  if (!value) throw new Error('Expected current specialist collaboration view')
  return value
}
type View = ReturnType<typeof current>
function workbench(v: View): unknown {
  // The same test intentionally executes against the pre-P3 runtime as a red baseline.
  return Reflect.get(v, 'workbench')
}

function send(f: Mounted, from: View, eventId: string, values: Partial<FlowAgentCollaboration>) {
  return f.host.cooperate({
    ...FLOW_INPUT,
    taskId: from.task.taskId,
    waitRevision: from.task.waitRevision,
    revision: from.revision,
    eventId,
    action: 'submit',
    text: 'Independent P3 decision',
    ...values
  })
}

function sinkUses(f: Mounted) {
  return f.observed.filter(({ grant }) => grant.command.targetNodeId === shapeId(sink))
}
function snapshot(f: Mounted, taskId: string) {
  const row = f.db.prepare(
    'SELECT snapshot_json FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=? AND task_id=?'
  ).get(projectId, STAGE, taskId) as { snapshot_json: string } | undefined
  if (!row) throw new Error('Expected a current durable specialist snapshot')
  return row.snapshot_json
}
function selectedDraft(v: View) {
  const gate = v.task.humanGate
  if (!gate?.proposalRefs[0]) throw new Error('Expected an exact, eligible draft on a waiting gate')
  return { gate, ref: gate.proposalRefs[0] }
}

describe('P3 independent host + SQLite + real SDK over loopback', () => {
  it('same graph handoff, pure human: reads only frozen input, produces only submitted version, zero SDK', async () => {
    const { f, wire } = await harness('human')
    const waiting = await f.submit()
    expect(waiting.task.state).toBe('waiting')
    expect(wire).toHaveLength(0)
    expect(sinkUses(f)).toHaveLength(0)
    const shape = f.card(STAGE)
    const instance = HumanTaskInstanceSchema.parse(JSON.parse(String(shape.meta.humanTask)))
    expect(String(shape.meta.humanTaskView)).toContain('AUTHORIZED_')
    expect(String(shape.meta.humanTaskView)).not.toContain(FAIL_IF_EXPOSED)
    const pending = admitHumanTaskSubmission(shape, {
      submissionId: 'p3-user-a',
      expectedRevision: instance.revision,
      binding: instance.binding!,
      value: HUMAN
    })
    if (!pending.ok) throw new Error(pending.code)
    shape.meta.humanTaskPending = JSON.stringify(pending.pending)
    const receipt = await continuation(f, waiting.task, 'p3-human-complete')
    expect(receipt.task.state).toBe('completed')
    expect(wire).toHaveLength(0)
    const [downstream] = sinkUses(f)
    expect(sinkUses(f)).toHaveLength(1)
    const exact = downstream.grant.inputs[0].versions[0]
    expect(exact.value).toEqual(HUMAN)
    expect(exact.ref.sourceNodeId).toBe(STAGE)
    expect(f.assets.read(projectId, exact.ref.versionId).value).toEqual(HUMAN)
    expect((await continuation(f, waiting.task, 'p3-human-complete')).refs).toEqual(receipt.refs)
    expect(sinkUses(f)).toHaveLength(1)
  })

  it('same graph handoff, pure AI: no artificial adopt wait and one coherent delivered version', async () => {
    const { f, wire } = await harness('autonomous')
    const result = await f.submit()
    expect(result.task.state).toBe('completed')
    expect(wire.map(({ action }) => action)).toEqual(['execute', 'finish'])
    expect(wire.every(({ body }) => !body.includes(FAIL_IF_EXPOSED))).toBe(true)
    const view = current(f)
    expect(view.task.humanGate).toBeUndefined()
    expect(sinkUses(f)).toHaveLength(1)
    const [{ grant }] = sinkUses(f)
    expect(grant.inputs[0].versions[0].value).toEqual(DRAFT)
    expect.soft(workbench(view)).toMatchObject({
      phase: 'delivered',
      delivery: { state: 'confirmed', refs: [grant.inputs[0].versions[0].ref] }
    })
  })

  it('collaboration: notes/discussion and expired/plain Continue create no downstream; approval releases exact version without another model question', async () => {
    const { f, wire } = await harness('collaborative')
    const started = await f.submit()
    const view = current(f)
    const { gate, ref } = selectedDraft(view)
    expect(started.task.state).toBe('waiting')
    const frozen = f.assets.read(projectId, ref.versionId)
    expect(frozen.value).toEqual(DRAFT)
    expect.soft(workbench(view)).toMatchObject({
      phase: 'decision-pending',
      candidateRefs: expect.arrayContaining([ref]),
      delivery: { state: 'none', refs: [] }
    })
    const before = wire.length
    await send(f, view, 'p3-note', { action: 'note', text: FEEDBACK })
    await send(f, current(f), 'p3-discussion', { action: 'discuss', text: FEEDBACK })
    expect(wire.length).toBe(before + 1)
    expect(wire.at(-1)?.action).toBe('discuss')
    expect(wire.at(-1)?.body).not.toContain(FAIL_IF_EXPOSED)
    expect(current(f).task.humanDecisionPending).toBeUndefined()
    expect.soft(workbench(current(f))).toMatchObject({ delivery: { state: 'none', refs: [] } })
    const expired = await continuation(f, started.task, 'p3-expired', {
      expectedWaitRevision: started.task.waitRevision + 1
    }).catch(() => null)
    expect(expired?.task.state).not.toBe('completed')
    const untied = await continuation(f, started.task, 'p3-plain').catch(() => null)
    expect(untied?.task.state).not.toBe('completed')
    expect(sinkUses(f)).toHaveLength(0)
    await send(f, current(f), 'p3-approve', {
      decision: 'approve', gateId: gate.gateId, selectedOutputs: [ref]
    })
    expect(sinkUses(f)).toHaveLength(0)
    expect.soft(workbench(current(f))).toMatchObject({
      phase: 'delivery-pending',
      decision: { action: 'approve', selectedRefs: [ref] },
      delivery: { state: 'pending', refs: [] }
    })
    const currentOwner = f.coordinator.inspect({ projectId, nodeId: f.root })!
    expect(currentOwner.taskId).toBe(started.task.taskId)
    const adopted = await continuation(f, currentOwner, 'p3-approved-continue')
    expect(adopted.task.state).toBe('completed')
    expect(wire.length).toBe(before + 1)
    expect(sinkUses(f)).toHaveLength(1)
    const resolved = sinkUses(f)[0].grant.inputs[0].versions[0]
    expect(resolved.ref).toEqual(ref)
    expect(f.assets.resolveInputs(projectId, [resolved.ref])[0].digest).toEqual(frozen.digest)
    expect.soft(workbench(current(f))).toMatchObject({
      phase: 'delivered', delivery: { state: 'confirmed', refs: [ref], source: 'stage-receipt' }
    })
    await continuation(f, currentOwner, 'p3-approved-continue')
    expect(sinkUses(f)).toHaveLength(1)
    expect(wire.length).toBe(before + 1)
  })

  it('two independently captured window views accept at most one edit; exactly its immutable ref/digest flows', async () => {
    const { f, wire } = await harness('collaborative')
    const waiting = await f.submit()
    const a = current(f)
    const b = current(f)
    const { gate, ref: v1 } = selectedDraft(a)
    const before = snapshot(f, a.task.taskId)
    const candidate = f.assets.read(projectId, v1.versionId)
    const alternate = { kind: 'text', text: '另一个窗口的版本' } as const
    const results = await Promise.allSettled([
      send(f, a, 'p3-two-windows-a', { decision: 'edit', gateId: gate.gateId, editedOutput: EDIT, selectedOutputs: [v1] }),
      send(f, b, 'p3-two-windows-b', { decision: 'edit', gateId: gate.gateId, editedOutput: alternate, selectedOutputs: [v1] })
    ])
    expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
    const [version] = f.assets.list(projectId, STAGE, 'out-text')
    expect(f.assets.list(projectId, STAGE, 'out-text')).toHaveLength(1)
    expect(version.ref.versionId).not.toBe(v1.versionId)
    const oneEditedValue = results[0].status === 'fulfilled' ? EDIT : alternate
    expect(f.assets.read(projectId, version.ref.versionId).value).toEqual(oneEditedValue)
    expect.soft(workbench(current(f))).toMatchObject({
      decision: { action: 'edit', selectedRefs: [version.ref] },
      delivery: { state: 'pending', refs: [] }
    })
    expect(sinkUses(f)).toHaveLength(0)
    expect(snapshot(f, a.task.taskId)).toBe(before)
    const modelCalls = wire.length
    const done = await continuation(f, waiting.task, 'p3-edit-continue')
    expect(done.task.state).toBe('completed')
    expect(sinkUses(f)).toHaveLength(1)
    const delivered = sinkUses(f)[0].grant.inputs[0].versions[0]
    expect(delivered.ref).toEqual(version.ref)
    expect(f.assets.resolveInputs(projectId, [delivered.ref])[0].digest).toBe(version.digest)
    expect(delivered.value).toEqual(oneEditedValue)
    expect(f.assets.read(projectId, v1.versionId)).toEqual(candidate)
    expect.soft(workbench(current(f))).toMatchObject({
      delivery: { state: 'confirmed', refs: [version.ref], source: 'stage-receipt' }
    })
    expect(wire.length).toBe(modelCalls)
  })

  it.each(['respond', 'reject'] as const)('%s remains a verdict, never a deliverable', async (decision) => {
    const { f } = await harness('collaborative')
    const started = await f.submit()
    const initial = current(f)
    const { gate, ref } = selectedDraft(initial)
    await send(f, initial, 'p3-feedback-' + decision, { decision, gateId: gate.gateId, text: FEEDBACK })
    expect(current(f).task.humanDecisionPending?.action).toBe(decision)
    expect.soft(workbench(current(f))).toMatchObject({
      decision: { action: decision, selectedRefs: [] }
    })
    await continuation(f, started.task, 'p3-feedback-continue-' + decision).catch(() => null)
    expect(sinkUses(f)).toHaveLength(0)
    expect(current(f).task.state).not.toBe('completed')
    expect.soft(workbench(current(f))).toMatchObject({ delivery: { state: 'none', refs: [] } })
    const actual = current(f)
    if (decision === 'reject') {
      expect.soft(workbench(actual)).toMatchObject({ phase: 'rejected', code: 'HUMAN_REJECTED' })
    } else {
      expect(actual.task.waitRevision).toBeGreaterThan(initial.task.waitRevision)
      expect(actual.task.humanGate?.gateId).not.toBe(gate.gateId)
    }
    await expect(send(f, initial, 'p3-stale-approval', {
      decision: 'approve', gateId: gate.gateId, selectedOutputs: [ref]
    })).rejects.toBeDefined()
    expect(sinkUses(f)).toHaveLength(0)
  })

  it('frozen node settings cannot replace an active snapshot; a saved V2 definition leaves V1 immutable', async () => {
    const { f, graph, wire } = await harness('collaborative')
    const definitions = new FlowDefinitionStore(
      f.db, (id) => id === projectId ? f.file() : null, () => buildCapabilityCatalog()
    )
    const v1 = definitions.publishGraph({ projectId, definitionId: 'p3-template', name: 'V1', graph })
    const started = await f.submit()
    const observed = current(f)
    const { gate, ref } = selectedDraft(observed)
    const pinned = snapshot(f, observed.task.taskId)
    const patchGraph = {
      ...graph, goal: ROOT_GOAL_V2,
      nodes: graph.nodes.map((node) => node.nodeId === agent ? { ...node, goal: ROOT_GOAL_V2 } : node)
    }
    const v2 = definitions.publishGraph({
      projectId, definitionId: 'p3-template', name: 'V2', graph: patchGraph
    })
    expect(v2.version).toBe(v1.version + 1)
    expect(v2.contentHash).not.toBe(v1.contentHash)
    expect(definitions.getGraph(projectId, 'p3-template', 1)).toEqual(v1)
    expect(definitions.getGraph(projectId, 'p3-template')).toEqual(v2)
    expect(snapshot(f, observed.task.taskId)).toBe(pinned)
    expect(wire.every(({ body }) => !body.includes(ROOT_GOAL_V2))).toBe(true)

    const card = f.card(STAGE)
    const original = card.props.config
    const calls = wire.length
    card.props.config = JSON.stringify({ ...JSON.parse(original), maxSteps: 1 })
    try {
      await expect(send(f, observed, 'p3-config-conflict', {
        decision: 'approve', gateId: gate.gateId, selectedOutputs: [ref]
      })).rejects.toMatchObject({ code: 'FLOW_REVISION_CONFLICT' })
      expect(sinkUses(f)).toHaveLength(0)
      expect(wire.length).toBe(calls)
      expect(snapshot(f, observed.task.taskId)).toBe(pinned)
    } finally {
      card.props.config = original
    }
    await send(f, current(f), 'p3-V1-still-adoptable', {
      decision: 'edit', gateId: gate.gateId, selectedOutputs: [ref], editedOutput: EDIT
    })
    expect(snapshot(f, observed.task.taskId)).toBe(pinned)
    expect((await continuation(f, started.task, 'p3-finish-original-run')).task.state).toBe('completed')
    expect(wire.length).toBe(calls)
    expect(sinkUses(f)).toHaveLength(1)
    expect(sinkUses(f)[0].grant.inputs[0].versions[0].value).toEqual(EDIT)
    const nextTemplate = compileFlowGraph(v2.graph)
    const coordinator = nextTemplate.nodes.find(({ id }) => id === f.root)!
    const specialist = nextTemplate.nodes.find(({ id }) => id === STAGE)!
    // Apply only after V1 is complete, through the same compiled canvas contract as a new template.
    f.card(f.root).props.config = coordinator.config
    f.card(f.root).props.text = coordinator.text
    f.card(STAGE).props.config = specialist.config
    f.card(STAGE).props.text = specialist.text
    const nextRun = await f.submit(undefined, 'p3-V2-new-run')
    expect(nextRun.task.taskId).not.toBe(started.task.taskId)
    expect(nextRun.task.state).toBe('waiting')
    expect(current(f).goal).toContain(ROOT_GOAL_V2)
    expect(wire.slice(calls).some(({ body }) => body.includes(ROOT_GOAL_V2))).toBe(true)
    expect(snapshot(f, observed.task.taskId)).toBe(pinned)
    expect(sinkUses(f)).toHaveLength(1)
  })

  it('real stage rework archives confirmed V1; old ref remains readable but never paints or resumes this round', async () => {
    const { f, wire } = await harness('collaborative')
    const first = await f.submit()
    const old = current(f)
    const { gate, ref } = selectedDraft(old)
    await send(f, old, 'p3-adopt-before-rework', {
      decision: 'approve', gateId: gate.gateId, selectedOutputs: [ref]
    })
    await continuation(f, first.task, 'p3-deliver-before-rework')
    const official = current(f)
    expect.soft(workbench(official)).toMatchObject({
      phase: 'delivered', delivery: { state: 'confirmed', refs: [ref] }
    })
    const uses = sinkUses(f).length
    const sent = wire.length
    const rewound = f.coordinator.reworkStage({ projectId, nodeId: f.root }, STAGE)
    expect(rewound.state).toBe('waiting')
    const afterRewind = f.host.collaboration(FLOW_INPUT)
    if (afterRewind) {
      expect.soft(workbench(afterRewind)).toMatchObject({ delivery: { refs: [] } })
      expect.soft(workbench(afterRewind)).not.toMatchObject({ phase: 'delivered' })
    }
    expect(f.assets.read(projectId, ref.versionId).value).toEqual(DRAFT)
    expect(sinkUses(f)).toHaveLength(uses)
    expect(wire.length).toBe(sent)
    const nextRun = await continuation(f, rewound, 'p3-next-after-rewind')
    expect(nextRun.task.state).toBe('waiting')
    const next = current(f)
    expect(next.task.taskId).not.toBe(old.task.taskId)
    expect(next.task.humanGate?.gateId).not.toBe(gate.gateId)
    await expect(send(f, old, 'p3-old-post-rewind', {
      decision: 'approve', gateId: gate.gateId, selectedOutputs: [ref]
    })).rejects.toBeDefined()
    expect.soft(workbench(next)).toMatchObject({ phase: 'decision-pending', delivery: { state: 'none', refs: [] } })
    expect(sinkUses(f)).toHaveLength(uses)
  })
})
