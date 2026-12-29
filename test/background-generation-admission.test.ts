// @vitest-environment jsdom
// Real renderer scheduler, run entry, authorization/inputs and cancellation. Only the IPC boundary is a fixture.
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { runNodeManually } from '@renderer/engine/executor'
import { canLeaveImageTask as canLeave } from '@renderer/engine/background-image-runs'
import {
  acquireNodeResource,
  setResourceLimit,
  useResourceQueue
} from '@renderer/engine/resource-queue'
import { useEditorStore } from '@renderer/stores/editor'
import {
  buildFlowEditor,
  fullModelCatalogApi,
  installWindowApi,
  stubProviders,
  type FlowNodeInit
} from './helpers/flowHarness'
import { registerAllNodeTypes } from './helpers/registerNodes'

beforeAll(registerAllNodeTypes)
afterEach(() => {
  useEditorStore.getState().setEditor(null)
  setResourceLimit('provider', 2)
})

const cases: Array<{ name: string; node: FlowNodeInit; wired?: boolean; transferable: boolean }> = [
  { name: 'image', node: { id: 'n', nodeType: 'image-gen', text: 'draw' }, transferable: true },
  { name: 'video', node: { id: 'n', nodeType: 'video', text: 'pan right' }, transferable: true },
  { name: 'speech', node: { id: 'n', nodeType: 'speech', text: 'read' }, transferable: true },
  {
    name: 'wired AI processing',
    node: { id: 'n', nodeType: 'ai-process' },
    wired: true,
    transferable: true
  },
  {
    name: 'empty AI input with pending form',
    node: { id: 'n', nodeType: 'ai-process' },
    transferable: false
  },
  {
    name: 'pending user image prompt',
    node: { id: 'n', nodeType: 'image-gen' },
    transferable: false
  },
  {
    name: 'chat final user turn',
    node: {
      id: 'n',
      nodeType: 'chat',
      text: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] })
    },
    transferable: true
  },
  {
    name: 'interactive Pi grants',
    node: {
      id: 'n',
      nodeType: 'chat',
      text: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
      config: { piCapabilities: { skills: [], tools: [], autoInstall: true } }
    },
    transferable: false
  }
]

it.each(cases)(
  'queues $name under its origin, never dispatches on navigation admission/cancel',
  async ({ node, wired, transferable }) => {
    const { editor } = buildFlowEditor(
      wired ? [{ id: 'text', nodeType: 'text', text: 'upstream' }, node] : [node],
      wired ? [{ from: 'text', fromPort: 'out-text', to: 'n', toPort: 'in-text' }] : []
    )
    useEditorStore.getState().setEditor(editor)
    setResourceLimit('provider', 1)
    const release = await acquireNodeResource({
      projectId: 'B',
      nodeId: 'n',
      label: 'other project',
      resource: 'provider',
      cancel: () => {}
    })
    const gate = vi.fn(async () => ({ ok: true, data: null }))
    const dispatch = vi.fn(async () => {
      throw new Error('an occupied slot must not submit')
    })
    const cleanup = installWindowApi({
      ...fullModelCatalogApi(),
      checkFlowNodeAvailability: gate,
      gateway: {
        imageGenerate: dispatch,
        chatStart: dispatch,
        videoSubmit: dispatch,
        audioGenerate: dispatch
      }
    })
    const ask = vi.fn(async () => null)
    const run = runNodeManually(
      editor,
      'A',
      stubProviders(),
      'n' as never,
      undefined,
      undefined,
      undefined,
      { requestInputs: ask }
    )
    try {
      await vi.waitFor(() =>
        expect(useResourceQueue.getState().tasks.find((t) => t.projectId === 'A')?.status).toBe(
          'queued'
        )
      )
      if (transferable)
        await vi.waitFor(() => expect(canLeave('A', 'n')).toBe(true), { timeout: 450 })
      else expect(canLeave('A', 'n')).toBe(false)
      expect(canLeave('B', 'n')).toBe(false)
      expect(ask).not.toHaveBeenCalled()
    } finally {
      useResourceQueue
        .getState()
        .tasks.find((t) => t.projectId === 'A')
        ?.cancel()
      release?.()
      await run
      cleanup()
    }
    expect(dispatch).not.toHaveBeenCalled()
    expect(canLeave('A', 'n')).toBe(false)
    expect(useResourceQueue.getState().tasks).toHaveLength(0)
  }
)

it.each(['FLOW_CONTROL_OCCUPIED', 'FLOW_NODE_MISSING'] as const)(
  'rechecks the original node immediately before dispatch after reserve: %s', async (code) => {
  const { editor } = buildFlowEditor([{ id: 'n', nodeType: 'video', text: 'pan' }])
  useEditorStore.getState().setEditor(editor)
  setResourceLimit('provider', 1)
  const release = await acquireNodeResource({
    projectId: 'B',
    nodeId: 'hold',
    label: 'hold',
    resource: 'provider',
    cancel: () => {}
  })
  const checks: Array<{
    projectId: string
    nodeId: string
    queuedRun?: { runId: string; phase: string }
  }> = []
  const dispatch = vi.fn(async () => {
    throw new Error('must not submit')
  })
  const cleanup = installWindowApi({
    ...fullModelCatalogApi(),
    gateway: { videoSubmit: dispatch },
    checkFlowNodeAvailability: async (input: (typeof checks)[number]) => {
      checks.push(input)
      return input.queuedRun?.phase === 'reserve'
        ? { ok: true, data: null }
        : { ok: false, error: { code, message: 'not available' } }
    }
  })
  const run = runNodeManually(editor, 'A', stubProviders(), 'n' as never)
  try {
    await vi.waitFor(() => expect(canLeave('A', 'n')).toBe(true))
    release?.()
    const result = await run
    expect(result).toMatchObject({ status: 'skipped' })
    if (code === 'FLOW_CONTROL_OCCUPIED')
      expect(result.reason).toContain('主 Agent')
    expect(checks.map((check) => [check.projectId, check.nodeId, check.queuedRun?.phase])).toEqual([
      ['A', 'n', 'reserve'],
      ['A', 'n', 'admit']
    ])
    expect(checks[1].queuedRun?.runId).toBe(checks[0].queuedRun?.runId)
    expect(dispatch).not.toHaveBeenCalled()
  } finally {
    release?.()
    cleanup()
  }
})
