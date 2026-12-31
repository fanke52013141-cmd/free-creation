// @vitest-environment jsdom
// The scheduling, execution and SQLite ledgers are real. Only model/media providers
// and the Electron transport of those APIs are replaced. No network or user data.
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { createShapeId, createTLStore, defaultBindingUtils, defaultTools, Editor } from 'tldraw'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { getCompositeVersion, publishCompositeVersion } from '../src/main/store/composite.repo'
import {
  createCompositeRun,
  claimCompositeResume,
  waitCompositeRun,
  getCompositeStepOutputs,
  finishCompositeRun,
  getCompositeRun,
  listCompositeRuns,
  recordCompositeRunStep,
  recordCompositeStepOutput,
  readCompositeReceipt
} from '../src/main/store/composite-run.repo'
import { waitCompositeHeadlessOp, executeCompositeRunResumeOp } from '../src/main/agent-access/composite-run-ops'
import type { CompositeManifest } from '@shared/composite/manifest'
import { projectCompositeOutputs } from '@shared/composite/outputs'
import { PARTIAL_BRANCH_FAILURE } from '@shared/engine/composite-run-contract'
import { COMPOSITE_OUTPUTS } from '@shared/agent-access/ops/composite'
import { handleHeadlessCompositeExecute } from '@renderer/composite/headless-execute'
import { setResourceLimit, useResourceQueue } from '@renderer/engine/resource-queue'
import { runNodeManually } from '@renderer/engine/executor'
import { getNodeType } from '@renderer/nodes/registry'
import { NodeCardUtil, type NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { FlowAgentDesktopHost } from '../src/main/agent-flow/desktop-host'
import { FlowCoordinatorHost } from '../src/main/agent-flow/coordinator-host'
import { FlowGraphSchema } from '@shared/agent-flow/flow-graph'
import { deriveFlowPhaseStateMachine } from '@shared/agent-flow/flow-graph-compiler'
import { getOpenCompositeRunWait, openCompositeRunWait, satisfyCompositeRunWait } from '../src/main/store/composite-run-wait.repo'
import type { ProjectFile } from '@shared/types'
import { createEdge, deriveGraph } from '@renderer/canvas/graph'
import { registerAllNodeTypes } from './helpers/registerNodes'
import {
  approveAllConfirms,
  bindSaveCoordinator,
  buildFlowEditor,
  fullModelCatalogApi,
  installWindowApi,
  resetEnginePhase,
  stubProviders
} from './helpers/flowHarness'

const fx = vi.hoisted(() => ({ db: null as unknown as Database.Database }))
vi.mock('../src/main/store/db', () => ({
  getDb: () => fx.db,
  getSetting: () => null,
  setSetting: () => {}
}))
const envelope = <T>(data: T) => ({ ok: true as const, data })
const sleep = (ms = 2) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const queue = () => useResourceQueue.getState().tasks
const cleanup: Array<() => void> = []
const defer = () => {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
async function until(ready: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (ready()) return
    await sleep(5)
  }
  throw Error('Fixture did not reach expected stage')
}

beforeAll(() => {
  registerAllNodeTypes()
  bindSaveCoordinator()
})
beforeEach(() => {
  fx.db = new Database(':memory:')
  migrateDatabase(fx.db)
  resetEnginePhase()
  cleanup.push(approveAllConfirms())
})
afterEach(() => {
  const residual = queue()
  while (cleanup.length) cleanup.pop()!()
  setResourceLimit('provider', 2)
  setResourceLimit('local', 4)
  setResourceLimit('media', 2)
  fx.db.close()
  expect(residual).toHaveLength(0)
})

const loc = (nodeId: string, portId: string) => ({ nodeId, portId })
const meta = (id: string) => ({ id, title: id, dx: 0, dy: 0, w: 340, h: 260 })
const simplePort = (id: string, dir: 'in' | 'out', kind = 'text' as const) => ({
  id,
  name: id,
  dir,
  type: kind,
  required: false,
  cardinality: 'one' as const
})
const exposed = (id: string, nodeId = id, portId = 'out-text', required = true) => ({
  id,
  label: id,
  type: 'text' as const,
  required,
  cardinality: 'one' as const,
  source: loc(nodeId, portId)
})
function branchFlow(
  id: string,
  ids: readonly string[],
  policy: 'continue' | 'fail-fast' = 'fail-fast'
): CompositeManifest {
  return {
    schemaVersion: 1,
    runtimeVersion: 2,
    capabilityId: id,
    version: '1.0',
    name: id,
    executionPolicy: { maxConcurrency: 4, onBranchFailure: policy },
    inputs: [
      {
        id: 'msg',
        label: '输入',
        type: 'text',
        required: true,
        cardinality: 'one',
        targets: ids.map((s) => loc(s, 'in-text'))
      }
    ],
    outputs: ids.map((s) => exposed(s)),
    graph: {
      nodes: ids.map((s) => ({
        ...meta(s),
        nodeType: 'ai-process',
        contractVersion: 1,
        config: JSON.stringify({ mode: 'text', system: s, retry: { maxRetries: 0 } }),
        ports: [
          { ...simplePort('in-text', 'in'), cardinality: 'many' },
          simplePort('out-text', 'out')
        ]
      })),
      edges: []
    },
    dependencies: [{ kind: 'node', id: 'ai-process', contractVersion: 1 }]
  }
}
const publish = async (flow: CompositeManifest) => (await publishCompositeVersion(flow)).record
type Version = Awaited<ReturnType<typeof publish>>
const ref = (version: Version) => ({
  capabilityId: version.capabilityId,
  version: version.version,
  contentHash: version.contentHash
})
function nested(child: Version): CompositeManifest {
  const ids = ['first', 'second']
  return {
    ...branchFlow('outer', ids),
    inputs: [
      {
        id: 'msg',
        label: '输入',
        type: 'text',
        required: true,
        cardinality: 'one',
        targets: ids.map((s) => loc(s, 'in-msg'))
      }
    ],
    outputs: ids.map((id) => exposed(id, id, 'out-answer')),
    graph: {
      nodes: ids.map((id) => ({
        ...meta(id),
        nodeType: 'composite',
        contractVersion: 1,
        config: JSON.stringify({ ref: ref(child) }),
        ports: [
          { ...simplePort('in-msg', 'in'), required: true },
          { ...simplePort('out-answer', 'out'), required: true }
        ]
      })),
      edges: []
    },
    dependencies: [
      { kind: 'node', id: 'composite', contractVersion: 1 },
      { kind: 'capability', id: child.capabilityId, version: child.version }
    ]
  }
}
function fixture(
  options: {
    beforeModelResolve?: () => Promise<void>
    onChat?: (request: {
      taskId: string
      tag: string
      input: string
      index: number
      end: (error?: boolean) => void
    }) => void | Promise<void>
  } = {}
) {
  const started: Array<{ taskId: string; tag: string; input: string }> = []
  const cancelled: string[] = []
  const listeners = new Set<(event: any) => void>()
  let inFlight = 0
  let peak = 0
  const pending = new Set<string>()
  const catalog = fullModelCatalogApi() as {
    models: { resolveBinding: (input: unknown) => Promise<unknown> }
  }
  const settle = (taskId: string) => {
    if (pending.delete(taskId)) inFlight--
  }
  cleanup.push(
    installWindowApi({
      gateway: {
        listProviders: async () => envelope(stubProviders()),
        onEvent: (cb: (event: any) => void) => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        chatStart: async (request: { messages: Array<{ content: string }>; system: string }) => {
          const { system: tag } = request
          const input = request.messages[0].content
          const index = started.length
          const taskId = 'mock-' + index
          const end = (error = false) => {
            settle(taskId)
            for (const cb of listeners) {
              if (error)
                cb({ type: 'gateway', kind: 'chat-error', taskId, error: 'mock rejection' })
              else {
                cb({ kind: 'chat-delta', taskId, text: tag === 'answer' ? input : tag })
                cb({ kind: 'chat-done', taskId })
              }
            }
          }
          started.push({ taskId, tag, input })
          pending.add(taskId)
          peak = Math.max(peak, ++inFlight)
          if (options.onChat) await options.onChat({ index, taskId, tag, input, end })
          else setTimeout(end, 2)
          return envelope({ taskId })
        },
        chatCancel: async (id: string) => {
          settle(id)
          cancelled.push(id)
          return envelope(true)
        }
      },
      composite: {
        versionGet: async ({ capabilityId, version }: { capabilityId: string; version: string }) =>
          envelope(getCompositeVersion(capabilityId, version)),
        runStart: async (value: Parameters<typeof createCompositeRun>[0]) =>
          envelope(createCompositeRun(value)),
        runStep: async (value: Parameters<typeof recordCompositeRunStep>[0]) =>
          envelope(recordCompositeRunStep(value)),
        runStepOutput: async (value: Parameters<typeof recordCompositeStepOutput>[0]) =>
          envelope(recordCompositeStepOutput(value)),
        runFinish: async (value: Parameters<typeof finishCompositeRun>[0]) =>
          envelope(finishCompositeRun(value)),
        runGet: async (id: string) => envelope(getCompositeRun(id))
      },
      replyLocalAgentDesktop: () => {},
      models: {
        resolveBinding: async (input: unknown) => {
          await options.beforeModelResolve?.()
          return catalog.models.resolveBinding(input)
        }
      }
    })
  )
  return { started, cancelled, listeners, peak: () => peak }
}
const publicValue = (text: string) => ({ kind: 'text', text })
const headless = (version: Version, ownRunId = 'job', text = 'seed') =>
  handleHeadlessCompositeExecute({
    requestId: ownRunId,
    projectId: 'work',
    ownRunId,
    expiresAt: Date.now() + 10_000,
    compositeManifest: version.manifest,
    compositeInputs: [{ portId: 'in-msg', value: publicValue(text) }]
  } as never)
const canvas = (version: Version, text: string, id = 'root') => {
  const graph = buildFlowEditor(
    [
      { id: 'input', nodeType: 'text', text },
      {
        id,
        nodeType: 'composite',
        title: id,
        config: { ref: ref(version) },
        meta: { compositeManifest: version.manifest }
      }
    ],
    [{ from: 'input', to: id, fromPort: 'out-text', toPort: 'in-msg' }]
  )
  return {
    run: (projectId = 'work') =>
      runNodeManually(graph.editor, projectId, stubProviders(), id as never),
    node: () => graph.node(id)
  }
}

it.each([1, 4])(
  'fail-fast leaves submitted siblings alone but withdraws unsent siblings (provider=%i)',
  async (limit) => {
    setResourceLimit('provider', limit)
    const f = fixture({
      onChat: ({ tag, end }) => {
        setTimeout(() => end(tag === 'bad'), tag === 'bad' ? 5 : 20)
      }
    })
    const manifest = branchFlow('stop', ['bad', 'good', 'further', 'last'])
    const version = await publish(manifest)
    const result = await headless(version)
    expect(result).toMatchObject({ status: 'failed', failure: { nodeId: 'bad' } })
    expect(f.started).toHaveLength(limit)
    expect(f.cancelled).toEqual([])
    expect(f.listeners.size).toBe(0)
    expect(
      getCompositeRun('job')?.steps.filter((step) => step.status === 'completed')
    ).toHaveLength(limit - 1)
  }
)

it('a definite failure in a nested fail-fast flow prevents siblings acquiring a paid slot', async () => {
  setResourceLimit('provider', 1)
  const f = fixture({
    onChat: ({ index, end }) => {
      setTimeout(() => end(index === 0), 5)
    }
  })
  const inner = branchFlow('inner', ['answer', 'also'])
  const outer = await publish(nested(await publish(inner)))
  expect(await headless(outer)).toMatchObject({ status: 'failed', failure: { nodeId: 'first' } })
  expect(f.started).toHaveLength(1)
  expect(f.cancelled).toEqual([])
  expect(listCompositeRuns('work').every((run) => run.status !== 'running')).toBe(true)
})

it('a model node holding a slot but still preparing is not dispatched after fail-fast', async () => {
  setResourceLimit('provider', 4)
  const hold = defer()
  let prepCount = 0
  const f = fixture({
    beforeModelResolve: async () => {
      if (++prepCount > 1) await hold.promise
    },
    onChat: ({ tag, end }) => {
      setTimeout(() => end(tag === 'bad'), 3)
    }
  })
  const version = await publish(branchFlow('prepare', ['bad', 'good', 'other']))
  const result = headless(version)
  try {
    await until(
      () =>
        prepCount === 3 &&
        listCompositeRuns('work').some((run) =>
          getCompositeRun(run.id)?.steps.some(
            (step) => step.stepKey === 'bad' && step.status === 'failed'
          )
        )
    )
  } finally {
    hold.resolve()
  }
  expect(await result).toMatchObject({ status: 'failed' })
  expect(f.started.map((request) => request.tag)).toEqual(['bad'])
})

it.each([false, true])(
  'continue keeps valid values and distinguishes required loss (%s)',
  async (required) => {
    const f = fixture({
      onChat: ({ tag, end }) => {
        setTimeout(() => end(tag === 'bad'), 3)
      }
    })
    const flow = branchFlow('continue', ['bad', 'good'], 'continue')
    flow.graph.nodes.push({
      ...meta('blocked'),
      nodeType: 'text',
      contractVersion: 3,
      text: 'unrun text',
      ports: [
        { ...simplePort('in-text', 'in'), cardinality: 'many' },
        simplePort('out-text', 'out')
      ]
    })
    flow.graph.edges.push({ from: loc('bad', 'out-text'), to: loc('blocked', 'in-text') })
    flow.dependencies?.push({ kind: 'node', id: 'text', contractVersion: 3 })
    flow.outputs = [exposed('broken', 'blocked', 'out-text', required), exposed('good')]
    const version = await publish(flow)
    expect((await headless(version))?.status).toBe(required ? 'failed' : 'done')
    const result = COMPOSITE_OUTPUTS['composite.execute.wait'].parse(
      await waitCompositeHeadlessOp({ runId: 'job' })
    )
    if (required) {
      expect(result).toMatchObject({
        status: 'failed',
        partialOutputs: { 'out-good': publicValue('good') }
      })
      expect(result).not.toHaveProperty('outputs')
    } else {
      expect(result).toMatchObject({
        status: 'completed',
        partial: true,
        outputs: { 'out-good': publicValue('good') },
        failure: { code: PARTIAL_BRANCH_FAILURE, nodeId: 'bad' }
      })
      expect(result).not.toHaveProperty('partialOutputs')
    }
    expect(JSON.stringify(result)).not.toContain('unrun text')
    expect(f.started).toHaveLength(2)
  }
)

it('canvas hands off only valid values on partial completion and clears stale ports on failed rerun', async () => {
  let fail = 'bad'
  fixture({
    onChat: ({ tag, end }) => {
      setTimeout(() => end(tag === fail), 3)
    }
  })
  const flow = branchFlow('canvas-partial', ['bad', 'good'], 'continue')
  flow.outputs[0].required = false
  const instance = canvas(await publish(flow), 'seed')
  expect(await instance.run()).toMatchObject({ status: 'done' })
  const shape = instance.node()!
  expect(JSON.parse(String(shape.meta.compositePartial))).toMatchObject({
    code: PARTIAL_BRANCH_FAILURE,
    nodeId: 'bad'
  })
  expect(projectCompositeOutputs(shape)).toEqual({ 'out-good': publicValue('good') })
  fail = 'good'
  expect(await instance.run()).toMatchObject({ status: 'failed' })
  expect(instance.node()?.meta.compositePartial).toBe('')
  expect(projectCompositeOutputs(instance.node()!)).toEqual({})
})

it('真实 tldraw：成功但无输出的重跑覆盖旧值，下游不能读取上一轮端口', async () => {
  const calls = fixture()
  const flow = branchFlow('canvas-empty', ['answer'])
  flow.inputs[0].required = false
  flow.outputs[0].required = false
  const version = await publish(flow)
  const shapeUtils = [NodeCardUtil, CarrierArrowUtil]
  const editor = new Editor({
    store: createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils }),
    shapeUtils,
    bindingUtils: defaultBindingUtils,
    tools: defaultTools,
    getContainer: () => document.createElement('div')
  })
  cleanup.push(() => editor.dispose())
  const source = createShapeId()
  const id = createShapeId()
  editor.createShape({
    id: source, type: 'node-card', x: 0, y: 0,
    props: { nodeType: 'text', title: '输入', text: 'first run only' }
  })
  editor.createShape({
    id, type: 'node-card', x: 400, y: 0,
    props: { nodeType: 'composite', title: '节点流', config: JSON.stringify({ ref: ref(version) }) },
    meta: { compositeManifest: version.manifest }
  })
  expect(createEdge(editor, { shapeId: source, portId: 'out-text' }, { shapeId: id, portId: 'in-msg' }, false))
    .toBe(true)
  const run = () => runNodeManually(editor, 'work', stubProviders(), id)
  expect(await run()).toMatchObject({ status: 'done' })
  const first = editor.getShape<NodeCardShape>(id)!
  expect(projectCompositeOutputs(first)).toEqual({ 'out-answer': publicValue('first run only') })
  expect(calls.started).toHaveLength(1)

  editor.deleteShapes(editor.getCurrentPageShapes().filter((shape) => shape.type === 'arrow').map((shape) => shape.id))
  expect(await run()).toMatchObject({ status: 'done' })
  const second = editor.getShape<NodeCardShape>(id)!
  expect(second.meta.compositeRunId).not.toEqual(first.meta.compositeRunId)
  expect(second.meta.nodeExtra).toBe('')
  expect(projectCompositeOutputs(second)).toEqual({})
  expect(calls.started).toHaveLength(1)
})

