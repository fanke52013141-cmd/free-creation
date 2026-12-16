import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { humanTaskExecutor } from '../src/shared/engine/executors/humanTask'
import type { NodeExecutionContext } from '../src/shared/engine/executor-types'
import {
  humanTaskWaitView,
  readHumanTaskView,
  readHumanTaskViewState
} from '../src/shared/agent-flow/human-task-view'
import { prepareHumanTaskManifest } from '../src/main/agent-flow/human-task-input'
import type { ContractInputMap } from '../src/shared/engine/inputs'
import {
  admitHumanTaskSubmission,
  hasBoundHumanSubmission,
  humanTaskInputBindingHash,
  humanTaskInputBindingPayload
} from '../src/shared/agent-flow/human-task-submission'

const binding = {
  runId: 'r',
  taskId: 't',
  waitRevision: 4,
  inputPlanHash: 'sha256:' + 'a'.repeat(64)
}
const proposal = {
  submissionId: 's',
  expectedRevision: 4,
  value: { kind: 'text' as const, text: 'fresh' },
  binding
}
function shapeOf() {
  return {
    id: 'human',
    props: { nodeType: 'human-task', config: '{"schemaVersion":1}' },
    meta: {
      humanTask: JSON.stringify({
        schemaVersion: 1,
        nodeId: 'human',
        revision: 4,
        scope: 't',
        binding,
        status: 'pending'
      }),
      humanTaskPending: '',
      humanTaskDraft: JSON.stringify({ value: proposal.value })
    }
  }
}

it('replay requires the observed assignment and full wait binding, not just a revision', () => {
  const shape = shapeOf()
  expect(hasBoundHumanSubmission(shape.meta, binding)).toBe(false)
  const first = admitHumanTaskSubmission(shape, proposal)
  expect(first).toMatchObject({ ok: true, replay: false, pending: proposal })
  if (!first.ok) throw new Error('admission')
  shape.meta.humanTaskPending = JSON.stringify(first.pending)
  expect(hasBoundHumanSubmission(shape.meta, binding)).toBe(true)
  expect(admitHumanTaskSubmission(shape, { ...proposal, submissionId: 'retry' })).toMatchObject({
    ok: true,
    replay: true,
    pending: proposal
  })
  expect(admitHumanTaskSubmission({ ...shape, id: 'other-node' }, proposal)).toMatchObject({
    ok: false
  })
  expect(admitHumanTaskSubmission(shape, { ...proposal, binding: undefined })).toMatchObject({
    ok: false
  })
  expect(
    admitHumanTaskSubmission({ ...shape, meta: {} }, { ...proposal, expectedRevision: 1 })
  ).toMatchObject({ ok: false })
})

it.each([
  { runId: 'other-run' },
  { taskId: 'other-task' },
  { waitRevision: 5 },
  { inputPlanHash: 'sha256:' + 'b'.repeat(64) }
])('rejects a stale or cross-scope submission: %o', (changed) => {
  const shape = shapeOf()
  const stale = { ...proposal, binding: { ...binding, ...changed } }
  shape.meta.humanTaskPending = JSON.stringify(stale)
  expect(admitHumanTaskSubmission(shape, stale)).toMatchObject({ ok: false })
  expect(hasBoundHumanSubmission(shape.meta, binding)).toBe(false)
  expect(hasBoundHumanSubmission(shape.meta, stale.binding)).toBe(false)
})

it('shares one fixed-input payload and digest across main and renderer; order of deliveries is semantic', async () => {
  const ref = {
    assetId: 'asset',
    versionId: 'v1',
    sourceNodeId: 'writer',
    sourcePortId: 'out-text'
  }
  const data = {
    runId: 'run',
    taskId: 'child',
    targetNodeId: 'review',
    inputs: [{ targetPortId: 'in-text', assets: [ref, { ...ref, versionId: 'v2' }] }]
  }
  const expected =
    'sha256:' + createHash('sha256').update(humanTaskInputBindingPayload(data)).digest('hex')
  expect(await humanTaskInputBindingHash(data)).toBe(expected)
  expect(await humanTaskInputBindingHash({ ...data, routedInputEdgeIds: [] })).not.toBe(expected)
  expect(
    await humanTaskInputBindingHash({
      ...data,
      inputs: [{ targetPortId: 'in-text', assets: [...data.inputs[0].assets].reverse() }]
    })
  ).not.toBe(expected)
})

import {
  NodeExecuteCommandSchema,
  type NodeExecuteCommand
} from '../src/shared/agent-flow/commands'

