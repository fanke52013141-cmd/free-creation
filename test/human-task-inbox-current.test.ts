import { expect, it } from 'vitest'
import {
  currentHumanInbox,
  deriveHumanInbox,
  humanInboxFromOverview,
  mergeHumanInbox
} from '../src/shared/agent-flow/human-inbox'
import { flowProgress, type FlowStep } from '../src/renderer/src/canvas/flow-overview-model'
import { compileFlowGraph } from '../src/shared/agent-flow/flow-graph-compiler'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'

const graph = FlowGraphSchema.parse({
  schemaVersion: 1,
  graphId: 'qa',
  name: 'test',
  goal: 'human navigation',
  entry: 'writer',
  exits: ['yes', 'no'],
  nodes: ['writer', 'yes', 'no'].map((nodeId) => ({
    kind: 'human-task',
    nodeId,
    title: nodeId,
    participation: 'human',
    goal: 'fill',
    completion: 'submit',
    humanOutputType: 'text'
  })),
  edges: ['yes', 'no'].map((to) => ({
    from: { nodeId: 'writer', portId: 'out-text' },
    to: { nodeId: to, portId: 'in-text' },
    ...(to === 'yes'
      ? {
          condition: [
            { kind: 'output-field', stageKey: 'writer', path: 'text', op: 'equals', value: 'ok' }
          ]
        }
      : { otherwise: true })
  }))
})
const compiled = compileFlowGraph(graph)

it('C: only the dispatched branch is actionable; undeclared standalone cards remain usable', () => {
  const id = compiled.coordinatorNodeId
  for (const active of [null, 'shape:writer', 'shape:yes', null]) {
    const state = active ? 'waiting' : 'completed'
    const shapes = compiled.nodes.map((node) => ({
      id: node.id,
      props: { nodeType: node.type, title: node.title, config: node.config },
      meta:
        node.id === id
          ? {
              agentTask: JSON.stringify({
                state,
                waitReason: 'human',
                children: active ? [{ nodeId: active, taskId: 't', state: 'waiting' }] : []
              })
            }
          : {}
    }))
    const extra = humanInboxFromOverview(
      { state, nodeId: id },
      active ? [{ kind: 'human-task', nodeId: active, title: active, needsYou: true }] : []
    )
    expect(mergeHumanInbox(deriveHumanInbox(shapes), extra).map((row) => row.nodeId)).toEqual(
      active ? [active] : []
    )
  }
  expect(deriveHumanInbox([{ id: 'free', props: { nodeType: 'human-task' } }])).toHaveLength(1)
})
it('C: inapplicable branches do not prevent 100% or miscount skipped work as completed', () => {
  const steps = ['completed', 'review-passed', 'skipped'].map((state) => ({ state }) as FlowStep)
  expect(flowProgress(steps)).toEqual({ done: 2, total: 2, percent: 100 })
  expect(flowProgress([...steps, { state: 'waiting-human' } as FlowStep])).toEqual({
    done: 2,
    total: 3,
    percent: 67
  })
})
it('C: a terminal or paused parent cannot advertise the previous child wait as a current decision', () => {
  const stale = [{ kind: 'human-task', nodeId: 'writer', title: 'write', needsYou: true }]
  for (const state of ['cancelled', 'failed', 'completed', 'blocked'])
    expect(humanInboxFromOverview({ nodeId: 'run', state }, stale)).toEqual([])
  expect(humanInboxFromOverview({ nodeId: 'run', state: 'waiting', paused: true }, stale)).toEqual(
    []
  )
})
it('does not ask for a second submission after a current draft has been formally submitted', () => {
  const id = compiled.coordinatorNodeId
  const nodeId = 'shape:writer'
  const binding = {
    runId: 'parent',
    taskId: 'child',
    waitRevision: 1,
    inputPlanHash: 'sha256:' + 'a'.repeat(64)
  }
  const shapes = compiled.nodes.map((node) => ({
    id: node.id,
    props: { nodeType: node.type, title: node.title, config: node.config },
    meta:
      node.id === nodeId
        ? {
            humanTask: JSON.stringify({
              schemaVersion: 1,
              nodeId,
              scope: 'child',
              revision: 1,
              status: 'pending',
              binding
            }),
            humanTaskPending: JSON.stringify({
              submissionId: 'approved',
              expectedRevision: 1,
              value: { kind: 'text', text: 'saved' },
              binding
            })
          }
        : {}
  }))
  const fromRun = humanInboxFromOverview(
    {
      state: 'waiting',
      taskId: 'parent',
      nodeId: id,
      children: [{ nodeId, taskId: 'child', state: 'waiting' }]
    },
    [{ kind: 'human-task', nodeId, title: nodeId, needsYou: true }]
  )
  expect(currentHumanInbox(shapes, fromRun)).toMatchObject([{ kind: 'coordinator', nodeId: id }])
  const later = humanInboxFromOverview(
    {
      state: 'waiting',
      taskId: 'later',
      nodeId: id,
      children: [{ nodeId, taskId: 'child', state: 'waiting' }]
    },
    [{ kind: 'human-task', nodeId, title: nodeId, needsYou: true }]
  )
  expect(currentHumanInbox(shapes, later)).toMatchObject([{ kind: 'human-task', nodeId }])
})