it.each([true, false])('lost finish reply reads the same SQLite attempt, persists=%s', async (persisted) => {
  const f = fixture()
  const version = await publish(branchFlow('lost-receipt', ['answer']))
  const runFinish = vi.fn(async (input: Parameters<typeof finishCompositeRun>[0]) => {
    if (persisted) expect(finishCompositeRun(input)).toBe(true)
    throw new Error('lost reply')
  })
  const runGet = vi.fn(async (input: Parameters<typeof readCompositeReceipt>[0]) =>
    envelope(readCompositeReceipt(input))
  )
  cleanup.push(installWindowApi({
    ...window.api,
    composite: { ...window.api.composite, runFinish, runGet }
  }))
  const result = await headless(version)
  expect(result?.status).toBe(persisted ? 'done' : 'failed')
  expect(getCompositeRun('job')?.run.status).toBe(persisted ? 'completed' : 'running')
  expect(runFinish).toHaveBeenCalledOnce()
  expect(runGet).toHaveBeenCalledOnce()
  expect(runGet).toHaveBeenCalledWith({
    runId: 'job',
    attemptId: runFinish.mock.calls[0][0].attemptId
  })
  expect(f.started).toHaveLength(1)
  if (persisted) {
    expect(result?.outputs).toEqual({ answer: publicValue('seed') })
  } else {
    expect(result?.outputs).toBeUndefined()
  }
})

