// @vitest-environment jsdom
import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { scopedExitRefs } from '../src/main/agent-flow/scoped-exit-delivery'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import { FlowSkillStore } from '../src/main/agent-flow/skill-store'
import { canonicalFlowJson } from '../src/shared/agent-flow/semantic-revision'
import {
  agent,
  allowed,
  internal,
  mount,
  projectId,
  scopedGraph,
  shapeId,
  sink,
  useNodeFetchAbortSignals
} from './helpers/agent-flow-minimum-input-fixture'

beforeEach(useNodeFetchAbortSignals)

const method = '先看转折，再查连续性。'
const skill = {
  schemaVersion: 1,
  id: 'shot-plan',
  version: '1',
  name: '镜头设计',
  description: '回看衔接',
  instructions: '确认相邻镜头方向和位置一致。',
  requiredTools: [{ id: 'node.execute', version: '1' }],
  resources: { 'examples.md': 'UNREQUESTED_SKILL_RESOURCE' }
}

const hash = 'sha256:' + createHash('sha256').update(canonicalFlowJson(skill)).digest('hex')
const graphWithSkill = (
  options: { pinned?: string; adoption?: boolean; requireJSON?: boolean } = {}
) => {
  const graph = scopedGraph()
  Object.assign(
    graph.nodes.find((item) => item.nodeId === agent)!,
    {
      ...(options.adoption
        ? {
            participation: 'collaborative',
            decisions: { allowed: ['approve', 'edit', 'reject'] }
          }
        : {}),
      professional: {
        profile: 'professional-v1',
        method: {
          instructions: method,
          skills: [
            {
              id: skill.id,
              version: skill.version,
              contentHash: options.pinned ?? hash,
              load: 'required-core'
            }
          ]
        },
        outputs: [
          { portId: 'out-text', kind: 'text', minCount: 1, maxCount: 1 },
          ...(options.requireJSON
            ? [
                {
                  portId: 'out-json',
                  kind: 'json',
                  minCount: 1,
                  maxCount: 1,
                  schemaRef: { id: 'json.any', version: 1 }
                }
              ]
            : [])
        ],
        ...(options.adoption ? { approval: 'human' } : {})
      }
    }
  )
  return graph
}
function sdk(url: string, assets: ConstructorParameters<typeof AgentSdkModel>[2], taskId: string) {
  const transport = createScopedAgentFetchTransport(
    (fetch) =>
      createOpenAICompatible({ name: 'fixture-local', baseURL: url, fetch }).chatModel('fixture'),
    fetch
  )
  return new AgentSdkModel(
    transport.model,
    projectId,
    assets,
    { traceId: 'skill-fixture', taskId },
    undefined,
    transport
  )
}
const fixture = async (
  graph: ReturnType<typeof scopedGraph>,
  reviews?: NonNullable<Parameters<typeof mount>[1]>['reviews']
) => {
  const f = await mount(graph, { scopedModel: sdk, reviews })
  const skills = new FlowSkillStore(f.db)
  expect(skills.import(skill).contentHash).toBe(hash)
  const current = () => f.coordinator.store.latest(projectId, f.root)!
  const targets = () => f.observed.map((item) => item.grant.command.targetNodeId)
  return { ...f, skills, current, targets }
}

