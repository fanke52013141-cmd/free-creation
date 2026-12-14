// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Editor, TLShapeId } from 'tldraw'
import {
  activeChatConversation,
  mergeChatReply,
  parseChat,
  selectChatConversation,
  serializeChat,
  updateActiveChatConversation,
  withoutChatAttachments
} from '@shared/engine/chat-data'
import {
  desktopOwner,
  registerDesktopTask,
  cancelDesktopTask
} from '@renderer/canvas/desktop-routing'
import { watchCanvasActivity, installNodeRemoval } from '@renderer/canvas/canvas-lifecycle'
import { mergeUnsavedLocalRecords } from '@renderer/canvas/external-reload'
import { extractSnapshotMediaIds } from '@renderer/canvas/snapshot-restore'
import { subscribeChat } from '@renderer/canvas/chat-session'
import { useEngineStore } from '@renderer/engine/store'
import { nodeLifetime } from '@renderer/engine/node-lifetime'
import { useAppStore } from '@renderer/stores/app'
import { useGatewayStore } from '@renderer/stores/gateway'
import { useMediaStore } from '@renderer/stores/media'
import { ownsSnapshot, useHistorySnapshots } from '@renderer/stores/history-snapshots'
import { useSaveCoordinator, waitForCanvasCommit } from '@renderer/stores/save-coordinator'
import {
  dismissWorkflowInputs,
  requestWorkflowInput,
  requestWorkflowInputs,
  usePendingInput,
  usePendingInputs
} from '@renderer/stores/workflowInput'
import {
  acquireNodeResource,
  hasNodeTask,
  setResourceLimit,
  withReleasedSlot,
  useResourceQueue
} from '@renderer/engine/resource-queue'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { resolve, promise }
}

function mockApi(data: unknown): void {
  ;(window as unknown as { api: unknown }).api = data
}

function open(id: string): void {
  useAppStore.getState().openProject({ id, name: id, graphVersion: 0, createdAt: 1, updatedAt: 1 })
}

afterEach(() => {
  useAppStore.getState().setHome()
  useSaveCoordinator.setState({ deps: null, inFlight: false })
  useSaveCoordinator.getState().reset(0)
  dismissWorkflowInputs('P')
  useEngineStore.getState().endRun()
  setResourceLimit('provider', 2)
  vi.restoreAllMocks()
})

