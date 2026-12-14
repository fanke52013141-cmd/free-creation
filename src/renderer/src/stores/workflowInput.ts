import { create } from 'zustand'
import type { WorkflowInput } from '@shared/agent-access/run-ops'
import type {
  RequestWorkflowInput,
  RequestWorkflowInputs,
  WorkflowInputOptions
} from '../engine/workflow-inputs'

type InputRequest = Parameters<RequestWorkflowInput>[0]
type InputValue = WorkflowInput['value']
export type Pending = InputRequest & { id: string; finish: (value: InputValue | null) => void }
export const usePendingInput = create<{ request: Pending | null }>(() => ({ request: null }))

type InputsRequest = Parameters<RequestWorkflowInputs>[0]
export type PendingInputs = InputsRequest & {
  id: string
  finish: (values: readonly WorkflowInput[] | null) => void
}
export const usePendingInputs = create<{ request: PendingInputs | null }>(() => ({ request: null }))

// Both modal variants share one FIFO. A queued cancellation must not dismiss its predecessor.
type Prompt = Pending | PendingInputs
const queue: Prompt[] = []
function showNext(): void {
  const next = queue[0]
  usePendingInput.setState({ request: next && 'port' in next ? next : null })
  usePendingInputs.setState({ request: next && 'gaps' in next ? next : null })
}

function enqueue<T>(pending: Prompt, resolve: (value: T | null) => void): void {
  let unsubscribe = (): void => undefined
  const finish = (value: T | null): void => {
    const index = queue.indexOf(pending)
    if (index === -1 || (index !== 0 && value !== null)) return
    queue.splice(index, 1)
    unsubscribe()
    if (index === 0) showNext()
    resolve(value)
  }
  // The concrete wrapper below keeps the two typed user responses separate.
  Object.assign(pending, { finish })
  queue.push(pending)
  unsubscribe = pending.onCancel(() => finish(null))
  if (!queue.includes(pending)) unsubscribe()
  else if (queue[0] === pending) showNext()
}

export function dismissWorkflowInputs(projectId: string): void {
  for (const prompt of [...queue]) if (prompt.projectId === projectId) prompt.finish(null)
}

export const requestWorkflowInput: RequestWorkflowInput = (request) =>
  new Promise((resolve) => {
    enqueue<InputValue>({ ...request, id: crypto.randomUUID(), finish: () => {} }, resolve)
  })

export const requestWorkflowInputs: RequestWorkflowInputs = (request) =>
  new Promise((resolve) => {
    enqueue<readonly WorkflowInput[]>(
      { ...request, id: crypto.randomUUID(), finish: () => {} },
      resolve
    )
  })

/** GUI 运行统一补输入选项：汇总表单优先，单端口兜底。Agent/CLI/组合内部路径不使用。 */
export const guiWorkflowInputOptions: WorkflowInputOptions = {
  requestInput: requestWorkflowInput,
  requestInputs: requestWorkflowInputs
}
