import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiagnosticsEventInput } from '@shared/observability'
import { IPC } from '../../src/shared/contracts'
import { setGatewayEventSink } from '../../src/main/diagnostics/gateway-events'
import { initDiagnosticsService } from '../../src/main/diagnostics/service'
import { memoryFsStore } from '../../src/main/diagnostics/fs-types'

const state = vi.hoisted(() => ({
  handlers: {} as Record<string, (...args: any[]) => any>,
  error: null as unknown,
  calls: 0
}))
vi.mock('electron', () => ({
  dialog: {},
  ipcMain: {
    handle: (key: string, handler: (...args: any[]) => any) => {
      state.handlers[key] = handler
    }
  }
}))
vi.mock('../../src/main/store/library-materialization.repo', () => ({
  materializeResource: vi.fn(),
  discardMaterialization: vi.fn()
}))
vi.mock('../../src/main/store/library.repo', () => ({
  setResourceFavorite: (id: string) => {
    state.calls++
    if (state.error) throw state.error
    return !id.startsWith('missing-')
  }
}))
vi.mock('../../src/main/store/db', () => ({ getDataDir: () => '/unused' }))
vi.mock('../../src/main/store/library-categories.repo', () => ({
  listCategories: vi.fn(),
  saveCategory: vi.fn()
}))
import { registerLibraryIpc } from '../../src/main/ipc/library.ipc'

const events: DiagnosticsEventInput[] = []
beforeEach(() => {
  state.error = null
  state.calls = 0
  state.handlers = {}
  events.length = 0
  setGatewayEventSink({
    emit: (event) => {
      if (event) events.push(event)
    }
  })
  registerLibraryIpc()
})
afterEach(() => setGatewayEventSink(null))

function invoke(input: unknown) {
  return state.handlers[IPC.library.setFavorite]({}, input)
}

describe('library favorite public IPC diagnostic lifecycle', () => {
  it('pairs favorite=true/false success with favorite flag and no private text', () => {
    for (const favorite of [true, false]) {
      events.length = 0
      expect(invoke({ resourceId: 'private-resource-id-001', favorite })).toEqual({
        ok: true,
        data: favorite
      })
      expect(events.map((event) => event.event)).toEqual([
        'library.favorite.started',
        'library.favorite.completed'
      ])
      expect(events[0].traceId).toBeTruthy()
      expect(events[1]).toMatchObject({
        traceId: events[0].traceId,
        spanId: events[0].spanId,
        status: 'success',
        attributes: { favorite }
      })
      expect(JSON.stringify(events)).not.toContain('private-resource-id')
    }
  })

  it('reports NOT_FOUND when repository reports no matching resource', () => {
    expect(invoke({ resourceId: 'missing-private-id', favorite: true })).toEqual({
      ok: false,
      error: { code: 'NOT_FOUND', message: '资源不存在或已删除' }
    })
    expect(state.calls).toBe(1)
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({
      event: 'library.favorite.failed',
      traceId: events[0].traceId,
      spanId: events[0].spanId,
      status: 'failed',
      attributes: { phase: 'repository', code: 'NOT_FOUND' }
    })
    expect(JSON.stringify(events)).not.toContain('missing-private-id')
  })

  it('rejects invalid input before repository with fixed message and single validate failed event', () => {
    expect(invoke({ resourceId: 'private-id', favorite: 'yes' })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' }
    })
    expect(state.calls).toBe(0)
    expect(events).toHaveLength(1)
    expect(events.map((e) => e.event)).toEqual(['library.favorite.failed'])
    expect(events[0]).toMatchObject({
      attributes: { phase: 'validate', code: 'INVALID_INPUT' }
    })
    expect(JSON.stringify(events)).not.toContain('private-id')
  })

  it('serializes repository failure with fixed safe code/message and no raw exception details', () => {
    state.error = new Error('private-title /private/db/path sk-private-secret')
    const result = invoke({ resourceId: 'private-id', favorite: true })
    expect(result).toEqual({
      ok: false,
      error: { code: 'UPDATE_FAILED', message: '资源收藏状态更新失败' }
    })
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({
      event: 'library.favorite.failed',
      status: 'failed',
      attributes: { phase: 'repository', code: 'UPDATE_FAILED' }
    })
    expect(JSON.stringify(events)).not.toMatch(
      /private-title|private\/db|sk-private-secret|private-id/
    )
  })

  it('keeps business results unchanged when logger throws', () => {
    setGatewayEventSink({
      emit: () => {
        throw new Error('sink-down')
      }
    })
    expect(invoke({ resourceId: 'r1', favorite: true }).ok).toBe(true)
    state.error = new Error('db locked')
    expect(invoke({ resourceId: 'r1', favorite: false }).ok).toBe(false)
    expect(state.calls).toBe(2)
  })

  it('persists registered favorite events to real diagnostics store without secret leakage', async () => {
    const store = memoryFsStore()
    const service = await initDiagnosticsService({ dataDir: '/data', store, disableTimers: true })
    setGatewayEventSink(service)
    invoke({ resourceId: 'private-secret-resource-id', favorite: true })
    await service.flushNow()
    const result = await service.query({ limit: 10 })
    expect(result.events.map((e) => e.event)).toEqual([
      'library.favorite.started',
      'library.favorite.completed'
    ])
    expect(result.events[0].traceId).toBe(result.events[1].traceId)
    expect([...store.files.values()].join('\n')).not.toContain('private-secret-resource-id')
  })
})
