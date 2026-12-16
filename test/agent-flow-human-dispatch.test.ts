// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { prepareHumanTaskAction } from '@renderer/canvas/human-task-action'
import { useEditorStore } from '@renderer/stores/editor'
import { admitHumanTaskSubmission } from '../src/shared/agent-flow/human-task-submission'
import {
  humanTaskWaitView,
  readHumanTaskDraft,
  readHumanTaskView,
  readHumanTaskViewState
} from '../src/shared/agent-flow/human-task-view'
import { HumanTaskInstanceSchema } from '../src/shared/agent-flow/node-contracts'
import {
  allowed,
  hidden,
  legacyGraph,
  mount,
  projectId,
  shapeId,
  sink
} from './helpers/agent-flow-minimum-input-fixture'

const reviewer = 'qa-human'
const writer = 'qa-writer'
const reviewed = { kind: 'text', text: '已按实际材料修改的正式版本' } as const
const early = { kind: 'text', text: '尚未看到材料时的草稿，不得向后交付' } as const
const manifest = (selectors: object[]) => ({
  selectors,
  budgetBytes: 1024,
  requestBudgetBytes: 32768
})
function graph(scoped: boolean, path = 'evidence', replace = false) {
  const original = legacyGraph()
  const selector = { sourceStageKey: writer, path, required: true }
  return {
    ...original,
    ...(scoped ? { inputProtocol: 'scoped-v2' } : {}),
    nodes: [
      { ...original.nodes[0], ...(scoped ? { scopedInputs: manifest([]) } : {}) },
      {
        nodeId: reviewer,
        kind: 'human-task',
        title: '人工编辑',
        goal: '只显示选中的证据',
        completion: '交付人工编辑后的版本',
        humanOutputType: 'text',
        participation: 'human',
        ...(scoped
          ? {
              scopedInputs: manifest([
                {
                  ...selector,
                  sourcePortId: 'out-json',
                  as: 'json',
                  consumer: { kind: 'human', nodeId: reviewer, targetPortId: 'in-json' }
                }
              ])
            }
          : {
              inputs: {
                selectors: [selector],
                budgetBytes: 1024,
                ...(replace ? { overflow: 'ask-human' } : {})
              }
            })
      },
      {
        ...original.nodes[1],
        ...(scoped
          ? {
              scopedInputs: manifest([
                {
                  sourceStageKey: reviewer,
                  sourcePortId: 'out-text',
                  path: 'text',
                  required: true,
                  as: 'text',
                  consumer: { kind: 'tool', nodeId: sink, targetPortId: 'in-value' }
                }
              ])
            }
          : {})
      }
    ],
    edges: [
      { ...original.edges[0], to: { nodeId: reviewer, portId: 'in-json' } },
      { ...original.edges[0], from: { nodeId: reviewer, portId: 'out-text' } }
    ]
  }
}

type Mounted = Awaited<ReturnType<typeof mount>>
function current(f: Mounted) {
  const card = f.card(shapeId(reviewer))
  const instance = HumanTaskInstanceSchema.parse(JSON.parse(String(card.meta.humanTask)))
  const value = {
    submissionId: 'qa-review-1',
    expectedRevision: instance.revision,
    binding: instance.binding!,
    value: reviewed
  }
  return { card, instance, value }
}
function submitReview(f: Mounted) {
  const { card, value } = current(f)
  const result = admitHumanTaskSubmission(card, value)
  if (!result.ok) throw new Error(result.code)
  card.meta.humanTaskPending = JSON.stringify(result.pending)
}
async function uiSubmission(f: Mounted) {
  const { card, instance } = current(f)
  Object.assign(window.api, {
    flowRunOverview: async (arg: { projectId: string; nodeId: string }) => {
      const saved = await window.api.openProject(arg.projectId)
      if (!saved.ok) throw new Error('fixture unavailable')
      return {
        ok: true,
        data: {
          projectId: arg.projectId,
          overview: f.coordinator.store.overview(arg.projectId, arg.nodeId, saved.data)
        }
      }
    }
  })
  return prepareHumanTaskAction({
    editor: useEditorStore.getState().editor!,
    projectId,
    shapeId: card.id,
    ownerId: f.root,
    observed: instance,
    value: reviewed
  })
}
const attempts = (f: Mounted) =>
  f.observed.filter(({ grant }) => grant.command.targetNodeId === shapeId(reviewer))