it('partial completion cannot bypass required output validation at the ledger', async () => {
  const version = await publish(branchFlow('strict-ledger', ['bad', 'good'], 'continue'))
  createCompositeRun({
    id: 'job',
    projectId: 'work',
    capabilityId: version.capabilityId,
    capabilityVersion: version.version,
    contentHash: version.contentHash,
    attemptId: 'owner'
  })
  for (const stepKey of ['bad', 'good']) {
    const step = { runId: 'job', attemptId: 'owner', stepKey, nodeType: 'ai-process' }
    expect(recordCompositeRunStep({ ...step, status: 'running' })).toBe(true)
    if (stepKey === 'good') {
      expect(
        recordCompositeStepOutput({ ...step, nodeId: stepKey, nodeResult: null, nodeRun: null })
      ).toBe(true)
    }
    expect(
      recordCompositeRunStep({ ...step, status: stepKey === 'bad' ? 'failed' : 'completed' })
    ).toBe(true)
  }
  const finish = {
    runId: 'job',
    attemptId: 'owner',
    status: 'completed' as const,
    errorCode: PARTIAL_BRANCH_FAILURE,
    failureNodeId: 'bad'
  }
  expect(finishCompositeRun({ ...finish, outputValues: { good: publicValue('valid') } })).toBe(
    false
  )
  expect(
    finishCompositeRun({
      ...finish,
      outputValues: { bad: publicValue('fake'), good: publicValue('valid') }
    })
  ).toBe(false)
  expect(getCompositeRun('job')?.run.status).toBe('running')
  expect(finishCompositeRun({ ...finish, status: 'failed' })).toBe(true)
})