describe('professional stage: real SQLite, renderer, SDK over local HTTP', () => {
  it('delivers a pinned method on the very first decision and tool execution, not resource bodies', async () => {
    const f = await fixture(graphWithSkill())
    expect((await f.submit()).task.state).toBe('completed')
    expect(f.requests).toHaveLength(2)
    const methodInstructions = method + '\n\n' + skill.instructions
    for (const request of f.requests) {
      expect(request.payload).toMatchObject({
        methodInstructions,
        outputRequirements: 'Write only what was granted'
      })
      expect(request.raw).not.toContain('UNREQUESTED_SKILL_RESOURCE')
      expect(request.raw).not.toContain('EXCLUDED_SYNTHETIC_RAW_BODY_')
    }
    const executed = f.observed.find(
      (item) => item.grant.command.targetNodeId === shapeId(internal)
    )!
    expect(executed.grant.command.envelope?.methodInstructions).toBe(methodInstructions)
    const child = f.current().children.find((item) => item.nodeId === shapeId(agent))!
    expect(child.professionalDelivery?.binding).toMatchObject({
      runId: f.current().taskId,
      taskId: child.taskId,
      subjects: [{ ref: executed.receipt.outputRefs[0], portId: 'out-text' }]
    })
    expect(JSON.stringify(child.professionalDelivery)).not.toContain(skill.instructions)
  })

  it('blocks a substituted Skill before the starting human task or model', async () => {
    const f = await fixture(graphWithSkill({ pinned: 'sha256:' + '0'.repeat(64) }))
    await expect(f.start()).rejects.toMatchObject({ code: 'PROFESSIONAL_SKILL_MISMATCH' })
    expect(f.observed).toHaveLength(0)
    expect(f.requests).toHaveLength(0)
  })

  it('a completed tool cannot publish or release a missing required output', async () => {
    const f = await fixture(graphWithSkill({ requireJSON: true }))
    await expect(f.submit()).rejects.toMatchObject({ code: 'PROFESSIONAL_OUTPUT_COUNT' })
    // The private tool did its work; its valid prefix is not a formal stage delivery.
    const writers = f.observed.filter(
      (event) => event.grant.command.targetNodeId === shapeId(internal)
    )
    expect(writers).toHaveLength(1)
    expect(writers[0].receipt).toMatchObject({
      state: 'committed',
      outputRefs: [expect.anything()]
    })
    const child = f.current().children.find((item) => item.nodeId === shapeId(agent))
    expect(child).toBeDefined()
    expect(child?.professionalDelivery).toBeUndefined()
    expect(f.current().state).not.toBe('completed')
    expect(f.targets()).not.toContain(shapeId(sink))
    expect(f.assets.list(projectId, shapeId(sink), 'out-text')).toHaveLength(0)
    expect(f.card(shapeId(agent)).meta.nodeResult ?? null).toBeNull()
  })

  it('a scoped rejection stays closed until the owner reworks the stage and adopts the new task', async () => {
    const f = await fixture(graphWithSkill({ adoption: true }))
    const waiting = await f.submit()
    const identity = { projectId, nodeId: shapeId(agent) }
    const root = { projectId, nodeId: f.root }
    const first = f.host.collaboration(identity)!
    const gate = first.task.humanGate!
    const preview = () => f.host.previewStageRework(root, identity.nodeId)
    expect(preview()).toMatchObject({ canRework: false, activeChildCount: 1 })
    await f.host.cooperate({
      ...identity,
      action: 'submit',
      decision: 'reject',
      text: '重做这一段',
      gateId: gate.gateId,
      eventId: 'decline-a',
      taskId: first.task.taskId,
      waitRevision: first.task.waitRevision,
      revision: first.revision
    })
    expect(preview()).toMatchObject({ canRework: false, activeChildCount: 1 })
    await expect(f.advance(waiting.task)).rejects.toMatchObject({ code: 'HUMAN_REJECTED' })
    expect(f.current()).toMatchObject({ state: 'blocked', code: 'HUMAN_REJECTED' })
    expect(f.targets()).not.toContain(shapeId(sink))
    expect(preview()).toMatchObject({ canRework: true, activeChildCount: 0 })
    const oldTask = () =>
      f.db
        .prepare('SELECT state,code FROM flow_agent_tasks WHERE project_id=? AND task_id=?')
        .get(projectId, first.task.taskId)
    // A rejection-shaped status alone is insufficient without the consumed response.
    f.db.exec('SAVEPOINT missing_response')
    f.db
      .prepare(
        'DELETE FROM flow_agent_responses WHERE thread IN (SELECT thread FROM flow_agent_tasks WHERE task_id=?)'
      )
      .run(first.task.taskId)
    expect(preview()).toMatchObject({ canRework: false, activeChildCount: 1 })
    f.db.exec('ROLLBACK TO missing_response; RELEASE missing_response')
    f.db.exec('SAVEPOINT uncertain_command')
    f.db.prepare("UPDATE flow_commands SET state='unknown' WHERE task_id=?").run(first.task.taskId)
    expect(preview()).toMatchObject({
      canRework: false,
      blockedReason: 'FLOW_COMMAND_OUTCOME_UNKNOWN'
    })
    f.db.exec('ROLLBACK TO uncertain_command; RELEASE uncertain_command')
    const occupy = vi.spyOn(f.coordinator.store, 'reoccupy').mockImplementationOnce(() => {
      throw new Error('simulated scope conflict')
    })
    expect(() => f.host.reworkStage(root, identity.nodeId)).toThrowError('simulated scope conflict')
    occupy.mockRestore()
    expect(oldTask()).toEqual({ state: 'blocked', code: 'HUMAN_REJECTED' })
    expect(f.current().state).toBe('blocked')
    const reset = f.host.reworkStage(root, identity.nodeId)!
    expect(oldTask()).toEqual({ state: 'cancelled', code: 'AGENT_SUPERSEDED' })
    const redraft = await f.advance(reset)
    expect(redraft.task.state).toBe('waiting')
    expect(f.targets()).not.toContain(shapeId(sink))
    const second = f.host.collaboration(identity)!
    const gate2 = second.task.humanGate!
    expect(second.task.taskId).not.toBe(first.task.taskId)
    expect(gate2.gateId).not.toBe(gate.gateId)
    expect(preview()).toMatchObject({ canRework: false, activeChildCount: 1 })
    await f.host.cooperate({
      ...identity,
      action: 'submit',
      decision: 'approve',
      text: '用新一轮的结果',
      gateId: gate2.gateId,
      eventId: 'adopt-b',
      taskId: second.task.taskId,
      waitRevision: second.task.waitRevision,
      revision: second.revision,
      selectedOutputs: gate2.proposalRefs
    })
    const done = await f.advance(redraft.task)
    expect(done.task.state).toBe('completed')
    const current = f.current().children.find((child) => child.nodeId === identity.nodeId)!
    expect(current.taskId).toBe(second.task.taskId)
    expect(current.professionalDelivery?.evidenceId).toBe('adopt-b')
    const grants = f.observed.filter((item) => item.grant.command.targetNodeId === shapeId(sink))
    expect(grants).toHaveLength(1)
    expect(grants[0].grant.inputs[0].versions[0].ref).toEqual(gate2.proposalRefs[0])
    expect(f.requests).toHaveLength(4)
  })

  it('requires a persisted human edit and propagates only the edited immutable version', async () => {
    const f = await fixture(graphWithSkill({ adoption: true }))
    const waiting = await f.submit()
    expect(waiting.task.state).toBe('waiting')
    expect(f.targets()).not.toContain(shapeId(sink))
    const identity = { projectId, nodeId: shapeId(agent) }
    const view = f.host.collaboration(identity)!
    const gate = view.task.humanGate!
    const v2 = { kind: 'text', text: '人工定稿：画面必须从左向右。' } as const
    await f.host.cooperate({
      ...identity,
      action: 'submit',
      text: '按此版本采用',
      gateId: gate.gateId,
      eventId: 'adopt-edited-version',
      decision: 'edit',
      taskId: view.task.taskId,
      waitRevision: view.task.waitRevision,
      revision: view.revision,
      selectedOutputs: gate.proposalRefs,
      editedOutput: v2
    })
    expect((await f.advance(waiting.task)).task.state).toBe('completed')
    const child = f.current().children.find((item) => item.nodeId === shapeId(agent))!
    const delivery = child.professionalDelivery!
    expect(delivery.evidenceId).toBe('adopt-edited-version')
    const ref = delivery.binding.subjects[0].ref
    expect(ref.versionId).not.toBe(gate.proposalRefs[0].versionId)
    const observed = f.observed.find((item) => item.grant.command.targetNodeId === shapeId(sink))!
    expect(observed.grant.inputs[0].versions[0]).toMatchObject({ ref, value: v2 })
  })
})