const controlledCommand = NodeExecuteCommandSchema.parse({
  schemaVersion: 1,
  kind: 'node.execute',
  commandId: 'grant',
  projectId: 'p',
  taskId: 't',
  agentNodeId: 'main',
  targetNodeId: 'human',
  expectedSemanticRevision: 'sha256:' + 'a'.repeat(64),
  contractVersion: 1,
  inputs: [],
  traceId: 'trace',
  spanId: 'span',
  scopedHumanTask: true,
  parentCoordinatorTaskId: 'r'
})
function execute(
  meta: Record<string, unknown>,
  command: (NodeExecuteCommand & { effectiveInputPlanHash?: string }) | null = controlledCommand
) {
  const ctx = {
    node: { id: 'human' },
    projectId: 'p',
    shape: { ...shapeOf(), meta },
    ...(command ? { humanTaskScope: command.taskId, humanTaskCommand: command } : {}),
    inputs: new Map(),
    updateResult: (value: unknown) => {
      meta.result = value
    },
    updateMeta: (patch: Record<string, unknown>) => {
      Object.assign(meta, patch)
    }
  } as unknown as NodeExecutionContext
  return humanTaskExecutor(ctx)
}
const early = {
  submissionId: 'early',
  expectedRevision: 1,
  value: { kind: 'text' as const, text: 'draft only' }
}

it('a prefilled result remains a draft until the assigned user submits after the first dispatch', async () => {
  const meta: Record<string, unknown> = { humanTaskPending: JSON.stringify(early) }
  expect((await execute(meta)).status).toBe('skipped')
  expect(meta.result).toBeNull()
  expect(meta.humanTaskPending).toBe('')
  expect(JSON.parse(String(meta.humanTaskDraft))).toEqual({ value: early.value })
  const instance = JSON.parse(String(meta.humanTask))
  expect(instance).toMatchObject({
    status: 'pending',
    scope: 't',
    binding: {
      runId: 'r',
      taskId: 't',
      waitRevision: instance.revision,
      inputPlanHash: await humanTaskInputBindingHash({
        runId: 'r',
        taskId: 't',
        targetNodeId: 'human',
        inputs: []
      })
    }
  })
  expect((await execute(meta)).status).toBe('skipped')
  const admitted = admitHumanTaskSubmission(
    { ...shapeOf(), meta },
    {
      ...early,
      submissionId: 'seen',
      binding: instance.binding,
      expectedRevision: instance.revision
    }
  )
  expect(admitted.ok).toBe(true)
  if (!admitted.ok) throw new Error('admission')
  meta.humanTaskPending = JSON.stringify(admitted.pending)
  expect((await execute(meta)).status).toBe('done')
  expect(JSON.parse(String(meta.result))).toEqual(early.value)
  expect(meta.humanTaskDraft).toBe('')
})

it('a standalone invocation cannot consume a controlled decision', async () => {
  const meta: Record<string, unknown> = {
    ...shapeOf().meta,
    humanTaskPending: JSON.stringify(proposal)
  }
  expect((await execute(meta, null)).status).toBe('failed')
  expect(meta.humanTaskPending).toBe(JSON.stringify(proposal))
  expect(meta.result).toBeUndefined()
})

it.each([
  { parentCoordinatorTaskId: 'r2' },
  { taskId: 't2' },
  { effectiveInputPlanHash: 'sha256:' + 'b'.repeat(64) }
])(
  'changing the controlling run, task or input plan opens a fresh wait instead of consuming stale data: %o',
  async (delta) => {
    const meta: Record<string, unknown> = {
      ...shapeOf().meta,
      humanTaskPending: JSON.stringify(proposal)
    }
    const cmd = { ...controlledCommand, effectiveInputPlanHash: binding.inputPlanHash, ...delta }
    expect((await execute(meta, cmd)).status).toBe('skipped')
    expect(JSON.parse(String(meta.humanTask))).toMatchObject({
      status: 'pending',
      revision: 5,
      binding: {
        runId: cmd.parentCoordinatorTaskId,
        taskId: cmd.taskId,
        inputPlanHash: cmd.effectiveInputPlanHash,
        waitRevision: 5
      }
    })
    expect(meta.humanTaskPending).toBe('')
    expect(meta.result).toBeNull()
    expect(meta.humanTaskDraft).toBeFalsy()
  }
)

it('refuses an unbound pending payload during a bound wait and does not report success', async () => {
  const meta: Record<string, unknown> = {
    ...shapeOf().meta,
    humanTaskPending: JSON.stringify({ ...early, expectedRevision: 4 })
  }
  const status = await execute(meta, {
    ...controlledCommand,
    effectiveInputPlanHash: binding.inputPlanHash
  })
  expect(status.status).toBe('failed')
  expect(meta.result).toBeUndefined()
})

