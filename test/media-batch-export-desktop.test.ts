import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IPC } from '../src/shared/contracts'

type ExportInput = { projectId: string; destination?: 'desktop'; mediaIds?: string[] }
type ExportHandler = (event: null, input: ExportInput) => Promise<unknown>
const f = vi.hoisted(() => ({
  handlers: new Map<string, ExportHandler>(),
  desktop: '', source: '', dialog: vi.fn(), list: vi.fn()
}))
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: ExportHandler) => f.handlers.set(name, handler) },
  dialog: { showOpenDialog: f.dialog },
  app: { getPath: (key: string) => key === 'desktop' ? f.desktop : '', getAppPath: () => '' },
  clipboard: {}, shell: {}
}))
vi.mock('electron-log/main', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('../src/main/store/media.repo', () => ({
  listMedia: f.list, getMediaAbsPath: (p: string) => join(f.source, p),
  saveBufferAsset: vi.fn(), importMedia: vi.fn(), deleteMedia: vi.fn()
}))
import { registerMediaIpc } from '../src/main/ipc/media.ipc'

const call = (q: ExportInput): Promise<unknown> => f.handlers.get(IPC.media.batchExport)!(null, q)
let root: string
beforeAll(() => {
  // Both the desktop and all media files belong to this disposable synthetic test.
  root = mkdtempSync(join(tmpdir(), 'fc-media-batch-test-'))
  f.source = join(root, 'source')
  mkdirSync(f.source)
  writeFileSync(join(f.source, 'a.png'), 'synthetic A')
  writeFileSync(join(f.source, 'b.png'), 'synthetic B')
  f.list.mockImplementation((project: string) => project === 'a'
    ? [{ id: 'allowed', path: 'a.png', name: 'piece' }]
    : [{ id: 'foreign', path: 'b.png', name: 'foreign' }])
  registerMediaIpc()
})
beforeEach(() => {
  f.desktop = mkdtempSync(join(root, 'desktop-'))
  f.dialog.mockReset()
  f.list.mockClear()
})
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }) })

it('rejects missing or empty desktop selections before the dialog or project inventory', async () => {
  for (const mediaIds of [undefined, []]) {
    expect(await call({ projectId: 'a', destination: 'desktop', mediaIds }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  }
  expect(f.list).not.toHaveBeenCalled()
  expect(f.dialog).not.toHaveBeenCalled()
  expect(readdirSync(f.desktop)).toEqual([])
})
it('exports selected local IDs once, excludes other projects, and preserves a pre-existing file', async () => {
  writeFileSync(join(f.desktop, 'piece.png'), 'keep this file')
  expect(await call({ projectId: 'a', destination: 'desktop', mediaIds: ['allowed', 'allowed', 'foreign'] }))
    .toMatchObject({ ok: true, data: { exported: 1, failed: 0, targetDir: f.desktop } })
  expect(f.dialog).not.toHaveBeenCalled()
  const files = readdirSync(f.desktop)
  expect(files).toHaveLength(2)
  expect(readFileSync(join(f.desktop, 'piece.png'), 'utf8')).toBe('keep this file')
  expect(readFileSync(join(f.desktop, files.find(name => name !== 'piece.png')!), 'utf8')).toBe('synthetic A')
})
it('legacy picker cancellation returns zero without enumerating or copying any files', async () => {
  f.dialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
  expect(await call({ projectId: 'a' }))
    .toMatchObject({ ok: true, data: { exported: 0, failed: 0, targetDir: '' } })
  expect(f.dialog).toHaveBeenCalledTimes(1)
  expect(f.list).not.toHaveBeenCalled()
  expect(readdirSync(f.desktop)).toEqual([])
})