const reviewer = 'qa-reviewer'
const feedback = 'ONLY_REWORK: 请补足主角动作衔接'
const rejected = { passed: false, feedback }
const passed = { passed: true, feedback: '审核通过' }

function reviewGraph() {
  const graph = graphWithSkill()
  const owner = graph.nodes.find((entry) => entry.nodeId === agent)!
  Object.assign((owner as { professional?: object }).professional!, { approval: 'ai-review' })
  graph.nodes.push(
    Object.assign(
      {
        nodeId: reviewer,
        kind: 'review',
        title: '导演审核',
        goal: '审核方向',
        completion: '审核通过',
        participation: 'autonomous'
      },
      {
        modelDefinitionId: 'fixture-local',
        gatedNodeIds: [sink],
        review: { criteria: '是否存在动作跳跃', rejectPolicy: 'rework', maxReworks: 1 },
        scopedInputs: {
          selectors: [
            {
              sourceStageKey: agent,
              sourcePortId: 'out-text',
              path: '',
              consumer: { kind: 'model' },
              required: true
            }
          ],
          budgetBytes: 8192,
          requestBudgetBytes: 32768
        }
      }
    )
  )
  graph.edges.push({
    kind: 'data',
    from: { nodeId: agent, portId: 'out-text' },
    to: { nodeId: reviewer, portId: 'in-text' }
  })
  return graph
}