describe.each([false, true])('managed human handoff (scoped-v2: %s)', (scoped) => {
  it('freezes only the declared view, waits for a bound submission and delivers the edited result', async () => {
    const f = await mount(graph(scoped))
    f.card(shapeId(reviewer)).meta.humanTaskPending = JSON.stringify({
      submissionId: 'early',
      expectedRevision: 1,
      value: early
    })
    const waiting = await f.submit()
    expect(waiting.task).toMatchObject({ state: 'waiting' })
    const { card, instance, value } = current(f)
    expect(instance.binding).toMatchObject({
      runId: waiting.task.taskId,
      taskId: instance.scope,
      waitRevision: instance.revision
    })
    expect(readHumanTaskDraft(card.meta.humanTaskDraft)).toEqual(early)
    expect(card.meta.humanTaskPending).toBe('')
    const view = readHumanTaskView(card.meta.humanTaskView, instance)
    expect(view.map((entry) => entry.value)).toEqual([{ kind: 'json', data: allowed }])
    expect(String(card.meta.humanTaskView)).not.toContain(hidden)
    expect(attempts(f)).toHaveLength(1)
    const open = attempts(f)[0].grant
    expect(open.command.inputs[0].assets).toHaveLength(1)
    if (scoped) {
      expect(open.command.effectiveInputPlanHash).toBe(instance.binding!.inputPlanHash)
      expect(JSON.stringify(open)).not.toContain(hidden)
    } else {
      expect(open.command.inputs[0].assets).toEqual(f.observed[1].receipt.outputRefs)
    }
    const unchanged = await f.advance(waiting.task)
    expect(unchanged.task.state).toBe('waiting')
    expect(attempts(f)).toHaveLength(1)
    const stale = { ...value, binding: { ...value.binding, runId: 'another-run' } }
    expect(admitHumanTaskSubmission(card, stale)).toMatchObject({
      ok: false,
      code: 'HUMAN_TASK_REVISION_CONFLICT'
    })
    card.meta.humanTaskPending = JSON.stringify(stale)
    const ignored = await f.advance(unchanged.task)
    expect(ignored.task.state).toBe('waiting')
    expect(attempts(f)).toHaveLength(1)
    const action = await uiSubmission(f)
    expect(action).toMatchObject({ ok: true, kind: 'pending' })
    if (!action.ok) throw new Error(action.message)
    Object.assign(card.meta, action.meta)
    expect(await uiSubmission(f)).toMatchObject({ ok: true, kind: 'replay' })
    const done = await f.advance(ignored.task)
    expect(done.task).toMatchObject({ state: 'completed' })
    expect(attempts(f)).toHaveLength(2)
    const resume = attempts(f)[1]
    expect(resume.grant.command.inputs).toEqual(open.command.inputs)
    expect(resume.grant.command.routedInputEdgeIds).toEqual(open.command.routedInputEdgeIds)
    expect(resume.receipt.state).toBe('committed')
    expect(f.observed.at(-1)?.grant.inputs[0].versions[0].value).toEqual(reviewed)
    expect(f.observed.at(-1)?.grant.command.targetNodeId).toBe(shapeId(sink))
    expect(card.meta.humanTaskView).toBe('')
    const commands = f.observed.length
    expect((await f.advance(ignored.task)).refs).toEqual(done.refs)
    expect(f.observed).toHaveLength(commands)
    expect(f.requests).toHaveLength(0)
  })
  it.each(['parent', 'target'])(
    'lost %s ownership cannot consume a wait or schedule a command',
    async (lost) => {
      const f = await mount(graph(scoped))
      const waiting = await f.submit()
      submitReview(f)
      const { store } = f.coordinator
      const before = store.latest(projectId, f.root)!
      const lostId = lost === 'parent' ? f.root : shapeId(reviewer)
      f.db
        .prepare('DELETE FROM flow_coordination_scope WHERE project_id=? AND node_id=?')
        .run(projectId, lostId)
      expect(await uiSubmission(f)).toMatchObject({ ok: false })
      await expect(f.advance(waiting.task)).rejects.toMatchObject({
        code: 'HUMAN_TASK_REVISION_CONFLICT'
      })
      const after = store.latest(projectId, f.root)!
      expect(after).toMatchObject({
        state: 'waiting',
        waitRevision: before.waitRevision,
        revision: before.revision
      })
      expect(attempts(f)).toHaveLength(1)
      store.reoccupy(after, [lostId])
      expect((await f.advance(waiting.task)).task.state).toBe('completed')
    }
  )
  it.each(['waitRevision', 'inputPlanHash'])(
    'a changed card and matching submission cannot rewrite the saved %s',
    async (field) => {
      const f = await mount(graph(scoped))
      const waiting = await f.submit()
      const { card, instance, value } = current(f)
      const binding = {
        ...value.binding,
        ...(field === 'waitRevision'
          ? { waitRevision: instance.revision + 1 }
          : { inputPlanHash: 'sha256:' + 'a'.repeat(64) })
      }
      card.meta.humanTask = JSON.stringify({ ...instance, revision: binding.waitRevision, binding })
      card.meta.humanTaskPending = JSON.stringify({
        ...value,
        expectedRevision: binding.waitRevision,
        binding
      })
      expect(await uiSubmission(f)).toMatchObject({ ok: false })
      await expect(f.advance(waiting.task)).rejects.toMatchObject({
        code: 'HUMAN_TASK_REVISION_CONFLICT'
      })
      expect(f.coordinator.store.latest(projectId, f.root)).toMatchObject({
        state: 'waiting',
        waitRevision: waiting.task.waitRevision
      })
      expect(attempts(f)).toHaveLength(1)
      card.meta.humanTask = JSON.stringify(instance)
      submitReview(f)
      expect((await f.advance(waiting.task)).task.state).toBe('completed')
    }
  )
  it('refuses damaged, cleared and independently rebuilt display copies even when their binding matches', async () => {
    const f = await mount(graph(scoped))
    const waiting = await f.submit()
    const { card, instance, value } = current(f)
    const original = String(card.meta.humanTaskView)
    const damaged = JSON.parse(original)
    damaged.entries = []
    expect(readHumanTaskViewState(JSON.stringify(damaged), instance).status).toBe('unavailable')
    const rebuilt = humanTaskWaitView(
      shapeId(reviewer),
      value.binding,
      new Map([
        [
          'in-json',
          [
            {
              type: 'json',
              value: { kind: 'json', data: 'material changed after opening' },
              source: { nodeId: shapeId(writer), portId: 'out-json', runId: 'older' },
              createdAt: 0
            }
          ]
        ]
      ])
    )
    for (const bad of ['', JSON.stringify(damaged), rebuilt]) {
      card.meta.humanTaskView = bad
      expect(await uiSubmission(f)).toMatchObject({ ok: false })
      await expect(f.advance(waiting.task)).rejects.toMatchObject({
        code: 'HUMAN_TASK_REVISION_CONFLICT'
      })
      expect(attempts(f)).toHaveLength(1)
    }
    card.meta.humanTaskView = original
    submitReview(f)
    expect((await f.advance(waiting.task)).task.state).toBe('completed')
  })
  it('blocks missing required input before human dispatch', async () => {
    const f = await mount(graph(scoped, 'absent'))
    const code = scoped ? 'AGENT_EFFECTIVE_INPUT_BLOCKED' : 'FLOW_CONTEXT_REQUIRED_MISSING'
    await expect(f.submit()).rejects.toMatchObject({ code })
    expect(f.coordinator.store.latest(projectId, f.root)).toMatchObject({ state: 'blocked', code })
    expect(attempts(f)).toHaveLength(0)
    expect(f.card(shapeId(reviewer)).meta.humanTask).toBeUndefined()
  })
})

