// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Editor, TLShapeId } from 'tldraw'
import { closeDb, getDb } from '../src/main/store/db'
import { listMedia, saveBufferAsset, getMediaAbsPath } from '../src/main/store/media.repo'
import { createProject, openProject, saveProjectAsync } from '../src/main/store/projects.repo'
import { useAppStore } from '../src/renderer/src/stores/app'
import { useEditorStore } from '../src/renderer/src/stores/editor'
import { useSaveCoordinator } from '../src/renderer/src/stores/save-coordinator'
import * as background from '../src/renderer/src/engine/background-image-runs'

interface RecordStub { id: string; state: string }
type Doc = { store: Record<string, RecordStub> }
const fake = vi.hoisted(() => {
  class Store {
    doc: Doc = { store: {} }
    listeners = new Set<() => void>()
    getStoreSnapshot() { return this.doc }
    loadStoreSnapshot(doc: Doc) { this.doc = structuredClone(doc); this.changed() }
    listen(fn: () => void) { this.listeners.add(fn); return () => this.listeners.delete(fn) }
    put(records: RecordStub[]) {
      this.doc = { store: { ...this.doc.store, ...Object.fromEntries(records.map(r => [r.id, r])) } }
      this.changed()
    }
    remove(ids: string[]) {
      this.doc = { store: { ...this.doc.store } }
      for (const id of ids) delete this.doc.store[id]
      this.changed()
    }
    changed() { this.listeners.forEach(fn => fn()) }
  }
  class MockEditor {
    store: Store
    constructor(props: { store: Store }) { this.store = props.store }
    getShape(id: string) { return this.store.doc.store[id] }
    run(fn: () => void) { fn() }
    setCurrentPage() { /* fixture has one page */ }
    getCurrentPageId() { return 'page:x' }
    dispose() { this.store.listeners.clear() }
  }
  return { Store, MockEditor }
})
vi.mock('tldraw', () => ({
  Editor: fake.MockEditor, createTLStore: () => new fake.Store(), defaultBindingUtils: [], defaultTools: []
}))
vi.mock('../src/renderer/src/canvas/NodeCardShape', () => ({ NodeCardUtil: class {} }))
vi.mock('../src/renderer/src/canvas/CarrierArrowUtil', () => ({ CarrierArrowUtil: class {} }))
vi.mock('../src/renderer/src/canvas/BackdropShape', () => ({ BackdropShapeUtil: class {} }))
vi.mock('../src/renderer/src/canvas/graph', () => ({
  deriveGraph: (ed: InstanceType<typeof fake.MockEditor>) => ({
    nodes: Object.values(ed.store.doc.store), edges: [], groups: []
  })
}))

