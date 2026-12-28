import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DiagnosticsEventInput } from '@shared/observability'
import { IPC } from '../../src/shared/contracts'
import { setGatewayEventSink } from '../../src/main/diagnostics/gateway-events'
import { registerWorkspaceStateIpc } from '../../src/main/ipc/workspace-state.ipc'

type Handler = (...args: unknown[]) => unknown
const state = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  save: vi.fn()
}))
vi.mock('../../src/main/security/license/business-ipc', () => ({
  ipcMain: { handle: (key: string, handler: Handler) => state.handlers.set(key, handler) }
}))
vi.mock('../../src/main/store/canvas-restore.repo', () => ({ createCanvasRestoreService: () => ({}) }))
vi.mock('../../src/main/store/workspace-state.repo', () => ({
  listWorkflowTemplates: () => [{ name: 'PRIVATE_TITLE' }],
  saveWorkflowTemplate: state.save,
  deleteWorkflowTemplate: () => true
}))

const events: DiagnosticsEventInput[] = []
beforeEach(() => {
  events.length = 0
  state.save.mockReturnValue({ id: 'flow-1', name: 'PRIVATE_TITLE' })
  registerWorkspaceStateIpc()
  setGatewayEventSink({ emit(event) { if (event) events.push(event) } })
})
afterEach(() => setGatewayEventSink(null))

it.each(['listTemplates', 'saveTemplate', 'deleteTemplate'] as const)('pairs %s without content', operation => {
  const input = operation === 'deleteTemplate' ? 'flow-1' : { name: 'PRIVATE_TITLE', nodes: ['PRIVATE_TEXT'] }
  expect(state.handlers.get(IPC.workspace[operation])!({}, input)).toMatchObject({ ok: true })
  expect(events.map(item => item.event)).toEqual(['workspace.template.storage.started', 'workspace.template.storage.completed'])
  expect(events[0].traceId).toBeTruthy()
  expect(events[1].traceId).toBe(events[0].traceId)
  expect(JSON.stringify(events)).not.toContain('PRIVATE_')
})

it('reports storage failure without raw exception and tolerates a failed diagnostic sink', () => {
  const save = state.handlers.get(IPC.workspace.saveTemplate)!
  state.save.mockImplementationOnce(() => { throw new Error('PRIVATE_ERROR') })
  expect(save({}, {})).toMatchObject({ ok: false })
  expect(events.map(item => item.event)).toEqual(['workspace.template.storage.started', 'workspace.template.storage.failed'])
  expect(JSON.stringify(events)).not.toContain('PRIVATE_')
  setGatewayEventSink({ emit() { throw new Error('offline') } })
  expect(save({}, {})).toMatchObject({ ok: true, data: { id: 'flow-1' } })
})