it('asks for a shorter v1 replacement without forwarding the rejected material or charging a wait', async () => {
  const f = await mount(graph(false, 'private', true))
  const budget = await f.submit()
  expect(budget.task.state).toBe('waiting')
  expect(attempts(f)).toHaveLength(0)
  const replacement = '只把这一行给人工编辑'
  const waiting = await f.advance(budget.task, { contextMaterial: replacement })
  expect(waiting.task.state).toBe('waiting')
  const { card, instance } = current(f)
  expect(readHumanTaskView(card.meta.humanTaskView, instance).map((entry) => entry.value)).toEqual([
    { kind: 'text', text: replacement }
  ])
  expect(attempts(f)[0].grant.inputs).toEqual([])
  expect(JSON.stringify(attempts(f)[0].grant)).not.toContain(hidden)
  submitReview(f)
  const done = await f.advance(waiting.task)
  expect(done.task.state).toBe('completed')
  expect(attempts(f)[1].grant.inputs).toEqual([])
  expect(f.observed.at(-1)?.grant.inputs[0].versions[0].value).toEqual(reviewed)
})

it('rejects a new v1 command after a no-selector managed human has lost its parent', async () => {
  const f = await mount(graph(false))
  await f.start()
  const command = f.observed[0].grant.command
  const parent = f.coordinator.store.latest(projectId, f.root)!
  f.coordinator.store.release(parent)
  expect(() => f.ledger.prepare({ ...command, commandId: 'stale-human-command' })).toThrow(
    'FLOW_INPUT_PLAN_INTEGRITY_INVALID'
  )
  expect(f.observed).toHaveLength(1)
})

