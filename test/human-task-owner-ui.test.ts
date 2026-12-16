import { afterEach, expect, it, vi } from 'vitest'
import type { Editor, TLShapeId } from 'tldraw'
import { prepareHumanTaskAction } from '../src/renderer/src/canvas/human-task-action'
import { pendingHumanDelivery } from '../src/renderer/src/canvas/human-delivery'
import { humanTaskWaitView } from '../src/shared/agent-flow/human-task-view'
import type { HumanTaskInstance } from '../src/shared/agent-flow/node-contracts'

afterEach(() => vi.unstubAllGlobals())

const assigned: HumanTaskInstance = {
  schemaVersion: 1,
  nodeId: 'shape:human',
  revision: 3,
  scope: 'child',
  status: 'pending',
  binding: {
    runId: 'r',
    taskId: 'child',
    waitRevision: 3,
    inputPlanHash: 'sha256:' + 'a'.repeat(64)
  }
}
const value = { kind: 'text' as const, text: 'proposal' }
function harness(observed: HumanTaskInstance | null = assigned, managed = true) {
  const shape = {
    id: 'shape:human' as TLShapeId,
    type: 'node-card',
    props: { nodeType: 'human-task', config: '{"schemaVersion":1}' },
    meta: {
      humanTask: observed ? JSON.stringify(observed) : '',
      humanTaskPending: '',
      humanTaskView: observed?.binding
        ? humanTaskWaitView(observed.nodeId, observed.binding, new Map())
        : ''
    }
  }
  const owner = {
    id: 'shape:owner',
    type: 'node-card',
    props: {
      nodeType: 'agent',
      config: JSON.stringify({
        role: 'coordinator',
        graph: { nodes: [{ nodeId: shape.id, kind: 'human-task' }] }
      })
    }
  }
  const editor = {
    getShape: () => shape,
    getCurrentPageShapes: () => (managed ? [owner, shape] : [shape])
  } as unknown as Editor
  const overview = {
    nodeId: owner.id,
    taskId: 'r',
    state: 'waiting',
    children: [{ nodeId: shape.id, taskId: 'child', state: 'waiting' }]
  }
  const read = vi.fn(async () => ({ ok: true, data: { projectId: 'p', overview } }))
  vi.stubGlobal('window', { api: { flowRunOverview: read } })
  const submit = () =>
    prepareHumanTaskAction({
      editor,
      projectId: 'p',
      ownerId: managed ? owner.id : undefined,
      shapeId: shape.id,
      value,
      observed
    })
  return { submit, shape, read, overview }
}
it('controlled early actions save drafts only; an independent card still submits immediately', async () => {
  const draft = harness(null)
  expect(await draft.submit()).toEqual({
    ok: true,
    kind: 'draft',
    meta: { humanTaskDraft: JSON.stringify({ value }) }
  })
  expect(draft.read).not.toHaveBeenCalled()
  const free = harness(null, false)
  expect(await free.submit()).toMatchObject({ ok: true, kind: 'pending' })
  expect(free.read).not.toHaveBeenCalled()
})
it('checks current parent and task live; locked receipt disappears when the input plan changes', async () => {
  const f = harness()
  const action = await f.submit()
  expect(action).toMatchObject({ ok: true, kind: 'pending' })
  if (!action.ok) throw new Error('pending')
  Object.assign(f.shape.meta, action.meta)
  expect(pendingHumanDelivery(f.shape.meta, 3)).toMatchObject({ binding: assigned.binding, value })
  expect(await f.submit()).toMatchObject({ ok: true, kind: 'replay' })
  f.shape.meta.humanTask = JSON.stringify({
    ...assigned,
    binding: { ...assigned.binding, inputPlanHash: 'sha256:' + 'b'.repeat(64) }
  })
  expect(pendingHumanDelivery(f.shape.meta, 3)).toBeNull()
  expect(await f.submit()).toMatchObject({ ok: false })
})
it.each(['cancelled', 'completed', 'failed', 'blocked'])(
  'does not submit to a %s parent',
  async (state) => {
    const f = harness()
    f.overview.state = state
    expect(await f.submit()).toMatchObject({ ok: false })
  }
)
it('blocks stale wait after an asynchronous picker and does not issue a result on IPC failure', async () => {
  const f = harness()
  f.overview.children[0].taskId = 'later'
  expect(await f.submit()).toMatchObject({ ok: false })
  f.read.mockRejectedValueOnce(new Error('IPC'))
  expect(await f.submit()).toMatchObject({ ok: false })
  expect(f.shape.meta.humanTaskPending).toBe('')
})

it.each(['', '{', '{}', JSON.stringify({ nodeId: 'other', entries: [] })])(
  'a missing or damaged local package cannot write a card submission: %s',
  async (raw) => {
    const f = harness()
    f.shape.meta.humanTaskView = raw
    expect(await f.submit()).toMatchObject({ ok: false })
    expect(f.shape.meta.humanTaskPending).toBe('')
    expect(f.read).not.toHaveBeenCalled()
  }
)
it('a package changed during the live owner check cannot be submitted by the card', async () => {
  const f = harness()
  const decision = f.submit()
  f.shape.meta.humanTaskView = ''
  expect(await decision).toMatchObject({ ok: false })
  expect(f.read).toHaveBeenCalledOnce()
  expect(f.shape.meta.humanTaskPending).toBe('')
})