describe('desktop identities and project lifetime', () => {
  it('C01/C12: only one handler owns resume; task cancellation cannot target another run or project', () => {
    expect(desktopOwner('resume-composite-canvas')).toBe('app')
    expect(desktopOwner('execute-nodes')).toBe('canvas')
    const a = registerDesktopTask('P', 'same')!
    const b = registerDesktopTask('Q', 'same')!
    const c = registerDesktopTask('P', 'other')!
    expect(registerDesktopTask('P', 'same')).toBeNull()
    expect(cancelDesktopTask('P', 'missing')).toBe(false)
    expect(cancelDesktopTask('P', 'same')).toBe(true)
    expect([a.signal.aborted, b.signal.aborted, c.signal.aborted]).toEqual([true, false, false])
    c.committing()
    expect(cancelDesktopTask('P', 'other')).toBe(false)
    a.finish()
    const next = registerDesktopTask('P', 'same')!
    a.finish()
    expect(cancelDesktopTask('P', 'same')).toBe(true)
    next.finish()
    b.finish()
    c.finish()
    expect(cancelDesktopTask('P', 'same')).toBe(false)
  })

  it('C02: detaching a running editor does not report completion; B receives no A errors', () => {
    const report = vi.fn()
    mockApi({ reportLocalAgentTask: report })
    const detach = watchCanvasActivity('P')
    useEngineStore.getState().beginRun(1)
    detach()
    expect(report.mock.calls.at(-1)?.[0].status).toBe('running')
    useEngineStore.getState().addError('a', 'failed', { nodeId: 'old' })
    useEngineStore.getState().endRun()
    expect(report.mock.calls.at(-1)?.[0].status).toBe('completed')
    const detachOther = watchCanvasActivity('Q')
    expect(useEngineStore.getState()).toMatchObject({ phase: 'idle', errors: [], total: 0 })
    detachOther()
  })

  it('B03: distinguish failed reads from an empty list and discard stale failures', async () => {
    const slow = deferred<unknown>()
    const listMedia = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('bridge disconnected')
      })
      .mockRejectedValueOnce(new Error('read failed'))
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce({ ok: true, data: [] })
    mockApi({ listMedia })
    open('A')
    const { refresh } = useMediaStore.getState()
    for (let i = 0; i < 2; i++) {
      await refresh('A')
      expect(useMediaStore.getState()).toMatchObject({ loaded: false, loadFailed: true })
    }
    const stale = refresh('A')
    await refresh('A')
    slow.resolve({ ok: false })
    await stale
    expect(useMediaStore.getState()).toMatchObject({ loaded: true, loadFailed: false, assets: [] })
  })

  it('C08/C09: delayed A cannot overwrite B or become eligible for delete and restore', async () => {
    const aRead = deferred<unknown>()
    const aHistory = deferred<unknown>()
    const deleteMedia = vi.fn(async () => ({ ok: true, data: true }))
    mockApi({
      listMedia: (id: string) =>
        id === 'A' ? aRead.promise : { ok: true, data: [{ id: 'B-file' }] },
      deleteMedia,
      workspace: {
        listSnapshots: (id: string) =>
          id === 'A' ? aHistory.promise : { ok: true, data: [{ id: 'B-snapshot' }] }
      }
    })
    open('A')
    const first = [useMediaStore.getState().load('A'), useHistorySnapshots.getState().load('A')]
    open('B')
    await Promise.all([
      useMediaStore.getState().load('B'),
      useHistorySnapshots.getState().load('B')
    ])
    aRead.resolve({ ok: true, data: [{ id: 'A-file' }] })
    aHistory.resolve({ ok: true, data: [{ id: 'A-snapshot' }] })
    await Promise.all(first)
    expect(useMediaStore.getState().assets).toEqual([{ id: 'B-file' }])
    expect(useHistorySnapshots.getState().snapshots).toEqual([{ id: 'B-snapshot' }])
    const owned = useHistorySnapshots.getState().snapshots[0]
    expect(ownsSnapshot('B', owned)).toBe(true)
    expect(ownsSnapshot('B', { ...owned })).toBe(false)
    expect(await useMediaStore.getState().remove('B', 'A-file')).toBe(false)
    expect(await useMediaStore.getState().remove('A', 'A-file')).toBe(false)
    expect(deleteMedia).not.toHaveBeenCalled()
    expect(await useMediaStore.getState().remove('B', 'B-file')).toBe(true)
    expect(deleteMedia).toHaveBeenCalledWith('B-file', 'B')
    open('A')
    expect(ownsSnapshot('B', owned)).toBe(false)
    expect(useHistorySnapshots.getState().snapshots).toEqual([])
  })

  it.each([false, true])(
    'C20: reverse responses from explicit model refresh cannot replace newer providers (loaded: %s)',
    async (loaded) => {
      const delayed = deferred<unknown>()
      const list = vi
        .fn()
        .mockReturnValueOnce(delayed.promise)
        .mockResolvedValueOnce({
          ok: true,
          data: [{ id: 'new' }]
        })
      mockApi({
        gateway: { listProviders: list },
        models: {
          listBindings: vi
            .fn()
            .mockResolvedValueOnce({ ok: true, data: ['new'] })
            .mockResolvedValueOnce({ ok: true, data: ['old'] })
        }
      })
      useGatewayStore.setState({ loaded })
      const first = useGatewayStore.getState().load()
      if (!loaded) expect(useGatewayStore.getState().load()).toBe(first)
      await useGatewayStore.getState().load(true)
      delayed.resolve({ ok: true, data: [{ id: 'old' }] })
      await first
      expect(useGatewayStore.getState()).toMatchObject({
        providers: [{ id: 'new' }],
        modelBindings: ['new']
      })
    }
  )
})

