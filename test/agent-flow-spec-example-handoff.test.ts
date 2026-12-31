// @vitest-environment jsdom
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { beforeEach, expect, it } from 'vitest'
import example from '../docs/canvas-agent-flow/examples/scoped-human-handoff.json'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createScopedAgentFetchTransport } from '../src/main/agent-flow/scoped-model-input'
import { admitHumanTaskSubmission } from '../src/shared/agent-flow/human-task-submission'
import { readHumanTaskView } from '../src/shared/agent-flow/human-task-view'
import {
  HumanTaskInstanceSchema,
  type HumanTaskValue
} from '../src/shared/agent-flow/node-contracts'
import { mount, projectId, shapeId, useNodeFetchAbortSignals } from './helpers/agent-flow-minimum-input-fixture'

beforeEach(useNodeFetchAbortSignals)

type Mounted = Awaited<ReturnType<typeof mount>>
function submit(f: Mounted, node: string, value: HumanTaskValue) {
  const card = f.card(shapeId(node))
  const wait = HumanTaskInstanceSchema.parse(JSON.parse(String(card.meta.humanTask)))
  expect(wait.status).toBe('pending')
  expect(wait.binding).toBeDefined()
  const admission = admitHumanTaskSubmission(card, {
    submissionId: 'spec-' + node,
    expectedRevision: wait.revision,
    binding: wait.binding,
    value
  })
  if (!admission.ok) throw new Error(admission.code)
  card.meta.humanTaskPending = JSON.stringify(admission.pending)
}

// Keep the example's actual node ids, roles, selectors, decision and time policy.
// The native IPC transport and model are local fixtures, not a live customer project.
it('hands the adopted version to the next human, never the unselected fields or original proposal', async () => {
  const f = await mount(example, {
    target: shapeId('pass'),
    scopedModel: (url, assets, taskId) => {
      const transport = createScopedAgentFetchTransport(
        (fetch) =>
          createOpenAICompatible({ name: 'spec', baseURL: url, fetch }).chatModel('fixture'),
        fetch
      )
      return new AgentSdkModel(
        transport.model,
        projectId,
        assets,
        { traceId: 'spec', taskId },
        undefined,
        transport
      )
    }
  })
  const brief = await f.start()
  expect(brief.task.state).toBe('waiting')
  expect(f.requests).toHaveLength(0)
  const proposal = '鹈鹕给水豚贴标签'
  const privateNote = '仅创作者查看_不可进入请求'
  submit(f, 'brief', { kind: 'json', data: { proposal, privateNote } })
  const review = await f.advance(brief.task)
  expect(review.task.state).toBe('waiting')
  expect(f.requests).toHaveLength(2)
  for (const request of f.requests) {
    expect(request.raw).toContain(proposal)
    expect(request.raw).not.toContain(privateNote)
  }
  const carrier = f.observed.find((item) => item.grant.command.targetNodeId === shapeId('pass'))!
  expect(carrier.grant.inputs[0].versions[0].value).toEqual({ kind: 'text', text: proposal })
  expect(JSON.stringify(carrier.grant)).not.toContain(privateNote)
  expect(f.card(shapeId('handoff')).meta.humanTask).toBeUndefined()
  const identity = { projectId, nodeId: shapeId('editor') }
  const view = f.host.collaboration(identity)!
  const gate = view.task.humanGate!
  expect(gate).toMatchObject({ roleId: 'editor', purpose: 'adoption' })
  expect(gate.proposalRefs).toEqual(carrier.receipt.outputRefs)
  const v2 = { kind: 'text', text: '鹈鹕给水豚贴橙色星标' } as const
  await f.host.cooperate({
    ...identity,
    action: 'submit',
    text: '改稿后采用',
    gateId: gate.gateId,
    eventId: 'spec-edit',
    decision: 'edit',
    taskId: view.task.taskId,
    waitRevision: view.task.waitRevision,
    revision: view.revision,
    selectedOutputs: gate.proposalRefs,
    editedOutput: v2
  })
  const handoff = await f.advance(review.task)
  expect(handoff.task.state).toBe('waiting')
  const next = f.card(shapeId('handoff'))
  const instance = HumanTaskInstanceSchema.parse(JSON.parse(String(next.meta.humanTask)))
  expect(readHumanTaskView(next.meta.humanTaskView, instance).map(({ value }) => value)).toEqual([
    v2
  ])
  const received = f.observed.at(-1)!.grant.inputs[0].versions[0]
  expect(received.ref.versionId).not.toBe(gate.proposalRefs[0].versionId)
  expect(f.assets.read(projectId, gate.proposalRefs[0].versionId).value).toEqual({
    kind: 'text',
    text: proposal
  })
  const delivered = f.coordinator.store
    .latest(projectId, f.root)!
    .children.find((child) => child.nodeId === identity.nodeId)!.professionalDelivery!
  expect(delivered.binding.subjects[0].ref).toEqual(received.ref)
  expect(delivered.evidenceId).toBe('spec-edit')
  submit(f, 'handoff', v2)
  const completed = await f.advance(handoff.task)
  expect(completed.task.state).toBe('completed')
  expect(completed.outputs['out-text']).toEqual(v2)
  expect(f.requests).toHaveLength(2)
}, 20000)

it('F13 a required human-recipient field missing from the card opens no receiving task, tool or model request', async () => {
  const graph = structuredClone(example)
  graph.nodes = graph.nodes.filter((n) => ['brief','handoff'].includes(n.nodeId))
  const receiver=graph.nodes.find(n=>n.nodeId==='handoff')!
  const selector=receiver.scopedInputs!.selectors[0]
  Object.assign(selector,{sourceStageKey:'brief',sourcePortId:'out-json',path:'proposal',as:'text',
    consumer:{kind:'human',nodeId:'handoff',targetPortId:'in-json'}})
  graph.edges=[{from:{nodeId:'brief',portId:'out-json'},to:{nodeId:'handoff',portId:'in-json'}}]
  const f=await mount(graph)
  const pending=await f.start()
  expect(pending.task.state).toBe('waiting')
  submit(f,'brief',{kind:'json',data:{privateNote:'unshared'}})
  const response=await f.advance(pending.task).then(r=>r.task.code, (err:{code:string})=>err.code)
  expect(response).toBe('AGENT_EFFECTIVE_INPUT_BLOCKED')
  expect(f.requests).toHaveLength(0)
  expect(f.observed.filter(c=>c.grant.command.targetNodeId===shapeId('handoff'))).toHaveLength(0)
  expect(f.card(shapeId('handoff')).meta.humanTask).toBeUndefined()
  expect(f.card(shapeId('handoff')).meta.humanTaskView).toBeUndefined()
})