it('uses only admitted fields for a manifest and refuses to display an old run snapshot', () => {
  const manifest = prepareHumanTaskManifest(
    {
      nodeId: 'human',
      inputs: {
        selectors: [{ sourceStageKey: 'source', path: 'caption', required: true }],
        budgetBytes: 1024
      }
    },
    [
      {
        stageKey: 'source',
        nodeId: 'source',
        humanDecided: true,
        outputs: [{ kind: 'json', data: { caption: 'approved', secret: 'hidden' } }]
      }
    ]
  )!
  const injected: ContractInputMap = new Map([
    [
      'raw',
      [
        {
          type: 'text',
          value: { kind: 'text', text: 'hidden raw' },
          source: { nodeId: 'source', portId: 'out-text', runId: 'r' },
          createdAt: 1
        }
      ]
    ]
  ])
  const copy = humanTaskWaitView('human', binding, injected, manifest)
  const current = JSON.parse(shapeOf().meta.humanTask)
  expect(copy).not.toContain('hidden')
  expect(readHumanTaskView(copy, current)).toEqual([
    { title: 'source · caption', value: { kind: 'json', data: 'approved' } }
  ])
  for (const changed of [
    { status: 'completed' },
    { nodeId: 'other' },
    { revision: 5 },
    { binding: { ...binding, runId: 'past' } }
  ]) {
    expect(readHumanTaskView(copy, { ...current, ...changed })).toEqual([])
  }
})
it('uses the projected v2 input packets for the bound view and clears the view after completion', async () => {
  const meta: Record<string, unknown> = {}
  const ctx = {
    node: { id: 'human' },
    projectId: 'p',
    shape: { ...shapeOf(), meta },
    humanTaskScope: 't',
    humanTaskCommand: {
      ...controlledCommand,
      effectiveInputPlanHash: binding.inputPlanHash,
      inputs: [
        {
          targetPortId: 'in-text',
          assets: [{ sourceNodeId: 'copy', sourcePortId: 'out-text', assetId: 'a', versionId: 'v' }]
        }
      ]
    },
    inputs: new Map([
      [
        'in-text',
        [
          {
            type: 'text',
            value: { kind: 'text', text: 'just this selection' },
            source: {
              nodeId: 'copy',
              portId: 'out-text',
              runId: 'r',
              assetId: 'a',
              versionId: 'v'
            },
            createdAt: 1
          }
        ]
      ]
    ]),
    updateResult: () => {},
    updateMeta: (patch: Record<string, unknown>) => Object.assign(meta, patch)
  } as unknown as NodeExecutionContext
  expect((await humanTaskExecutor(ctx)).status).toBe('skipped')
  const current = JSON.parse(String(meta.humanTask))
  expect(readHumanTaskView(meta.humanTaskView, current)).toEqual([
    { title: 'copy · in-text', value: { kind: 'text', text: 'just this selection' } }
  ])
  meta.humanTaskPending = JSON.stringify({
    ...proposal,
    expectedRevision: current.revision,
    binding: current.binding
  })
  expect((await humanTaskExecutor(ctx)).status).toBe('done')
  expect(meta.humanTaskView).toBe('')
})

it('reports only an intact, bound empty human package as genuinely empty', () => {
  const current = JSON.parse(shapeOf().meta.humanTask)
  const valid = humanTaskWaitView('human', binding, new Map())
  expect(readHumanTaskViewState(valid, current)).toEqual({ status: 'ready', entries: [] })
  for (const unassigned of [
    null,
    { ...current, binding: undefined },
    { ...current, status: 'completed' }
  ])
    expect(readHumanTaskViewState(valid, unassigned)).toEqual({ status: 'unassigned', entries: [] })
  for (const raw of [
    undefined,
    '',
    'corrupt private text',
    '{}',
    JSON.stringify({ ...JSON.parse(valid), nodeId: 'other' }),
    JSON.stringify({
      ...JSON.parse(valid),
      binding: { ...binding, inputPlanHash: 'sha256:' + 'b'.repeat(64) }
    }),
    JSON.stringify({
      ...JSON.parse(valid),
      entries: [
        { title: 'partial', value: { kind: 'text', text: 'never leak part of a bad package' } },
        { title: 'corrupted', value: { kind: 'text' } }
      ]
    })
  ])
    expect(readHumanTaskViewState(raw, current)).toEqual({ status: 'unavailable', entries: [] })
  expect(readHumanTaskViewState(valid, { ...current, scope: 'older' })).toEqual({
    status: 'unavailable',
    entries: []
  })
})

it('rechecks the frozen display against actual granted packets immediately before C4 applies a submission', async () => {
  const meta: Record<string, unknown> = {}
  expect((await execute(meta)).status).toBe('skipped')
  const instance = JSON.parse(String(meta.humanTask))
  const original = meta.humanTaskView
  meta.humanTaskPending = JSON.stringify({
    ...proposal,
    binding: instance.binding,
    expectedRevision: instance.revision
  })
  meta.humanTaskView = humanTaskWaitView(
    'human',
    instance.binding,
    new Map([
      [
        'in-text',
        [
          {
            type: 'text',
            value: { kind: 'text', text: 'a new display' },
            source: { nodeId: 'other', portId: 'out-text', runId: 'earlier' },
            createdAt: 1
          }
        ]
      ]
    ])
  )
  expect((await execute(meta)).status).toBe('failed')
  expect(meta.result).toBeNull()
  meta.humanTaskView = original
  expect((await execute(meta)).status).toBe('done')
})