it('only true composite parent IDs link to the run ledger, not ordinary execution IDs', async () => {
  fixture()
  const leaf = await publish(branchFlow('leaf', ['answer']))
  const root = await publish(nested(leaf))
  expect(await canvas(root, 'branch input').run()).toMatchObject({ status: 'done' })
  const records = listCompositeRuns('work')
  const parent = records.find((record) => record.capabilityId === root.capabilityId)
  const children = records.filter((record) => record.capabilityId === leaf.capabilityId)
  expect(parent?.parentRunId).toBeNull()
  expect(children).toHaveLength(2)
  for (const child of children) {
    expect(child.parentRunId).toBe(parent?.id)
    expect(getCompositeRun(child.parentRunId!)?.run.id).toBe(parent?.id)
  }
})

it('an admitted Agent command owns the composite ledger row, not its coordinator task ID', async () => {
  fixture()
  const manifest: CompositeManifest = {
    ...branchFlow('agent-command', ['answer']),
    inputs: [],
    graph: {
      nodes: [{
        ...meta('answer'), nodeType: 'text', contractVersion: 3,
        text: 'authorized command output', ports: [simplePort('out-text', 'out')]
      }],
      edges: []
    },
    dependencies: [{ kind: 'node', id: 'text', contractVersion: 3 }]
  }
  const version = await publish(manifest)
  const runId = 'admitted-command-run'
  const graph = buildFlowEditor([{
    id: 'controlled', nodeType: 'composite', title: 'controlled',
    config: { ref: ref(version) }, meta: { compositeManifest: manifest }
  }], [])
  const beforeExecutor = vi.fn(async () => {})
  const result = await runNodeManually(graph.editor, 'work', stubProviders(), 'controlled' as never, {
    beforeExecutor,
    grant: {
      runId, leaseId: 'fixture-lease', inputs: [],
      command: {
        schemaVersion: 1, kind: 'node.execute', projectId: 'work', commandId: 'fixture-command',
        taskId: 'stage-task', parentCoordinatorTaskId: 'coordinator-task',
        agentNodeId: 'controller', targetNodeId: 'controlled', contractVersion: 1,
        inputs: [], expectedSemanticRevision: 'sha256:' + 'a'.repeat(64),
        traceId: 'fixture-trace', spanId: 'fixture-span'
      }
    }
  })
  expect(result.status).toBe('done')
  expect(beforeExecutor).toHaveBeenCalledOnce()
  expect(listCompositeRuns('work')).toEqual([
    expect.objectContaining({ instanceNodeId: 'controlled', parentRunId: runId, status: 'completed' })
  ])
})

