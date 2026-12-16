import { createHash } from 'node:crypto'
import { humanTaskInputBindingPayload } from '../../../src/shared/agent-flow/human-task-submission'
import { humanTaskWaitView } from '../../../src/shared/agent-flow/human-task-view'
import { HumanTaskInstanceSchema } from '../../../src/shared/agent-flow/node-contracts'

/** Synthetic display states still need a real owner, assignment and frozen view. */
export function overviewOwnedWait(runId: string, nodeId: string, roleId: string, name: string) {
  const taskId = 'fixture-' + roleId
  const inputPlanHash =
    'sha256:' +
    createHash('sha256')
      .update(humanTaskInputBindingPayload({ runId, taskId, targetNodeId: nodeId, inputs: [] }))
      .digest('hex')
  const binding = { runId, taskId, waitRevision: 1, inputPlanHash }
  const instance = HumanTaskInstanceSchema.parse({
    schemaVersion: 1,
    nodeId,
    scope: taskId,
    revision: 1,
    status: 'pending',
    binding
  })
  const humanTaskView = humanTaskWaitView(nodeId, binding, new Map())
  const title = name + ' task'
  return {
    role: { roleId, name },
    node: { nodeId, title, kind: 'human-task', participation: 'human', humanRole: roleId },
    child: {
      nodeId,
      taskId,
      state: 'waiting',
      goal: title,
      outputs: [],
      humanTaskWaitRevision: binding.waitRevision,
      humanTaskInputs: [],
      humanTaskViewHash: 'sha256:' + createHash('sha256').update(humanTaskView).digest('hex')
    },
    card: {
      id: nodeId,
      type: 'node-card',
      props: {
        nodeType: 'human-task',
        title,
        config: JSON.stringify({ schemaVersion: 1, outputType: 'text', humanRole: roleId })
      },
      meta: { humanTask: JSON.stringify(instance), humanTaskView }
    }
  }
}