describe('scoped review and bounded rework through both SDK clients and renderer', () => {
  it('reviews the physical version and releases just that version after acceptance', async () => {
    const f = await fixture(reviewGraph(), [passed])
    expect((await f.submit()).task.state).toBe('completed')
    expect(f.requests).toHaveLength(3)
    expect(f.requests[2].userRaw).toBe(allowed)
    const run = f.current()
    const child = run.children.find((item) => item.nodeId === shapeId(agent))!
    const review = run.reviews![0]
    expect(review.state).toBe('passed')
    expect(child.professionalDelivery?.evidenceId).toBe(review.decision?.reviewId)
    expect(child.professionalDelivery?.binding.subjects[0].ref).toEqual(child.outputs[0])
    expect(review.decision?.subjects).toEqual(child.outputs)
    const take = f.observed.find((item) => item.grant.command.targetNodeId === shapeId(sink))!
    expect(take.grant.inputs[0].versions[0].ref).toEqual(child.outputs[0])
  })

  it('a passed review exit projects only its accepted physical subject once; missing or rejected evidence cannot deliver', async () => {
    const graph = reviewGraph()
    graph.exits = [reviewer, agent, sink]
    const f = await fixture(graph, [passed])
    const done = await f.submit()
    expect(done.task.state).toBe('completed')
    const run = f.current()
    const refs = (id: string) => run.children.find((item) => item.nodeId === shapeId(id))!.outputs
    expect(done.refs).toEqual([...refs(agent), ...refs(sink)])
    run.reviews![0].state = 'rejected'
    expect(() => scopedExitRefs(run)).toThrowError('AGENT_OUTPUT_UNVERIFIED')
    run.reviews = []
    run.config.graph!.exits = [shapeId(agent)]
    expect(() => scopedExitRefs(run)).toThrowError('AGENT_OUTPUT_UNVERIFIED')
  })

  it('rejects, issues one new task and receipt under the same grants, reviews again and only then routes', async () => {
    const f = await fixture(reviewGraph(), [rejected, passed])
    expect((await f.submit()).task.state).toBe('completed')
    expect(f.requests.map(({ payload }) => (payload.review ? 'review' : 'decision'))).toEqual([
      'decision',
      'decision',
      'review',
      'decision',
      'decision',
      'review'
    ])
    expect(f.requests.map(({ raw }) => raw.includes('ONLY_REWORK:'))).toEqual([
      false,
      false,
      false,
      true,
      true,
      false
    ])
    expect(f.requests[0].payload.fixedInputs).toEqual(f.requests[3].payload.fixedInputs)
    expect(f.requests[3].payload.rework).toEqual({ round: 1, feedback })
    expect(f.requests[3].payload.receipts).toEqual([])
    expect(f.requests[3].raw).not.toContain('rejectedOutputs')
    expect(f.requests.some(({ raw }) => raw.includes('EXCLUDED_SYNTHETIC_RAW_BODY_'))).toBe(false)
    const writes = f.observed.filter(
      (item) => item.grant.command.targetNodeId === shapeId(internal)
    )
    expect(writes).toHaveLength(2)
    expect(writes[0].grant.command.taskId).not.toBe(writes[1].grant.command.taskId)
    expect(writes[0].grant.command.envelope?.reworkFeedback).toBeUndefined()
    expect(writes[1].grant.command.envelope?.reworkFeedback).toBe(feedback)
    expect(writes[0].grant.command.inputs).toEqual(writes[1].grant.command.inputs)
    expect(writes[0].grant.command.effectiveInputPlanHash).not.toBe(
      writes[1].grant.command.effectiveInputPlanHash
    )
    const run = f.current()
    const child = run.children.find((item) => item.nodeId === shapeId(agent))!
    const review = run.reviews![0]
    expect(review).toMatchObject({ state: 'passed', round: 1, reworkTaskId: child.taskId })
    expect(child.effectiveInputPlan?.receipt.scope).toMatchObject({
      taskId: child.taskId,
      round: 2
    })
    expect(child.professionalDelivery?.evidenceId).toBe(review.decision?.reviewId)
    expect(review.originalInputs).toEqual(writes[0].receipt.outputRefs)
    expect(review.decision?.subjects).toEqual(writes[1].receipt.outputRefs)
    const sinkWrites = f.observed.filter(
      (item) => item.grant.command.targetNodeId === shapeId(sink)
    )
    expect(sinkWrites).toHaveLength(1)
    expect(sinkWrites[0].grant.inputs[0].versions[0].ref).toEqual(writes[1].receipt.outputRefs[0])
    expect(JSON.stringify(sinkWrites[0])).not.toContain('ONLY_REWORK:')
  })

  it('delivers deduplicated issue details to this round only, not the reviewer or downstream', async () => {
    const issue = { subjectIndex: 0, feedback: '第三镜改成嘴部特写' }
    const f = await fixture(reviewGraph(), [{ ...rejected, issues: [issue, issue] }, passed])
    expect((await f.submit()).task.state).toBe('completed')
    const expected = feedback + '\n' + issue.feedback
    expect(f.requests[3].payload.rework).toEqual({ round: 1, feedback: expected })
    expect(f.requests.map(({ raw }) => raw.includes(issue.feedback))).toEqual([
      false,
      false,
      false,
      true,
      true,
      false
    ])
    const writes = f.observed.filter(
      (item) => item.grant.command.targetNodeId === shapeId(internal)
    )
    expect(writes[1].grant.command.envelope?.reworkFeedback).toBe(expected)
    expect(JSON.stringify(f.observed.at(-1))).not.toContain(issue.feedback)
  })

  it('does not silently truncate detailed feedback or dispatch another task if it is oversized', async () => {
    const f = await fixture(reviewGraph(), [
      {
        passed: false,
        feedback: 'r'.repeat(16384),
        issues: [{ subjectIndex: 0, feedback: '这一行不能截掉。' }]
      }
    ])
    await expect(f.submit()).rejects.toMatchObject({ code: 'FLOW_REWORK_FEEDBACK_OVER_BUDGET' })
    expect(f.requests).toHaveLength(3)
    expect(f.targets().filter((id) => id === shapeId(internal))).toHaveLength(1)
    expect(f.targets()).not.toContain(shapeId(sink))
  })

  it('a real stop during rework publication cannot collect the late specialist result', async () => {
    const f = await fixture(reviewGraph(), [rejected])
    const run = f.host.run.bind(f.host)
    let attempts = 0
    vi.spyOn(f.host, 'run').mockImplementation(async (raw, assigned) => {
      const result = await run(raw, assigned)
      if (
        result.task.state === 'completed' &&
        result.task.taskId === f.current().reviews?.[0]?.reworkTaskId &&
        ++attempts === 2
      )
        f.coordinator.stop({ projectId, nodeId: f.root })
      return result
    })
    expect((await f.submit()).task.state).toBe('cancelled')
    expect(attempts).toBe(2)
    const stored = f.current()
    expect(stored.state).toBe('cancelled')
    const child = stored.children.find((item) => item.nodeId === shapeId(agent))!
    expect(child).toMatchObject({ state: 'cancelled', outputs: [] })
    expect(child.professionalDelivery).toBeUndefined()
    expect(f.targets()).not.toContain(shapeId(sink))
    expect(f.requests.filter(({ payload }) => payload.review)).toHaveLength(1)
  })

  it('a second rejection exhausts the one-rework budget without invoking downstream', async () => {
    const f = await fixture(reviewGraph(), [rejected, rejected])
    await expect(f.submit()).rejects.toMatchObject({ code: 'FLOW_REVIEW_BUDGET_EXHAUSTED' })
    expect(f.requests.filter(({ payload }) => payload.review)).toHaveLength(2)
    expect(f.targets().filter((id) => id === shapeId(internal))).toHaveLength(2)
    expect(f.targets()).not.toContain(shapeId(sink))
    expect(
      f.current().children.find((item) => item.nodeId === shapeId(agent))?.professionalDelivery
    ).toBeUndefined()
  })
})