describe('save ownership', () => {
  it('C05/C06: a clean B or a new revision of A cannot acknowledge the old request', async () => {
    for (const next of ['B', 'A']) {
      const pending = deferred<{ graphVersion: number }>()
      const store = useSaveCoordinator.getState()
      const deps = {
        projectId: 'A',
        save: () => pending.promise,
        onFailure: vi.fn(),
        onConflict: vi.fn(),
        hasUncommittedDocument: () => true
      }
      store.bind(deps)
      store.reset(1)
      const handshake = waitForCanvasCommit('A')
      store.bind({ ...deps, projectId: next, hasUncommittedDocument: () => false })
      store.reset(21)
      pending.resolve({ graphVersion: 2 })
      await expect(handshake).rejects.toThrow('未确认')
      await waitForCanvasCommit(next)
      expect(useSaveCoordinator.getState()).toMatchObject({
        persistedVersion: 21,
        dirtyVersion: 21,
        phase: 'saved'
      })
    }
  })

  it('C06/C11: no dirty state means no version bump; paused never writes; invalid receipt fails', async () => {
    const save = vi.fn(async () => ({ graphVersion: Number.NaN }))
    const store = useSaveCoordinator.getState()
    store.bind({
      projectId: 'A',
      hasUncommittedDocument: () => false,
      save,
      onFailure: vi.fn(),
      onConflict: vi.fn()
    })
    store.reset(3)
    await waitForCanvasCommit('A')
    await waitForCanvasCommit('A')
    store.setPaused(true)
    store.markDirty()
    await expect(waitForCanvasCommit('A')).rejects.toThrow()
    await store.flush()
    expect(save).not.toHaveBeenCalled()
    store.setPaused(false)
    await expect(waitForCanvasCommit('A')).rejects.toThrow()
    expect(useSaveCoordinator.getState().persistedVersion).toBe(3)
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('C10: three-way reload honours independent edits, local and remote deletion, and flags same-record conflicts', () => {
    const base = { store: { 'shape:a': 'a', 'shape:b': 'b', 'shape:c': 'c', 'shape:d': 'd' } }
    const local = {
      store: { 'shape:b': 'b', 'shape:c': 'local', 'shape:d': 'local', 'shape:e': 'new' }
    }
    const disk = {
      store: { 'shape:a': 'a', 'shape:c': 'c', 'shape:d': 'disk', 'shape:f': 'remote' }
    }
    const summary = { changed: 0, conflicts: 0 }
    expect(mergeUnsavedLocalRecords(disk, local, base, summary).store).toEqual({
      'shape:c': 'local',
      'shape:d': 'disk',
      'shape:e': 'new',
      'shape:f': 'remote'
    })
    expect(summary).toEqual({ changed: 3, conflicts: 1 })
  })
})

describe('streaming, input and attachment isolation', () => {
  it('C13: streaming A updates only A, preserves B selection and edits, and rejects changed A', () => {
    const a = {
      id: 'A',
      title: 'A',
      createdAt: 1,
      updatedAt: 1,
      messages: [{ role: 'user', content: 'hi' }]
    }
    const b = { ...a, id: 'B', title: 'B' }
    const initial = JSON.stringify({
      messages: a.messages,
      conversations: [a, b],
      activeConversationId: 'A'
    })
    const base = parseChat(initial)
    const selectedB = updateActiveChatConversation(
      selectChatConversation(base, 'B'),
      [{ role: 'user', content: 'B edited' }],
      '',
      2
    )
    const chunk = (content: string, revision: number): string =>
      serializeChat(
        updateActiveChatConversation(
          base,
          [...base.messages, { role: 'assistant', content }],
          '',
          revision
        )
      )
    const one = mergeChatReply(serializeChat(selectedB), initial, chunk('a', 3))!
    const final = mergeChatReply(one, chunk('a', 3), chunk('answer', 4))!
    const current = parseChat(final)
    expect(activeChatConversation(current)).toMatchObject({
      id: 'B',
      messages: [{ content: 'B edited' }]
    })
    expect(selectChatConversation(current, 'A').messages.at(-1)?.content).toBe('answer')
    const editedA = updateActiveChatConversation(base, [{ role: 'user', content: 'other' }], '', 1)
    expect(mergeChatReply(serializeChat(editedA), initial, chunk('lost', 4))).toBeNull()
  })

  it('C18: all chat sessions participate in media preflight; cross-project templates omit attachments, not text', () => {
    const conversation = (id: string) => ({
      id,
      title: id,
      createdAt: 1,
      updatedAt: 1,
      messages: [
        {
          role: 'user',
          content: '{"mediaId":"not-an-asset"}',
          images: [{ mediaId: id, mime: 'image/png', mediaPath: 'projects/A/media/' + id + '.png' }]
        }
      ]
    })
    const a = conversation('a')
    const text = JSON.stringify({
      messages: a.messages,
      conversations: [a, conversation('b')],
      activeConversationId: 'a'
    })
    const snapshot = (value: string) => ({
      store: {
        node: { type: 'node-card', props: { nodeType: 'chat', text: value } }
      }
    })
    expect(extractSnapshotMediaIds(snapshot(text))).toEqual(['a', 'b'])
    const safe = withoutChatAttachments('chat', text)
    expect(extractSnapshotMediaIds(snapshot(safe))).toEqual([])
    expect(safe).not.toContain('projects/A')
    expect(safe).toContain('not-an-asset')
    expect(withoutChatAttachments('text', text)).toBe(text)
  })

  it('C14: three overlapping single/batch requests are FIFO; cancellation is local to its owner', async () => {
    const off = () => () => {}
    const one = requestWorkflowInputs({ projectId: 'P', gaps: [], onCancel: off })
    const first = usePendingInputs.getState().request!
    let cancel = (): void => {}
    const two = requestWorkflowInput({
      projectId: 'P',
      title: '2',
      port: { id: 't', name: 'T', type: 'text' } as never,
      onCancel: (cb) => {
        cancel = cb
        return () => {}
      }
    })
    const three = requestWorkflowInputs({ projectId: 'P', gaps: [], onCancel: off })
    cancel()
    await expect(two).resolves.toBeNull()
    expect(usePendingInputs.getState().request?.id).toBe(first.id)
    expect(usePendingInput.getState().request).toBeNull()
    first.finish([])
    const last = usePendingInputs.getState().request!
    expect(last.id).not.toBe(first.id)
    first.finish(null)
    last.finish([])
    await expect(Promise.all([one, three])).resolves.toEqual([[], []])
    expect(usePendingInputs.getState().request).toBeNull()
  })

  it('C14: a waiting prompt releases the only slot but retains the node; re-entry respects the limit', async () => {
    setResourceLimit('provider', 1)
    const take = (id: string) =>
      acquireNodeResource({
        projectId: 'P',
        nodeId: id,
        label: id,
        resource: 'provider',
        cancel: () => {}
      })
    const releaseA = await take('A')!
    const answer = deferred<string>()
    const waiting = withReleasedSlot('P', 'A', () => answer.promise)
    const releaseB = await take('B')!
    expect(hasNodeTask('P', 'A')).toBe(true)
    expect(take('A')).toBeNull()
    answer.resolve('supplied')
    await Promise.resolve()
    expect(useResourceQueue.getState().tasks.map((task) => task.status)).toEqual([
      'queued',
      'running'
    ])
    releaseB!()
    await expect(waiting).resolves.toBe('supplied')
    releaseA!()
    expect(useResourceQueue.getState().tasks).toHaveLength(0)
  })
})

describe('incremental ownership and card dependency index', () => {
  it('C03/C21: 100 deletions in a 600-card graph read 100 incident indexes, not 60,000 unrelated arrows', () => {
    type Handler = (record: { type: string; id: string; meta: object }) => void
    const before: Record<string, Handler> = {}
    const after: Record<string, Handler> = {}
    let complete = (): void => {}
    const page = Array.from({ length: 600 }, (_, i) => ({
      id: 'shape:' + i,
      type: 'node-card',
      meta: {}
    }))
    const arrows = Array.from({ length: 600 }, (_, i) => ({
      id: 'shape:arrow-' + i,
      type: 'arrow'
    }))
    const indexed = vi.fn(() => [])
    const bindings = vi.fn(() => [])
    const scan = vi.fn(() => [...page, ...arrows])
    const editor = {
      getBindingsToShape: indexed,
      getBindingsFromShape: bindings,
      getCurrentPageShapes: scan,
      getShape: () => undefined,
      sideEffects: {
        registerBeforeDeleteHandler: (kind: string, callback: Handler) => {
          before[kind] = callback
          return () => {}
        },
        registerAfterDeleteHandler: (kind: string, callback: Handler) => {
          after[kind] = callback
          return () => {}
        },
        registerOperationCompleteHandler: (callback: () => void) => {
          complete = callback
          return () => {}
        }
      }
    } as unknown as Editor
    const release = installNodeRemoval(editor, 'P', vi.fn())
    const original = nodeLifetime(editor, page[0].id)
    for (const node of page.slice(0, 100)) {
      before.shape(node)
      after.shape(node)
    }
    complete()
    expect(original()).toBe(false)
    expect(nodeLifetime(editor, page[0].id)()).toBe(true)
    expect(indexed).toHaveBeenCalledTimes(100)
    expect(scan).not.toHaveBeenCalled()
    expect(bindings).not.toHaveBeenCalled()
    release()
  })

  it('C21: 100 unrelated streaming writes produce zero notifications; self and direct source produce one each', () => {
    type Changes = { changes: { updated: Record<string, unknown>; added: object; removed: object } }
    let dispatch!: (changes: Changes) => void
    const editor = {
      getShape: () => ({}),
      getBindingsToShape: () => [{ fromId: 'shape:edge' }],
      getBindingsFromShape: () => [
        { id: 'binding:source', toId: 'shape:source', props: { terminal: 'start' } }
      ],
      store: {
        listen: (callback: typeof dispatch) => {
          dispatch = callback
          return () => {}
        }
      }
    } as unknown as Editor
    const notify = vi.fn()
    const stop = subscribeChat(editor, 'shape:chat' as TLShapeId, notify)
    const send = (id: string): void =>
      dispatch({ changes: { added: {}, removed: {}, updated: { [id]: [{}, {}] } } })
    for (let i = 0; i < 100; i++) send('shape:other')
    expect(notify).not.toHaveBeenCalled()
    send('shape:source')
    send('shape:chat')
    expect(notify).toHaveBeenCalledTimes(2)
    stop()
  })
})