describe('background generation: real project persistence / SQLite reopen, simulated editor and provider', () => {
  const prev = process.env.CANVAS_DATA_DIR
  let dir: string
  let calls: string[]
  const asEditor = (ed: InstanceType<typeof fake.MockEditor>) => ed as unknown as Editor
  const rec = (id: string, state: string) => ({ id: 'shape:' + id, state })
  async function fixture(name: string) {
    const project = createProject(name)
    const editor = new fake.MockEditor({ store: new fake.Store() })
    editor.store.put([rec('work', 'running')])
    await saveProjectAsync({ id: project.id, expectedGraphVersion: 0, tldrawSnapshot: editor.store.doc })
    return { editor, project }
  }
  function track(project: ReturnType<typeof createProject>, ed: InstanceType<typeof fake.MockEditor>, node = 'work') {
    useAppStore.getState().openProject(project)
    const run = background.trackBackgroundImageRun(asEditor(ed), project.id, ('shape:' + node) as TLShapeId,
      { runId: 'r:' + node, traceId: 't' })
    run.ready()
    return { run, write: (state: string) =>
      (run.editor as unknown as InstanceType<typeof fake.MockEditor>).store.put([rec(node, state)]) }
  }
  const disk = (id: string) => (openProject(id)?.tldrawSnapshot as Doc).store
  beforeEach(() => {
    calls = []
    dir = mkdtempSync(join(tmpdir(), 'fc-background-integration-'))
    process.env.CANVAS_DATA_DIR = dir
    getDb()
    Object.defineProperty(window, 'api', { configurable: true, value: {
      async saveProject(input: Parameters<typeof saveProjectAsync>[0]) {
        calls.push(input.id)
        return { ok: true, data: await saveProjectAsync(input) }
      },
      reportLocalAgentTask: vi.fn(), reportProjectDiagnostic: vi.fn()
    } })
  })
  afterEach(() => {
    useEditorStore.getState().setEditor(null)
    useSaveCoordinator.setState({ deps: null })
    useAppStore.getState().setHome()
    closeDb()
    if (prev === undefined) delete process.env.CANVAS_DATA_DIR
    else process.env.CANVAS_DATA_DIR = prev
    rmSync(dir, { recursive: true, force: true })
  })
  it('persists a video receipt/progress before finish; same-node IDs in A and B cannot cross or start duplicate deliveries', async () => {
    const a = await fixture('A'), b = await fixture('B')
    const ar = track(a.project, a.editor), br = track(b.project, b.editor)
    background.detachBackgroundImages(a.project.id, asEditor(a.editor), 1)
    background.detachBackgroundImages(b.project.id, asEditor(b.editor), 1)
    useAppStore.getState().setHome()
    ar.write('submitted:receipt-A')
    await background.waitForBackgroundImageWrite(a.project.id)
    try {
      expect(disk(a.project.id)['shape:work'].state).toBe('submitted:receipt-A')
      expect(disk(b.project.id)['shape:work'].state).toBe('running')
      expect(background.hasBackgroundGeneration(a.project.id, 'shape:work')).toBe(true)
    } finally {
      ar.write('success:asset-A'); br.write('failed:B')
      await Promise.all([ar.run.finish(), br.run.finish()])
    }
    closeDb(); getDb()
    expect(disk(a.project.id)['shape:work'].state).toBe('success:asset-A')
    expect(disk(b.project.id)['shape:work'].state).toBe('failed:B')
    expect(calls.filter(id => id === a.project.id)).toHaveLength(2)
    expect(calls.filter(id => id === b.project.id)).toHaveLength(1)
    expect(background.hasBackgroundGeneration(a.project.id, 'shape:work')).toBe(false)
  })
  it('can leave a reopened A a second time with a new run without losing independent A edits', async () => {
    const { project, editor } = await fixture('A')
    const first = track(project, editor)
    background.detachBackgroundImages(project.id, asEditor(editor), 1)
    useAppStore.getState().setHome()
    const reentered = new fake.MockEditor({ store: new fake.Store() })
    reentered.store.loadStoreSnapshot({ store: disk(project.id) })
    reentered.store.put([rec('manual-note', 'keep'), rec('second', 'running')])
    await saveProjectAsync({ id: project.id, expectedGraphVersion: 1, tldrawSnapshot: reentered.store.doc })
    const second = track(project, reentered, 'second')
    try {
      background.detachBackgroundImages(project.id, asEditor(reentered), 2)
      useAppStore.getState().setHome()
      first.write('success:asset'); second.write('cancelled')
    } finally {
      await Promise.allSettled([first.run.finish(), second.run.finish()])
    }
    closeDb(); getDb()
    expect(disk(project.id)).toEqual({
      'shape:work': rec('work', 'success:asset'), 'shape:second': rec('second', 'cancelled'),
      'shape:manual-note': rec('manual-note', 'keep')
    })
  })
  it('checkpoints without returning to A, and never applies into a stale editor from B during remount', async () => {
    const a = await fixture('A'), b = await fixture('B')
    const ar = track(a.project, a.editor)
    background.detachBackgroundImages(a.project.id, asEditor(a.editor), 1)
    useAppStore.getState().openProject(a.project)
    useEditorStore.getState().setEditor(asEditor(b.editor))
    useSaveCoordinator.setState({ deps: {
      projectId: a.project.id, ownsReadyEditor: () => false,
      save: async () => { throw new Error('wrong editor save') }
    } as NonNullable<ReturnType<typeof useSaveCoordinator.getState>['deps']> })
    try {
      ar.write('waiting:first'); ar.write('waiting:last')
      await vi.waitFor(() => expect(disk(a.project.id)['shape:work'].state).toBe('waiting:last'), { timeout: 5000 })
      expect(background.latestBackgroundGenerationVersion(a.project.id)).toBe(2)
      expect(b.editor.getShape('shape:work')?.state).toBe('running')
      expect(calls).toEqual([a.project.id])
    } finally {
      ar.write('failed:simulated-provider-failure')
      await ar.run.finish()
    }
    expect(disk(b.project.id)['shape:work'].state).toBe('running')
    expect(disk(a.project.id)['shape:work'].state).toBe('failed:simulated-provider-failure')
  })

  it('a result arriving between A mount and saver binding merges only its delta into A, never replacing an unsaved note', async () => {
    const a = await fixture('A')
    const ar = track(a.project, a.editor)
    background.detachBackgroundImages(a.project.id, asEditor(a.editor), 1)
    const reopened = new fake.MockEditor({ store: new fake.Store() })
    reopened.store.loadStoreSnapshot({ store: disk(a.project.id) })
    reopened.store.put([rec('new-note', 'unsaved-local-edit')])
    useEditorStore.setState({ editor: asEditor(reopened), projectId: a.project.id })
    // The React editor exists already but the new save coordinator effect has
    // not been bound. Completing in that narrow window must not save a full
    // detached snapshot over it.
    ar.write('done:new-image')
    const finished = ar.run.finish()
    await new Promise(resolve => setTimeout(resolve, 30))
    let version = 1
    let acknowledged: Doc | undefined
    useSaveCoordinator.getState().bind({
      projectId: a.project.id, ownsReadyEditor: ed => ed === asEditor(reopened),
      getGraphVersion: () => version, hasUncommittedDocument: () => reopened.store.doc !== acknowledged,
      save: async () => {
        const result = await saveProjectAsync({
          id: a.project.id, expectedGraphVersion: version, tldrawSnapshot: reopened.store.doc
        })
        acknowledged = reopened.store.doc
        version = result!.graphVersion
        return result!
      }, onConflict: () => undefined, onFailure: () => undefined, onSuccess: () => undefined
    })
    await finished
    expect(disk(a.project.id)).toEqual({
      'shape:work': rec('work', 'done:new-image'),
      'shape:new-note': rec('new-note', 'unsaved-local-edit')
    })
  })

  it('notifies a newly mounted reader when it subscribes after the disk event but before the renderer receives its save receipt', async () => {
    const a = await fixture('A'), b = await fixture('B')
    const ar = track(a.project, a.editor)
    background.detachBackgroundImages(a.project.id, asEditor(a.editor), 1)
    useAppStore.getState().setHome()
    const save = window.api.saveProject
    let saved!: () => void, acknowledge!: () => void
    const stored = new Promise<void>(resolve => { saved = resolve })
    const receipt = new Promise<void>(resolve => { acknowledge = resolve })
    window.api.saveProject = async input => {
      const response = await save(input)
      saved(); await receipt
      return response
    }
    ar.write('success:while-opening')
    const finished = ar.run.finish()
    await stored
    const oldReader = vi.fn(), origin = vi.fn(), other = vi.fn()
    const stopOld = background.observeBackgroundGenerationSaves(a.project.id, oldReader)
    stopOld()
    const stopA = background.observeBackgroundGenerationSaves(a.project.id, origin)
    const stopB = background.observeBackgroundGenerationSaves(b.project.id, other)
    try {
      expect(background.latestBackgroundGenerationVersion(a.project.id)).toBe(-1)
      acknowledge(); await finished
      expect(origin).toHaveBeenCalledExactlyOnceWith(2)
      expect(oldReader).not.toHaveBeenCalled()
      expect(other).not.toHaveBeenCalled()
      expect(disk(a.project.id)['shape:work'].state).toBe('success:while-opening')
    } finally { stopA(); stopB() }
  })

  it('keeps the compare-and-swap guard: older background result may not replace a newer disk edit', async () => {
    const a = await fixture('A')
    const ar = track(a.project, a.editor)
    background.detachBackgroundImages(a.project.id, asEditor(a.editor), 1)
    useAppStore.getState().setHome()
    await saveProjectAsync({ id: a.project.id, expectedGraphVersion: 1, tldrawSnapshot:
      { store: { 'shape:work': rec('work', 'user-replaced') } } })
    ar.write('stale-output')
    await expect(ar.run.finish()).rejects.toThrow()
    expect(disk(a.project.id)['shape:work']).toEqual(rec('work', 'user-replaced'))
    expect(background.hasBackgroundGeneration(a.project.id, 'shape:work')).toBe(false)
  })

  it('a loopback provider returns one image after leaving A; the original asset bytes and SQLite owner survive reopen', async () => {
    const a = await fixture('A'), b = await fixture('B')
    const ar = track(a.project, a.editor)
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX2kAAAAASUVORK5CYII=', 'base64')
    let requests = 0
    let received!: () => void, respond!: () => void
    const accepted = new Promise<void>(resolve => { received = resolve })
    const server = createServer((req, res) => {
      requests++
      expect(req.method).toBe('POST')
      received()
      respond = () => { res.writeHead(200, { 'content-type': 'image/png', connection: 'close' }); res.end(png) }
    })
    await new Promise<void>((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok))
    try {
      const delivery = fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port, { method: 'POST' })
      await accepted
      background.detachBackgroundImages(a.project.id, asEditor(a.editor), 1)
      useAppStore.getState().openProject(b.project)
      respond()
      const data = Buffer.from(await (await delivery).arrayBuffer())
      const asset = await saveBufferAsset(a.project.id, data, '.png', 'local-fixture')
      ar.write('success:' + asset.id)
      await Promise.all([ar.run.finish(), ar.run.finish()])
      closeDb(); getDb()
      expect(requests).toBe(1)
      expect(listMedia(a.project.id).map(m => m.id)).toEqual([asset.id])
      expect(listMedia(b.project.id)).toEqual([])
      expect(await readFile(getMediaAbsPath(asset.path)!)).toEqual(png)
      expect(disk(a.project.id)['shape:work'].state).toBe('success:' + asset.id)
      expect(disk(b.project.id)['shape:work'].state).toBe('running')
      expect(calls).toEqual([a.project.id])
    } finally {
      server.closeAllConnections()
      await new Promise<void>(ok => server.close(() => ok()))
    }
  })
})