// F15: a real coordinator owns a real child composite runner. Only the isolated
// Electron transport, workspace editor fixture and text gateway are substituted.
it('F15 parent Agent Flow resumes its waiting composite once, denies standalone and stale revisions, and never reruns completed work', async () => {
  const f = fixture()
  const manifest: CompositeManifest = {
    ...branchFlow('f15-child', ['answer']),
    inputs: [],
    outputs: [exposed('answer'), exposed('human')],
    graph: {
      nodes: [
        { ...meta('seed'), nodeType: 'text', contractVersion: 3, text: 'f15-seed',
          ports: [simplePort('out-text', 'out')] },
        { ...branchFlow('f15-child', ['answer']).graph.nodes[0] },
        { ...meta('human'), nodeType: 'human-task', contractVersion: 1,
          config: JSON.stringify({ schemaVersion: 1, outputType: 'text' }),
          ports: [{ ...simplePort('in-text', 'in'), cardinality: 'many' }, simplePort('out-text', 'out')] }
      ],
      edges: [{ from: loc('seed', 'out-text'), to: loc('answer', 'in-text') },
        { from: loc('answer', 'out-text'), to: loc('human', 'in-text') }]
    },
    dependencies: [
      { kind: 'node', id: 'text', contractVersion: 3 },
      { kind: 'node', id: 'ai-process', contractVersion: 1 },
      { kind: 'node', id: 'human-task', contractVersion: 1 }
    ],
    executionPolicy: { requiresManualGate: true, waitForInput: true, maxConcurrency: 1 }
  }
  const version = await publish(manifest)
  const graph = FlowGraphSchema.parse({
    schemaVersion: 1, graphId: 'f15-root', name: 'parent wait', goal: 'use fixed child',
    nodes: [{
      nodeId: 'controlled', title: 'child', kind: 'capability',
      capabilityRef: { kind: 'composite', id: version.capabilityId, version: version.version },
      participation: 'collaborative', goal: 'process once then wait', completion: 'both outputs'
    }],
    edges: [], entry: 'controlled', exits: ['controlled']
  })
  const editor = buildFlowEditor([
    { id: 'controlled', nodeType: 'composite', title: 'controlled',
      config: { ref: ref(version) }, meta: { compositeManifest: manifest } },
    { id: 'controller', nodeType: 'agent', text: 'run child', config: {
      schemaVersion: 1, role: 'coordinator', interactionMode: 'autonomous',
      modelDefinitionId: 'fixture', skills: [], tools: [{ id: 'agent.dispatch', version: '1' }],
      allowedNodeIds: ['controlled'], maxSteps: 12, executionMode: 'graph', graph,
      relations: [{ relationId: 'state', kind: 'observes', sourceNodeId: 'controller', targetNodeId: 'state' }]
    } },
    { id: 'state', nodeType: 'state-machine', config: {
      schemaVersion: 1, initialState: 'idle', ...deriveFlowPhaseStateMachine(), relations: []
    } }
  ], [])
  const projectId = 'work'
  fx.db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run(projectId,'f15')
  let saveVersion = 0
  const open = (id: string): ProjectFile | null => id !== projectId ? null : ({
    version: 1, meta: { id: projectId, name: 'f15', createdAt: 0, updatedAt: 0, graphVersion: saveVersion },
    ...deriveGraph(editor.editor),
    tldrawSnapshot: { store: Object.fromEntries(editor.shapes) }
  })
  // The actual wait/claim/settlement repositories, with the same IPC envelope.
  cleanup.push(installWindowApi({
    ...window.api,
    composite: {
      ...window.api.composite,
      runStart: async (p: Parameters<typeof createCompositeRun>[0] & { resume?: boolean }) =>
        envelope(p.resume ? claimCompositeResume(p) : createCompositeRun(p)),
      runGet: async (p: Parameters<typeof readCompositeReceipt>[0]) => envelope(readCompositeReceipt(p)),
      runWait: async (p: Parameters<typeof waitCompositeRun>[0] & { nodeType: string }) =>
        envelope(fx.db.transaction(() => {
          if (p.nodeType !== 'human-task' || !waitCompositeRun(p)) return false
          openCompositeRunWait({ requestId: p.runId + ':' + p.stepKey, runId: p.runId,
            stepKey: p.stepKey, kind: 'human', fields: [{ fieldId: 'result', label: 'result',
              type: 'text', required: true, cardinality: 'one', target: loc(p.stepKey, 'out-text') }] })
          return true
        }).immediate())
    }
  }))
  const ledger = new FlowCommandLedger(fx.db, open)
  const deliveries: Array<{ commandId: string; taskId: string; runId: string }> = []
  const noModel = async () => { throw new Error('declarative coordinator must not call a model') }
  const host = new FlowAgentDesktopHost(fx.db, open, {
    ledger, isActive: () => true,
    deliver: async (grant) => {
      deliveries.push({ commandId: grant.command.commandId, taskId: grant.command.taskId, runId: grant.runId })
      const outcome = await runNodeManually(editor.editor, projectId, stubProviders(), 'controlled' as never, {
        grant, beforeExecutor: async () => ledger.check({
          projectId, commandId: grant.command.commandId, leaseId: grant.leaseId
        })
      })
      saveVersion++
      expect(['done','skipped']).toContain(outcome.status)
      ledger.commit({ projectId, commandId: grant.command.commandId })
    }
  }, noModel)
  const coordinator = new FlowCoordinatorHost(fx.db, open, () => true, host, noModel, async () => {
    throw new Error('no specialist publication expected')
  })
  host.setCoordinator(coordinator)
  const request = { projectId, nodeId: 'controller', requestId: 'f15-root-task',
    traceId: 'f15-trace', spanId: 'f15-span', action: 'start' as const }
  const started = await host.run(request)
  expect(started.task.state).toBe('waiting')
  expect(deliveries).toHaveLength(1)
  const [child] = listCompositeRuns(projectId)
  expect(f.started).toHaveLength(1)
  expect(child).toMatchObject({ parentRunId: deliveries[0].runId, capabilityId: version.capabilityId,
    capabilityVersion: version.version, contentHash: version.contentHash, status: 'waiting-input' })
  const wait = getOpenCompositeRunWait(child.id)!
  expect(wait).toMatchObject({ stepKey: 'human', state: 'open' })
  const parentWaiting = coordinator.store.byTask(projectId, started.task.taskId)!
  expect(parentWaiting.children).toEqual([expect.objectContaining({
    state: 'waiting', taskId: deliveries[0].taskId, nodeId: 'controlled',
    compositeWait: { runId: child.id, stepKey: wait.stepKey }
  })])
  const before = getCompositeRun(child.id)!
  const outputs = getCompositeStepOutputs(child.id)
  expect(outputs.answer).toBeDefined()
  expect(outputs.human).toBeUndefined()
  const standalone = { activeProjectId: () => projectId, desktop: { probeWorkbench: async () => true,
    run: vi.fn(async () => ({ graphVersion: 1 })), ask: vi.fn() } }
  await expect(executeCompositeRunResumeOp(standalone, { runId: child.id }))
    .rejects.toMatchObject({ code: 'PARENT_RESUME_REQUIRED' })
  expect(standalone.desktop.run).not.toHaveBeenCalled()
  const submitted = { requestId: wait.requestId, revision: wait.revision,
    value: publicValue('synthetic-human-fixture'), submittedBy: 'gui' as const }
  expect(satisfyCompositeRunWait({ ...submitted, revision: wait.revision + 1 }))
    .toMatchObject({ ok: false, reason: 'WAIT_REVISION_CONFLICT' })
  expect(getCompositeRun(child.id)).toEqual(before)
  const resume = { ...request, action: 'continue' as const, requestId: 'f15-resume',
    eventId: 'f15-resume', expectedTaskId: started.task.taskId,
    expectedWaitRevision: started.task.waitRevision, humanConfirmed: 'gui' as const }
  await expect(host.run({ ...resume, expectedWaitRevision: resume.expectedWaitRevision + 1 }))
    .rejects.toMatchObject({ code: 'RESUME_CONFLICT' })
  expect(coordinator.store.byTask(projectId, started.task.taskId)).toEqual(parentWaiting)
  expect(deliveries).toHaveLength(1)
  expect(f.started).toHaveLength(1)
  expect(satisfyCompositeRunWait(submitted)).toMatchObject({ ok: true })
  await expect(executeCompositeRunResumeOp(standalone, { runId: child.id }))
    .rejects.toMatchObject({ code: 'PARENT_RESUME_REQUIRED' })
  expect(standalone.desktop.run).not.toHaveBeenCalled()
  // A deterministic human submission in a temporary QA database, not a real approval.
  const done = await host.run(resume)
  expect(done.task.state).toBe('completed')
  expect(done.task.taskId).toBe(started.task.taskId)
  expect(deliveries).toHaveLength(2)
  expect(deliveries[1].taskId).toBe(deliveries[0].taskId)
  expect(f.started).toHaveLength(1)
  expect(listCompositeRuns(projectId)).toHaveLength(1)
  const settled = getCompositeRun(child.id)!
  expect(settled.run).toMatchObject({ status: 'completed', contentHash: version.contentHash })
  expect(settled.steps).toEqual(expect.arrayContaining([
    expect.objectContaining({ stepKey: 'answer', status: 'completed' }),
    expect.objectContaining({ stepKey: 'human', status: 'completed' })
  ]))
  expect(getCompositeStepOutputs(child.id).answer).toEqual(outputs.answer)
  const receipt = ledger.lookup({ projectId, commandId: deliveries[1].commandId })
  expect(receipt.state).toBe('committed')
  expect(receipt.outputRefs).toHaveLength(2)
  const stored = new FlowAssetStore(fx.db, open).resolveInputs(projectId, receipt.outputRefs)
  expect(stored.map(({ value }) => value)).toEqual([publicValue('f15-seed'), submitted.value])
  expect(await host.run(resume)).toMatchObject({ ...done, historicalReplay: true })
  expect(deliveries).toHaveLength(2)
  expect(f.started).toHaveLength(1)
  expect(ledger.lookup({ projectId, commandId: deliveries[1].commandId })).toEqual(receipt)
})