it.each([false, true])(
  'two human-only steps finish under maxSteps=2 without charging polling or resubmission (v2: %s)',
  async (scoped) => {
    const original = graph(scoped)
    const f = await mount({
      ...original,
      budgets: { maxSteps: 2 },
      nodes: original.nodes.slice(0, 2),
      edges: [original.edges[0]],
      exits: [reviewer]
    })
    const waiting = await f.submit()
    const poll = await f.advance(waiting.task)
    expect(poll.task).toMatchObject({ state: 'waiting', decisions: 2 })
    submitReview(f)
    const done = await f.advance(poll.task)
    expect(done.task).toMatchObject({ state: 'completed', decisions: 2 })
    expect(f.observed.map(({ receipt }) => receipt.state)).toEqual([
      'skipped',
      'committed',
      'skipped',
      'committed'
    ])
    expect(done.refs).toEqual(f.observed[3].receipt.outputRefs)
    expect(f.requests).toHaveLength(0)
  }
)

// Fault-inject the gap between the real ledger transaction and the next coordinator
// checkpoint. Do not fabricate receipts, edit rows or replay an executor during recovery.
async function stopAfterReceipt(f: Mounted, stop: 'skipped' | 'committed') {
  const { store } = f.coordinator
  const save = store.save.bind(store)
  const execute = f.host.executeNodeCommand.bind(f.host)
  let offline = false
  const write = vi.spyOn(store, 'save').mockImplementation((...args) => {
    if (offline) throw new Error('fixture-storage-gap')
    return save(...args)
  })
  const delivery = vi
    .spyOn(f.host, 'executeNodeCommand')
    .mockImplementation(async (cmd, signal) => {
      const result = await execute(cmd, signal)
      if (cmd.targetNodeId === shapeId(reviewer) && result.state === stop) offline = true
      return result
    })
  try {
    if (stop === 'skipped') {
      await expect(f.submit()).rejects.toThrow('fixture-storage-gap')
    } else {
      const waiting = await f.submit()
      submitReview(f)
      await expect(f.advance(waiting.task)).rejects.toThrow('fixture-storage-gap')
    }
  } finally {
    delivery.mockRestore()
    write.mockRestore()
  }
  const saved = store.latest(projectId, f.root)!
  expect(saved.state).toBe('running')
  expect(saved.children.at(-1)?.state).toBe(stop === 'skipped' ? 'ready' : 'waiting')
  return () =>
    f.host.run({
      projectId,
      nodeId: f.root,
      traceId: 'crash-test',
      spanId: 'crash',
      action: 'reconcile',
      requestId: 'recover-' + stop,
      eventId: 'recover-' + stop,
      expectedTaskId: saved.taskId,
      expectedWaitRevision: saved.waitRevision
    })
}

