import { afterEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import type { ProjectFile } from '../src/shared/types'
import { FlowGraphSchema, type FlowGraph } from '../src/shared/agent-flow/flow-graph'
import {
  AgentNodeConfigSchema,
  StateMachineNodeConfigSchema
} from '../src/shared/agent-flow/node-contracts'
import type { AgentFlowAssetRef } from '../src/shared/agent-flow/asset-ref'
import type { ProfessionalApprovalKind } from '../src/shared/agent-flow/professional-contract'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { FlowCollaborationStore } from '../src/main/agent-flow/collaboration-store'
import { CoordinationStore, type CoordinationRun } from '../src/main/agent-flow/coordination-store'
import { ProfessionalDeliveryHost } from '../src/main/agent-flow/professional-delivery'
import { FlowTaskStore, agentThread } from '../src/main/agent-flow/task-store'
import { FlowReviewHost } from '../src/main/agent-flow/review-host'
import { FlowReviewStore, reviewBinding, reviewDigest } from '../src/main/agent-flow/review-store'

const dbs: Database.Database[] = []
afterEach(() => dbs.splice(0).forEach((db) => db.close()))

const goal = { title: '创作', goal: '形成稿件', completion: '定版' }
const tools = [{ id: 'node.execute', version: '1' }]
const model = 'fixture-model'
const duration = 'a'.repeat(64)
const revision = 'sha256:' + duration
const candidatePort = { portId: 'out-text', kind: 'text', minCount: 1, maxCount: 1 }
const professional = (approval?: ProfessionalApprovalKind) => ({
  profile: 'professional-v1',
  outputs: [candidatePort],
  ...(approval ? { approval } : {})
})
const successful = { status: 'success', runId: 'fake-renderer-execution', startedAt: 0, inputs: {} }
const writer = 'writer'
const projectId = 'p'
const runId = 'whole-run'
const taskId = 'writer-1'
const reviewer = 'quality-check'
const requestId = 'review-request'
const reviewedCriteria = '审查稿件正文是否充分'

function fixture(mode?: ProfessionalApprovalKind) {
  const db = new Database(':memory:')
  dbs.push(db)
  migrateDatabase(db)
  db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run(
    projectId,
    'test'
  )
  const cfg = AgentNodeConfigSchema.parse({
    schemaVersion: 1,
    role: 'specialist',
    interactionMode: mode === 'human' ? 'collaborative' : 'autonomous',
    modelDefinitionId: model,
    tools,
    allowedNodeIds: ['material'],
    skills: [],
    maxSteps: 8,
    relations: []
  })
  const reviewed = mode === 'ai-review'
  const graph: FlowGraph = FlowGraphSchema.parse({
    schemaVersion: 1,
    graphId: 'proposal',
    name: '创作',
    goal: '完成任务',
    entry: writer,
    exits: reviewed ? [reviewer] : ['sink'],
    nodes: [
      {
        ...goal,
        nodeId: writer,
        kind: 'agent',
        participation: mode === 'human' ? 'collaborative' : 'autonomous',
        ...(mode === 'human' ? { decisions: { allowed: ['approve', 'edit'] } } : {}),
        professional: professional(mode),
        modelDefinitionId: model,
        tools,
        allowedNodeIds: ['sink']
      },
      {
        ...goal,
        nodeId: 'sink',
        kind: 'capability',
        participation: 'autonomous',
        capability: 'text-pass@1'
      },
      ...(reviewed
        ? [
            {
              ...goal,
              nodeId: reviewer,
              kind: 'review',
              participation: 'autonomous',
              modelDefinitionId: 'reviewer',
              review: { criteria: reviewedCriteria, maxReworks: 0, rejectPolicy: 'stop' }
            }
          ]
        : [])
    ],
    edges: [
      { from: { nodeId: writer, portId: 'out-text' }, to: { nodeId: 'sink', portId: 'in-value' } },
      ...(reviewed
        ? [
            {
              from: { nodeId: writer, portId: 'out-text' },
              to: { nodeId: reviewer, portId: 'in-text' }
            }
          ]
        : [])
    ]
  })
  const card = (
    id: string,
    nodeType: string,
    text: string,
    config: object,
    meta: Record<string, unknown> = {}
  ) => ({
    id,
    type: 'node-card',
    props: { nodeType, text, config: JSON.stringify(config) },
    meta
  })
  const sourceText = '已固定的故事开头'
  const store = {
    material: card('material', 'text', sourceText, {}),
    [writer]: card(writer, 'agent', '', cfg, {
      nodeResult: JSON.stringify({
        schemaVersion: 1,
        taskId,
        outputs: { 'out-text': { kind: 'text', text: sourceText } }
      }),
      nodeRun: successful
    }),
    [reviewer]: card(reviewer, 'ai-review', reviewedCriteria, {
      schemaVersion: 1,
      rulesVersion: 'flow-interpreter-v1',
      reviewMode: 'text-json',
      modelDefinitionId: 'reviewer',
      maxReworks: 0,
      rejectPolicy: 'stop',
      responsibleNodeId: writer,
      subjectSources: [{ nodeId: writer, portId: 'out-text' }],
      gatedNodeIds: [],
      relations: []
    })
  }
  const textPort = { id: 'out-text', dir: 'out', type: 'text', required: true, cardinality: 'one' }
  const file = {
    version: 1,
    meta: { id: projectId, name: '样例', createdAt: 0, updatedAt: 0, graphVersion: 1 },
    nodes: [
      { id: 'material', type: 'text', contractVersion: 3, ports: [textPort] },
      { id: writer, type: 'agent', contractVersion: 1, ports: [textPort] }
    ],
    edges: graph.edges.map((edge, index) => ({ ...edge, id: 'edge-' + index })),
    groups: [],
    tldrawSnapshot: { store }
  } as unknown as ProjectFile
  const open = (id: string) => (id === projectId ? file : null)
  const assets = new FlowAssetStore(db, open)
  const runs = new CoordinationStore(db)
  const tasks = new FlowTaskStore(db)
  const host = new ProfessionalDeliveryHost(db, open)

  const fixed = (id: string) =>
    assets.submit({
      projectId,
      nodeId: 'material',
      portId: 'out-text',
      expectedGraphVersion: 1,
      submissionId: id,
      traceId: 'trace',
      spanId: 'span'
    })
  function startWriter(id: string, writeOutputs?: AgentFlowAssetRef[]) {
    const snap = {
      runtimeVersion: 1,
      projectId,
      agentNodeId: writer,
      taskId: id,
      semanticRevision: revision,
      config: cfg,
      coordinatorTaskId: runId,
      goal: '出稿',
      directInputs: [],
      targets: [{ nodeId: 'material', contractVersion: 3, inputs: [] }],
      traceId: 'trace',
      spanId: 'span'
    }
    tasks.create(snap, [])
    const thread = agentThread(snap)
    tasks.setState(thread, 'running')
    if (writeOutputs) tasks.setState(thread, 'completed', undefined, writeOutputs)
    return thread
  }
  const original = fixed('material-1')
  const run: CoordinationRun = {
    projectId,
    nodeId: 'coordinator',
    taskId: runId,
    goal: '创作',
    config: AgentNodeConfigSchema.parse({
      schemaVersion: 1,
      role: 'coordinator',
      interactionMode: 'autonomous',
      executionMode: 'graph',
      graph,
      allowedNodeIds: graph.nodes.map(({ nodeId }) => nodeId),
      skills: [],
      tools: [{ id: 'agent.dispatch', version: '1' }],
      maxSteps: 8,
      relations: []
    }),
    scopeIds: ['coordinator', writer, 'sink', reviewer],
    scopeRevision: duration,
    stateConfig: StateMachineNodeConfigSchema.parse({
      schemaVersion: 1,
      initialState: 'running',
      states: ['running'],
      transitions: [],
      relations: []
    }),
    stateNodeId: 'machine',
    state: 'running',
    phase: 'running',
    decisions: 0,
    revision: 0,
    waitRevision: 0,
    paused: false,
    traceId: 'trace',
    spanId: 'span',
    childIds: [writer],
    children: [
      {
        nodeId: writer,
        taskId,
        goal: '出稿',
        completion: '成稿',
        inputs: [],
        state: 'running',
        outputs: []
      }
    ],
    outputs: [],
    ...(reviewed
      ? {
          reviews: [
            { nodeId: reviewer, requestId, responsibleNodeId: writer, round: 0, state: 'ready' }
          ]
        }
      : {})
  }
  runs.create(run, [])
  const identity = { projectId, runId, stageNodeId: writer, taskId }
  const setDone = (refs: AgentFlowAssetRef[], attempt: string = taskId): void => {
    run.children[0] = { ...run.children[0], taskId: attempt, outputs: refs, state: 'completed' }
    runs.save(run)
  }
  return {
    db,
    file,
    open,
    assets,
    runs,
    tasks,
    host,
    run,
    store,
    fixed,
    setDone,
    startWriter,
    original,
    identity
  }
}

describe('professional deliveries from persisted host evidence', () => {
  it('requires the latest attempt and checks the actual fixed ref, with no synthetic pass flag', () => {
    const f = fixture()
    expect(f.host.finalize(f.identity)).toEqual({ state: 'pending', reason: 'candidate' })
    f.startWriter(taskId, [f.original.ref])
    f.setDone([{ ...f.original.ref, sourcePortId: 'out-json' }])
    expect(f.host.finalize(f.identity)).toEqual({
      state: 'invalid',
      code: 'PROFESSIONAL_OUTPUT_UNCONFIRMED'
    })
    f.setDone([f.original.ref])
    const delivered = f.host.finalize(f.identity)
    expect(delivered).toMatchObject({
      state: 'accepted',
      binding: {
        runId,
        definitionHash: revision,
        taskId,
        subjects: [{ ref: f.original.ref, portId: 'out-text' }]
      }
    })
    expect(JSON.stringify(delivered)).not.toContain('已固定的故事开头')
    expect(f.host.finalize({ ...f.identity, taskId: 'wrong' })).toEqual({
      state: 'invalid',
      code: 'PROFESSIONAL_SCOPE_STALE'
    })
  })

  it('distinguishes an exact committed direct command from a forwarder or a different run', () => {
    const f = fixture()
    const direct = 'human-delivery'
    const declared = f.run.config.graph!.nodes[0]
    f.run.config.graph!.nodes[0] = {
      nodeId: 'material',
      title: declared.title,
      goal: declared.goal,
      completion: declared.completion,
      kind: 'human-task',
      participation: 'human',
      professional: declared.professional
    }
    f.run.children[0] = {
      ...f.run.children[0],
      nodeId: 'material',
      taskId: direct,
      state: 'completed',
      outputs: [f.original.ref]
    }
    f.runs.save(f.run)
    const scope = { ...f.identity, stageNodeId: 'material', taskId: direct }
    const invalid = { state: 'invalid', code: 'PROFESSIONAL_OUTPUT_UNCONFIRMED' }
    expect(f.host.finalize(scope)).toEqual(invalid)
    f.db
      .prepare('INSERT INTO flow_command_tasks VALUES (?,?,?,?)')
      .run(direct, projectId, f.run.nodeId, 8)
    // Seed the direct command ledger record; this check does not execute a renderer.
    const command = {
      schemaVersion: 1,
      kind: 'node.execute',
      commandId: 'exact-command',
      projectId,
      taskId: direct,
      agentNodeId: f.run.nodeId,
      targetNodeId: 'material',
      contractVersion: 1,
      parentCoordinatorTaskId: 'different-run',
      expectedSemanticRevision: revision,
      inputs: [],
      traceId: 'trace',
      spanId: 'span'
    }
    const receipt = {
      commandId: command.commandId,
      projectId,
      taskId: direct,
      targetNodeId: 'material',
      state: 'committed',
      runId: 'command-run',
      inputs: [],
      outputRefs: [f.original.ref]
    }
    f.db
      .prepare(
        `INSERT INTO flow_commands
        (project_id,command_id,signature,command_json,target_node_id,task_id,lease_id,owner_session,run_id,state,receipt_json,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,0)`
      )
      .run(
        projectId,
        command.commandId,
        '{}',
        JSON.stringify(command),
        'material',
        direct,
        'lease',
        'main-session',
        'command-run',
        'committed',
        JSON.stringify(receipt)
      )
    expect(f.host.finalize(scope)).toEqual(invalid)
    f.db
      .prepare('UPDATE flow_commands SET command_json=? WHERE command_id=?')
      .run(JSON.stringify({ ...command, parentCoordinatorTaskId: runId }), command.commandId)
    expect(f.host.finalize(scope)).toMatchObject({
      state: 'accepted',
      binding: {
        stageNodeId: 'material',
        taskId: direct,
        subjects: [{ ref: f.original.ref }]
      }
    })
  })

  it.each(['user', 'external'] as const)(
    'adoption closes only for a current persisted %s proof',
    (origin) => {
      const f = fixture('human')
      const thread = f.startWriter(taskId)
      const gate = f.tasks.openHumanGate(thread, {
        allowed: ['approve', 'edit'],
        candidates: [f.original.ref],
        proposalRefs: [f.original.ref],
        purpose: 'adoption'
      })
      expect(f.host.resolve(f.identity)).toMatchObject({ state: 'candidate', settled: false })
      expect(f.host.finalize(f.identity)).toEqual({ state: 'pending', reason: 'candidate' })
      const eventId = 'approve-1'
      const decision = {
        action: 'approve' as const,
        gateId: gate.gateId,
        outputRefs: [f.original.ref],
        sourceEventId: eventId
      }
      new FlowCollaborationStore(f.db).append(
        thread,
        {
          projectId,
          nodeId: writer,
          taskId,
          waitRevision: gate.waitRevision,
          revision: 0,
          eventId,
          action: 'submit',
          text: '',
          accepted: true,
          selectedOutputs: [f.original.ref],
          gateId: gate.gateId,
          decision: 'approve'
        },
        {
          humanDecision: decision,
          actor:
            origin === 'user'
              ? { kind: 'user', roleId: 'owner' }
              : { kind: 'external', clientId: 'cli' }
        }
      )
      f.tasks.response(thread, {
        eventId: 'resume-1',
        taskId,
        kind: 'human',
        accepted: true,
        semanticRevision: revision,
        waitRevision: gate.waitRevision,
        humanDecision: decision,
        selectedOutputs: [f.original.ref]
      })
      f.tasks.setState(thread, 'completed', undefined, [f.original.ref])
      f.setDone([f.original.ref])
      if (origin === 'external') {
        expect(f.host.finalize(f.identity)).toEqual({ state: 'pending', reason: 'approval' })
        return
      }
      expect(f.host.finalize(f.identity)).toMatchObject({ state: 'accepted', evidenceId: eventId })
      const next = f.fixed('material-2')
      expect(next.digest).toBe(f.original.digest)
      expect(next.ref.versionId).not.toBe(f.original.ref.versionId)
      f.startWriter('writer-2', [next.ref])
      f.setDone([next.ref], 'writer-2')
      expect(f.host.finalize(f.identity)).toMatchObject({
        state: 'invalid',
        code: 'PROFESSIONAL_SCOPE_STALE'
      })
      expect(f.host.finalize({ ...f.identity, taskId: 'writer-2' })).toEqual({
        state: 'pending',
        reason: 'approval'
      })
    }
  )

  it('legacy professional review accepts only an origin-bound host receipt, never a preclaimed or stale alias', async () => {
    const f=fixture('ai-review')
    f.startWriter(taskId,[f.original.ref]);f.setDone([f.original.ref])
    const source={nodeId:writer,portId:'out-text'}
    const signature=reviewBinding(f.file,reviewer).signature
    const publicCopy=f.assets.submit({...source,projectId,expectedGraphVersion:1,traceId:'t',spanId:'s',
      submissionId:'review-'+reviewDigest([reviewer,signature,0]).slice(0,32)})
    const review=new FlowReviewHost(f.db,f.open,()=>true,async()=>({
      decide:async()=>({kind:'wait'}),review:async()=>({passed:true,feedback:'valid',issues:[]})
    }))
    const report=await review.run({projectId,nodeId:reviewer,requestId,traceId:'t',spanId:'s'})
    expect(report.subjects).not.toEqual([publicCopy.ref])
    const history=new FlowReviewStore(f.db)
    const stored=history.forRequest(projectId,requestId)!
    const replace=(subjects:typeof report.subjects)=>{
      const decision={...report,subjects}
      f.db.prepare('UPDATE flow_reviews SET body_json=? WHERE project_id=? AND request_id=?').run(
        JSON.stringify({...stored,decision}),projectId,requestId)
      f.store[reviewer].meta={nodeRun:successful,nodeResult:JSON.stringify(decision)}
      f.run.reviews![0].state='passed';f.run.reviews![0].decision=decision;f.runs.save(f.run)
    }
    replace([publicCopy.ref])
    expect(f.host.finalize(f.identity)).toEqual({state:'pending',reason:'approval'})
    expect(history.approval(f.file,reviewer)).toBeNull()
    replace(report.subjects)
    expect(f.host.finalize(f.identity)).toMatchObject({state:'accepted',evidenceId:report.reviewId})
    f.setDone([f.fixed('different-original-same-content').ref])
    expect(history.approval(f.file,reviewer)).toBeNull()
  })
  it('requires the exact persisted review job and renderer projection, not a cached verdict or equal bytes', async () => {
    const f = fixture('ai-review')
    f.startWriter(taskId, [f.original.ref])
    f.setDone([f.original.ref])
    expect(f.host.finalize(f.identity)).toEqual({ state: 'pending', reason: 'approval' })
    let calls = 0
    const reviewHost = new FlowReviewHost(
      f.db,
      f.open,
      () => true,
      async () => ({
        decide: async () => ({ kind: 'wait' }),
        review: async (context) => {
          calls++
          expect(context.subjects).toEqual([{ kind: 'text', text: '已固定的故事开头' }])
          return { passed: true, feedback: '内容符合已登记规则', issues: [] }
        }
      })
    )
    const report = await reviewHost.run({
      projectId,
      nodeId: reviewer,
      requestId,
      traceId: 'trace',
      spanId: 'span'
    })
    expect(calls).toBe(1)
    expect(report.subjects[0].sourceNodeId).toBe(writer)
    expect(report.subjects[0].versionId).not.toBe(f.original.ref.versionId)
    f.run.reviews![0].state = 'passed'
    f.run.reviews![0].decision = report
    f.runs.save(f.run)
    expect(f.host.finalize(f.identity)).toEqual({ state: 'pending', reason: 'approval' })
    f.store[reviewer].meta = { nodeRun: successful, nodeResult: JSON.stringify(report) }
    expect(f.host.finalize(f.identity)).toMatchObject({
      state: 'accepted',
      evidenceId: report.reviewId
    })
    f.run.reviews![0].requestId = 'new-review-request'
    f.runs.save(f.run)
    expect(f.host.finalize(f.identity)).toEqual({ state: 'pending', reason: 'approval' })
    f.run.reviews![0].requestId = requestId
    const sameBody = f.fixed('another-version')
    f.startWriter('writer-2', [sameBody.ref])
    f.setDone([sameBody.ref], 'writer-2')
    const next = { ...f.identity, taskId: 'writer-2' }
    expect(f.host.finalize(next)).toEqual({ state: 'pending', reason: 'approval' })
    f.store[writer].meta.nodeResult = JSON.stringify({
      schemaVersion: 1,
      taskId: 'writer-2',
      outputs: { 'out-text': { kind: 'text', text: '已固定的故事开头' } }
    })
    expect(f.host.finalize(next)).toEqual({ state: 'pending', reason: 'approval' })
  })
})