it('same node ID belongs to its own project and cancellation only addresses that task', async () => {
  setResourceLimit('provider', 2)
  const hold = defer()
  const f = fixture({
    onChat: async ({ end }) => {
      await hold.promise
      setTimeout(end, 2)
    }
  })
  const version = await publish(branchFlow('same-id', ['answer']))
  const a = canvas(version, 'A', 'same-id')
  const b = canvas(version, 'B', 'same-id')
  const jobA = a.run('A')
  const jobB = b.run('B')
  try {
    await until(() => f.started.length === 2)
    expect((await a.run('A')).status).toBe('skipped')
    queue()
      .find((t) => t.key === 'B/same-id')
      ?.cancel()
  } finally {
    hold.resolve()
  }
  expect((await jobA).status).toBe('done')
  expect((await jobB).status).toBe('skipped')
  expect(f.cancelled).toEqual([f.started.find((request) => request.input === 'B')?.taskId])
  expect(JSON.parse(String(a.node()?.meta.nodeExtra))['out-answer']).toEqual(publicValue('A'))
})

it('cancel holds provider capacity until the original chat receipt is known', async () => {
  setResourceLimit('provider', 1)
  const ack = defer()
  const f = fixture({
    onChat: async ({ index, end }) => {
      if (index === 0) await ack.promise
      setTimeout(end, 3)
    }
  })
  const version = await publish(branchFlow('receipt', ['answer']))
  const first = canvas(version, 'old', 'a').run()
  let next: typeof first | undefined
  try {
    await until(() => f.started.length === 1)
    queue()
      .find((task) => task.key === 'work/a')
      ?.cancel()
    next = canvas(version, 'new', 'b').run()
    await until(() =>
      queue().some((task) => task.resource === 'provider' && task.status === 'queued')
    )
    expect(f.started).toHaveLength(1)
    expect(
      queue().filter((task) => task.resource === 'provider' && task.status === 'running')
    ).toHaveLength(1)
  } finally {
    ack.resolve()
  }
  expect(await first).toMatchObject({ status: 'skipped' })
  expect(await next).toMatchObject({ status: 'done' })
  expect(f.cancelled).toEqual([f.started[0].taskId])
  expect(f.peak()).toBe(1)
})