describe.each([false, true])('managed human crash recovery (v2: %s)', (scoped) => {
  it.each(['skipped', 'committed'] as const)(
    'restores the exact %s receipt without another human command',
    async (stop) => {
      const f = await mount(graph(scoped))
      const recover = await stopAfterReceipt(f, stop)
      const before = f.observed.length
      const recovered = await recover()
      expect(recovered.task.state).toBe('waiting')
      expect(recovered.task.children?.at(-1)?.state).toBe(
        stop === 'skipped' ? 'waiting' : 'completed'
      )
      expect(f.observed).toHaveLength(before)
      if (stop === 'skipped') submitReview(f)
      const done = await f.advance(recovered.task)
      expect(done.task).toMatchObject({ state: 'completed', decisions: 3 })
      expect(attempts(f).map(({ receipt }) => receipt.state)).toEqual(['skipped', 'committed'])
      expect(f.observed.at(-1)?.grant.inputs[0].versions[0].value).toEqual(reviewed)
    }
  )

  it.each(['skipped', 'committed'] as const)(
    'does not repair a %s receipt from a contradictory display or submission',
    async (stop) => {
      const f = await mount(graph(scoped))
      const recover = await stopAfterReceipt(f, stop)
      const before = f.observed.length
      const { card, instance } = current(f)
      const original = { ...card.meta }
      if (stop === 'skipped') {
        // Structurally valid copy and locally consistent fingerprint, but different evidence.
        card.meta.humanTaskView = humanTaskWaitView(
          shapeId(reviewer),
          instance.binding!,
          new Map([
            [
              'in-json',
              [
                {
                  type: 'json',
                  value: { kind: 'json', data: 'different after restart' },
                  source: { nodeId: shapeId(writer), portId: 'out-json', runId: 'unknown' },
                  createdAt: 0
                }
              ]
            ]
          ])
        )
      } else {
        // Same value, different decision. Matching text alone is not a receipt.
        card.meta.humanTask = JSON.stringify({ ...instance, lastSubmissionId: 'other-submission' })
      }
      const blocked = await recover()
      expect(blocked.task).toMatchObject({
        state: 'blocked',
        code: 'FLOW_TASK_CHECKPOINT_UNCONFIRMED'
      })
      expect(blocked.refs).toEqual([])
      expect(f.observed).toHaveLength(before)
      Object.assign(card.meta, original)
      const repaired = await recover()
      expect(repaired.task.state).toBe('waiting')
      expect(f.observed).toHaveLength(before)
      if (stop === 'skipped') submitReview(f)
      expect((await f.advance(repaired.task)).task.state).toBe('completed')
      expect(attempts(f).map(({ receipt }) => receipt.state)).toEqual(['skipped', 'committed'])
    }
  )
})