it('a queued task stopped individually is cancelled rather than blaming a downstream input', async () => {
  setResourceLimit('provider', 1)
  const hold = defer()
  const f = fixture({
    onChat: async ({ end }) => {
      await hold.promise
      setTimeout(end, 3)
    }
  })
  const flow = branchFlow('leaf-stop', ['first', 'second'])
  const result = canvas(await publish(flow), 'seed').run()
  try {
    await until(
      () =>
        f.started.length === 1 &&
        queue().some((task) => task.label === 'second' && task.status === 'queued')
    )
    queue()
      .find((task) => task.label === 'second')
      ?.cancel()
  } finally {
    hold.resolve()
  }
  expect(await result).toMatchObject({ status: 'failed', reason: expect.stringContaining('取消') })
  const record = listCompositeRuns('work')[0]
  expect(record).toMatchObject({ errorCode: 'COMPOSITE_STEP_CANCELLED', failureNodeId: 'second' })
  expect(getCompositeRun(record.id)?.steps.find((step) => step.stepKey === 'second')?.status).toBe(
    'cancelled'
  )
  expect(f.started).toHaveLength(1)
})

it.each([
  ['asr-subtitle', 'volc-flash', 'provider', 1],
  ['asr-subtitle', 'local', 'local', 4],
  ['silence-trim', undefined, 'media', 1]
] as const)(
  'quota classification %s/%s uses %s, peak %i',
  async (type, backend, resource, expectedPeak) => {
    fixture()
    setResourceLimit('provider', 1)
    setResourceLimit('media', 1)
    const ids = ['clip1', 'clip2', 'clip3', 'clip4']
    const asr = type === 'asr-subtitle'
    const spec = getNodeType(type)!
    const ports = (['in', 'out'] as const).flatMap((dir) =>
      spec.ports[dir].map((p) => ({
        id: p.id,
        dir,
        name: p.name || p.id,
        required: !!p.required,
        type: p.type,
        cardinality: p.cardinality ?? 'one',
        ...(p.schema ? { schemaRef: p.schema } : {})
      }))
    )
    const flow = branchFlow('quota', ids)
    flow.inputs = [
      {
        id: 'audio',
        label: '音频',
        required: true,
        type: 'audio',
        cardinality: 'one',
        targets: ids.map((id) => loc(id, 'in-audio'))
      }
    ]
    flow.outputs = ids.map((id) => ({
      ...exposed(id, id, asr ? 'out-text' : 'out-audio'),
      type: asr ? 'text' : 'audio'
    }))
    flow.graph.nodes = ids.map((id) => ({
      ...meta(id),
      nodeType: type,
      contractVersion: spec.contractVersion,
      ports,
      config: JSON.stringify({ backend, engine: 'silence' })
    }))
    flow.dependencies = [{ kind: 'node', id: type, contractVersion: spec.contractVersion }]
    const slots: string[] = []
    let active = 0
    let peak = 0
    const processMedia = async (input: { nodeId: string }) => {
      slots.push(queue().find((task) => task.ownerNodeId === input.nodeId)?.resource ?? 'unknown')
      peak = Math.max(peak, ++active)
      await sleep(12)
      active--
      return asr
        ? envelope({
            backend,
            text: 'fixture',
            subtitle: {
              text: 'fixture',
              sentences: [{ text: 'fixture', start_time: 10, end_time: 100 }]
            },
            chunkCount: 1,
            durationMs: 125
          })
        : envelope({
            kind: 'audio',
            id: 'fixture-wav',
            name: 'fixture',
            path: 'fixture.wav',
            mime: 'audio/wav'
          })
    }
    cleanup.push(
      installWindowApi({
        ...window.api,
        getLocalMediaCapabilities: async () =>
          envelope({ ffmpeg: { available: true }, ffprobe: { available: true } }),
        asrTranscribe: processMedia,
        silenceTrim: processMedia
      })
    )
    const version = await publish(flow)
    const result = await handleHeadlessCompositeExecute({
      requestId: 'media',
      ownRunId: 'media',
      expiresAt: Date.now() + 10_000,
      projectId: 'work',
      compositeManifest: version.manifest,
      compositeInputs: [
        {
          portId: 'in-audio',
          value: { kind: 'audio', mediaId: 'source', mediaPath: 'source.wav', mime: 'audio/wav' }
        }
      ]
    } as never)
    expect(result?.status).toBe('done')
    expect(slots).toEqual(Array(4).fill(resource))
    expect(peak).toBe(expectedPeak)
  }
)

it('GUI 可选输入：无缺口快速运行不弹窗，显式覆盖只影响本轮，连线不能被覆盖', async () => {
  const fxModel = fixture()
  const flow = branchFlow('one-time-override', ['answer'])
  flow.inputs[0].defaultValue = '固定值'
  const version = await publish(flow)
  const composite = {
    id: 'instance', nodeType: 'composite', title: '测试输入',
    config: { ref: ref(version) }, meta: { compositeManifest: version.manifest }
  }
  const solo = buildFlowEditor([composite], [])
  const requestInputs = vi.fn(async () => [{nodeId:'instance',portId:'in-msg',value:{kind:'text' as const,text:'仅本轮'}}])
  const run = (override: boolean) => runNodeManually(solo.editor, 'work', stubProviders(), 'instance' as never,
    undefined, undefined, undefined, {offerCompositeOverrides:true,promptOptionalOnly:override,requestInputs})
  expect(await run(false)).toMatchObject({status:'done'})
  expect(requestInputs).not.toHaveBeenCalled()
  expect(fxModel.started.at(-1)?.input).toContain('固定值')
  expect(await run(true)).toMatchObject({status:'done'})
  expect(requestInputs).toHaveBeenCalledTimes(1)
  expect(requestInputs).toHaveBeenCalledWith(expect.objectContaining({gaps:[expect.objectContaining({source:'default',port:expect.objectContaining({id:'in-msg',required:false})})]}))
  expect(fxModel.started.at(-1)?.input).toContain('仅本轮')
  expect(await run(false)).toMatchObject({status:'done'})
  expect(fxModel.started.at(-1)?.input).toContain('固定值')
  const wired = buildFlowEditor([{id:'src',nodeType:'text',text:'来自连线'},composite],[{from:'src',to:'instance',fromPort:'out-text',toPort:'in-msg'}])
  expect(await runNodeManually(wired.editor,'work',stubProviders(),'instance' as never,undefined,undefined,undefined,{
    offerCompositeOverrides:true,promptOptionalOnly:true,requestInputs
  })).toMatchObject({status:'done'})
  expect(requestInputs).toHaveBeenCalledTimes(1)
  expect(fxModel.started.at(-1)?.input).toContain('来自连线')
  expect(getCompositeVersion(version.capabilityId,version.version)?.manifest.inputs[0].defaultValue).toBe('固定值')
})
