import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const fake = vi.hoisted(() => ({
  events: new Map<string, any>(),
  handlers: new Map<string, any>()
}))
vi.mock('electron', () => ({
  app: {},
  dialog: {},
  BrowserWindow: {},
  ipcMain: {
    on: (k: string, v: any) => fake.events.set(k, v),
    handle: (k: string, v: any) => fake.handlers.set(k, v)
  }
}))
const fault = vi.hoisted(() => ({ promoted: '', failRead: '', failRemoval: false }))
// QA-only observation, enabled only by the dedicated A-07 runner. No I/O is
// added to the successful save path; all emitted values have bounded enums or
// small version numbers. Filesystem arguments / contents never leave memory.
const a07 = vi.hoisted(() => ({
  active: false, path: '', journal: [] as string[], previousFingerprints: [] as string[],
  known: '' as string, lastCommitted: null as number | null,
  previousJournal: [] as string[]
}))
vi.mock('fs', async () => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  const side = (path: unknown): string | null => a07.active
    ? path === a07.path ? 'PRIMARY' : path === a07.path + '.bak' ? 'BACKUP' : null
    : null
  const note = (value: string): void => {
    if (a07.journal.length < 24) a07.journal.push(value)
  }
  const failure = (error: unknown): string => {
    const code = (error as NodeJS.ErrnoException)?.code
    return code === 'ENOENT' || code === 'EBUSY' || code === 'EACCES' || code === 'EPERM'
      || code === 'EIO' ? code : 'OTHER'
  }
  return {
    ...fs,
    statSync: (...args: unknown[]) => {
      const slot = side(args[0])
      try {
        const result = Reflect.apply(fs.statSync, fs, args)
        if (slot) {
          if (!result?.isFile()) note(slot + '_STAT_NOT_FILE')
          else {
            const key = [slot, result.ino, result.size, result.mtimeMs].join('|')
            a07.known = key
            note(slot + (a07.previousFingerprints.includes(key) ? '_STAT_SEEN_KEY' : '_STAT_NEW_KEY'))
          }
        }
        return result
      } catch (error) {
        if (slot) note(slot + '_STAT_' + failure(error))
        throw error
      }
    },
    renameSync: (from: string, to: string) => {
      fs.renameSync(from, to)
      if (a07.active && from === a07.path && to === a07.path + '.bak') note('ROTATED')
      if (a07.active && from === a07.path + '.tmp' && to === a07.path) note('PROMOTED')
      if (from === fault.failRead + '.tmp' && to === fault.failRead) fault.promoted = to
    },
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (fault.promoted && String(args[0]) === fault.promoted) {
        fault.promoted = ''
        throw new Error('injected readback failure')
      }
      const slot = side(args[0])
      try {
        const result = fs.readFileSync(...args)
        if (slot) {
          note(slot + '_READ_OK')
          if (a07.known.startsWith(slot + '|')) {
            // Same fingerprint as observed earlier; never emit the key.
            if (a07.previousFingerprints.length >= 4) a07.previousFingerprints.shift()
            a07.previousFingerprints.push(a07.known)
            a07.known = ''
          }
        }
        return result
      } catch (error) {
        if (slot) note(slot + '_READ_' + failure(error))
        throw error
      }
    },
    rmSync: (...args: Parameters<typeof fs.rmSync>) => {
      if (fault.failRemoval && String(args[0]).includes('.deleting-')) throw new Error('busy file')
      return fs.rmSync(...args)
    }
  }
})
import { recoverProjectDeletions } from '../src/main/store/project-deletion'
import { stageBatchSnapshot } from '../src/main/store/project-batch-journal'
import { closeDb, getDb } from '../src/main/store/db'
import {
  createProject,
  saveProject,
  projectJsonPath,
  openProject,
  saveProjectGraphBatch,
  saveRecoveryCopySync,
  restoreRecoveryCopy,
  discardRecoveryCopy,
  hasRecoveryCopy
} from '../src/main/store/projects.repo'
import { registerLocalAgentTaskReports } from '../src/main/agent-access/reports'
import { getExternalRun, createExternalRun } from '../src/main/agent-access/runs'
import { isProjectTaskOccupied } from '../src/main/agent-access/project-delete-ops'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { ProjectFileWatcher } from '../src/main/ipc/project-watcher'
import { registerProjectIpc } from '../src/main/ipc/project.ipc'
import { IPC } from '../src/shared/contracts'
import { ACCESS_TASK_REPORT } from '../src/shared/agent-access/desktop'
import { GraphVersionConflictError } from '../src/shared/graph-snapshot-sync'
const original = process.env.CANVAS_DATA_DIR
let dir: string, watcher: ProjectFileWatcher, events: any[], win: any
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'storage-review-'))
  process.env.CANVAS_DATA_DIR = dir
  fake.events.clear()
  fake.handlers.clear()
  events = []
  win = {
    isDestroyed: () => false,
    webContents: { send: (_k: any, p: any) => events.push(p), once: () => {} }
  }
  watcher = new ProjectFileWatcher(() => win)
  registerProjectIpc(watcher)
})
afterEach(() => {
  a07.active = false
  a07.path = ''
  a07.previousFingerprints = []
  fault.promoted = ''
  fault.failRead = ''
  fault.failRemoval = false
  setGatewayEventSink(null)
  watcher.stopWatching()
  closeDb()
  if (!original) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = original
  rmSync(dir, { recursive: true, force: true })
})
const call = (k: string, p: any) => fake.handlers.get(k)({ sender: win.webContents }, p)
it('A-06/A-21: verify project identity and emit precisely one event per successful transition', async () => {
  const { DIAGNOSTICS_EVENTS } = await import('../src/shared/observability')
  const a = createProject('A'),
    b = createProject('B')
  const sent: string[] = []
  setGatewayEventSink({
    emit: (event) => {
      sent.push(event.event)
    }
  })
  registerLocalAgentTaskReports(() => win)
  const report = fake.events.get(ACCESS_TASK_REPORT)
  for (const final of ['completed', 'failed', 'cancelled']) {
    const task = createExternalRun({ projectId: a.id, mode: 'single', nodeIds: ['shape:1'] })
    const body = { projectId: a.id, taskId: task.id, status: final }
    report({ sender: {} }, body)
    report({ sender: win.webContents }, { ...body, projectId: b.id })
    expect(getExternalRun(task.id)?.status).toBe('accepted')
    expect(isProjectTaskOccupied(a.id)).toBe(true)
    for (const status of ['running', 'running', final, final, 'completed', 'running'])
      report({ sender: win.webContents }, { ...body, status })
    expect(getExternalRun(task.id)?.status).toBe(final)
    expect(isProjectTaskOccupied(a.id)).toBe(false)
  }
  expect(sent).toEqual(
    [
      'task_running',
      'task_completed',
      'task_running',
      'task_failed',
      'task_running',
      'task_cancelled'
    ].map((k) => 'agent.access.' + k)
  )
  expect(DIAGNOSTICS_EVENTS['agent.access.runs_settled']).toBeDefined()
})

it('A-07: deliver each successive atomic replacement, then coalesce rapid writes', async () => {
  const p = createProject('A')
  watcher.startWatching(p.id)
  const diagnostic = process.env.CANVAS_A07_DIAG === '1'
  if (diagnostic) {
    a07.path = projectJsonPath(p.id)
    a07.lastCommitted = null
    a07.previousFingerprints = []
    a07.previousJournal = []
    a07.known = ''
  }
  const versionOrNull = (value: unknown): number | null =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 10 ? value : null
  const emit = (value: Record<string, unknown>): void => {
    // Diagnostic output must not replace the original exception or result.
    try { console.log('A07_DIAG ' + JSON.stringify(value)) } catch { /* observation only */ }
  }
  const observedSave = (i: number): ReturnType<typeof saveProject> => {
    if (!diagnostic) return saveProject({ id: p.id, expectedGraphVersion: i })
    a07.active = true
    a07.journal = []
    a07.known = ''
    try {
      const result = saveProject({ id: p.id, expectedGraphVersion: i })
      a07.lastCommitted = versionOrNull(result?.graphVersion)
      a07.previousJournal = a07.journal.slice()
      return result
    } catch (error) {
      a07.active = false
      try {
        const conflict = error instanceof GraphVersionConflictError
        const diskVersion = (path: string): number | null => {
          try {
            const snapshot = JSON.parse(readFileSync(path, 'utf8'))
            return snapshot?.meta?.id === p.id ? versionOrNull(snapshot.meta.graphVersion) : null
          } catch { return null }
        }
        let dbVersion: number | null = null
        try {
          const row = getDb().prepare('SELECT graph_version FROM projects WHERE id=?').get(p.id) as
            { graph_version: number } | undefined
          dbVersion = versionOrNull(row?.graph_version)
        } catch { /* observation only */ }
        emit({
          result: 'SAVE_THROW', reason: conflict ? 'GRAPH_VERSION_CONFLICT' : 'OTHER',
          iteration: i, expected: conflict ? versionOrNull(error.expectedVersion) : i,
          observed: conflict ? versionOrNull(error.actualVersion) : null,
          lastCommitted: a07.lastCommitted,
          primaryAfter: diskVersion(a07.path), backupAfter: diskVersion(a07.path + '.bak'),
          dbAfter: dbVersion, priorTrace: a07.previousJournal, trace: a07.journal
        })
      } catch { /* observation only */ }
      throw error
    } finally {
      a07.active = false
    }
  }
  for (let i = 0; i < 5; i++) {
    expect(observedSave(i)?.graphVersion).toBe(i + 1)
    await vi.waitFor(() => expect(events.at(-1)?.graphVersion).toBe(i + 1), { timeout: 2000 })
  }
  expect(events.map((e) => e.graphVersion)).toEqual([1, 2, 3, 4, 5])
  for (let i = 5; i < 10; i++) observedSave(i)
  await vi.waitFor(() => expect(events.at(-1)?.graphVersion).toBe(10), { timeout: 2000 })
  expect(events).toHaveLength(6)
  expect(watcher.isWatching).toBe(true)
  if (diagnostic) emit({ result: 'PASSED', lastCommitted: a07.lastCommitted })
}, 15000)

it('A-08: late A save cannot suppress the first B update or an A→B→A reopen', async () => {
  const a = createProject('A'),
    b = createProject('B')
  call(IPC.project.open, a.id)
  const epoch = watcher.generation
  const saveA = call(IPC.project.save, { id: a.id, expectedGraphVersion: 0 })
  call(IPC.project.open, b.id)
  expect((await saveA).data.graphVersion).toBe(1)
  saveProject({ id: b.id, expectedGraphVersion: 0 })
  watcher.notifyExternalWrite()
  expect(events).toEqual([{ projectId: b.id, graphVersion: 1 }])
  call(IPC.project.open, a.id)
  watcher.notifySelfSave(2, a.id, epoch)
  saveProject({ id: a.id, expectedGraphVersion: 1 })
  watcher.notifyExternalWrite()
  expect(events.at(-1)).toEqual({ projectId: a.id, graphVersion: 2 })
  await call(IPC.project.save, { id: a.id, expectedGraphVersion: 2 })
  watcher.notifyExternalWrite()
  expect(events).toHaveLength(2)
})

it('A-09: IPC refuses deletion during a save, during external work and for a recovery copy', async () => {
  const a = createProject('A')
  const remove = () => call(IPC.project.remove, a.id)
  call(IPC.project.open, a.id)
  const pending = call(IPC.project.save, { id: a.id, expectedGraphVersion: 0 })
  expect(existsSync(projectJsonPath(a.id) + '.write-lock')).toBe(true)
  expect(remove()).toMatchObject({ ok: false, error: { code: 'RESOURCE_BUSY' } })
  expect((await pending).data.graphVersion).toBe(1)
  const task = createExternalRun({ projectId: a.id, mode: 'single', nodeIds: ['shape:1'] })
  expect(remove()).toMatchObject({ ok: false, error: { code: 'RESOURCE_BUSY' } })
  registerLocalAgentTaskReports(() => win)
  fake.events.get(ACCESS_TASK_REPORT)(
    { sender: win.webContents },
    { projectId: a.id, taskId: task.id, status: 'completed' }
  )
  expect(saveRecoveryCopySync({ id: a.id, tldrawSnapshot: { store: {} } })).toBe(true)
  expect(remove()).toMatchObject({ ok: false, error: { code: 'RESOURCE_BUSY' } })
  expect(hasRecoveryCopy(a.id)).toBe(true)
  expect(openProject(a.id)?.meta.graphVersion).toBe(1)
  expect(watcher.activeProjectId).toBe(a.id)
  expect(discardRecoveryCopy(a.id)).toBe(true)
  expect(remove()).toEqual({ ok: true, data: true })
  expect(remove()).toEqual({ ok: true, data: false })
  expect(watcher.activeProjectId).toBeNull()
})

it('A-10: rollback deletion together with its file tree and preserve the adjacent project on retry', () => {
  const a = createProject('A', undefined, 'ab_c'),
    b = createProject('B', undefined, 'abXc')
  const db = getDb()
  for (const p of [a, b]) {
    db.prepare(
      "INSERT INTO history_snapshots (id,project_id,label,snapshot,node_count,created_at) VALUES (?,?,'snapshot','{}',0,1)"
    ).run(p.id, p.id)
    db.prepare(
      "INSERT INTO tasks (id,provider_id,model_id,node_id,project_id,kind,status,created_at,updated_at) VALUES (?,'p','m','shape:1',?,'image','success',1,1)"
    ).run(p.id, p.id)
    db.prepare(
      "INSERT INTO media (id,kind,mime,path,size_bytes,created_at) VALUES (?,'image','image/png',?,5,1)"
    ).run(p.id, 'projects/' + p.id + '/media/one.png')
    writeFileSync(join(dir, 'projects', p.id, 'media', 'one.png'), 'image')
  }
  db.exec(
    "CREATE TRIGGER fail_delete BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT, 'injected'); END"
  )
  expect(call(IPC.project.remove, a.id)).toMatchObject({
    ok: false,
    error: { code: 'DELETE_FAILED' }
  })
  for (const table of ['projects', 'tasks', 'history_snapshots', 'media'])
    expect(db.prepare('SELECT id FROM ' + table).all()).toHaveLength(2)
  expect(openProject(a.id)).not.toBeNull()
  db.exec('DROP TRIGGER fail_delete')
  fault.failRemoval = true
  expect(call(IPC.project.remove, a.id)).toEqual({ ok: true, data: true })
  expect(existsSync(join(dir, 'projects', a.id))).toBe(false)
  for (const table of ['projects', 'tasks', 'history_snapshots', 'media'])
    expect(db.prepare('SELECT id FROM ' + table).all()).toEqual([{ id: b.id }])
  expect(openProject(b.id)).not.toBeNull()
  expect(recoverProjectDeletions()).toBe(1)
  expect(() => createProject('reserved', undefined, a.id)).toThrow('PROJECT_ALREADY_EXISTS')
  fault.failRemoval = false
  expect(recoverProjectDeletions()).toBe(0)
  expect(recoverProjectDeletions()).toBe(0)
  expect(db.prepare('SELECT * FROM project_deletions').all()).toEqual([])
  expect(readFileSync(join(dir, 'projects', b.id, 'media', 'one.png'), 'utf8')).toBe('image')
})

it.each(['finalize', 'second-write', 'rollback'] as const)(
  'A-11: two projects recover both verified snapshots after %s fails',
  (phase) => {
    const a = createProject('A', undefined, 'batchA'),
      b = createProject('B', undefined, 'batchB')
    const db = getDb()
    const changes = [a, b].map(({ id }) => {
      saveProject({ id, expectedGraphVersion: 0, tldrawSnapshot: { audit: 'backup' } })
      saveProject({ id, expectedGraphVersion: 1, tldrawSnapshot: { audit: 'committed' } })
      return {
        id,
        expectedGraphVersion: 2,
        tldrawSnapshot: { audit: 'rejected' },
        graph: { nodes: [], edges: [], groups: [] }
      }
    })
    const blocked = projectJsonPath(a.id) + '.restore-tmp'
    if (phase === 'second-write')
      db.exec(
        "CREATE TRIGGER fail_second BEFORE UPDATE ON projects WHEN NEW.id='batchB' BEGIN SELECT RAISE(ABORT,'injected'); END"
      )
    expect(() =>
      saveProjectGraphBatch(changes, () => {
        if (phase === 'rollback') {
          mkdirSync(blocked)
        }
        throw new Error('injected finalize failure')
      })
    ).toThrow()
    expect(db.prepare('SELECT graph_version FROM projects').all()).toEqual([
      { graph_version: 2 },
      { graph_version: 2 }
    ])
    if (phase === 'second-write') db.exec('DROP TRIGGER fail_second')
    if (phase === 'rollback') {
      expect(openProject(a.id)?.tldrawSnapshot).toEqual({ audit: 'committed' })
      rmSync(blocked, { recursive: true, force: true })
      // The next lock resolves the incomplete rollback before checking any version.
      expect(() => saveProject({ id: a.id, expectedGraphVersion: 100 })).toThrow()
    }
    for (const { id } of [a, b]) {
      const path = projectJsonPath(id)
      expect(JSON.parse(readFileSync(path, 'utf8')).tldrawSnapshot).toEqual({ audit: 'committed' })
      expect(JSON.parse(readFileSync(path + '.bak', 'utf8')).tldrawSnapshot).toEqual({
        audit: 'backup'
      })
      expect(existsSync(path + '.batch-rollback')).toBe(false)
      writeFileSync(path, '{')
      expect(openProject(id)?.tldrawSnapshot).toEqual({ audit: 'backup' })
    }
  }
)

it('A-11: a committed marker is not mistaken for a rollback after reopening', () => {
  const { id } = createProject('A')
  const original = openProject(id)!
  saveProject({ id, tldrawSnapshot: { audit: 'committed' } })
  stageBatchSnapshot(projectJsonPath(id), 'commit-token', original)
  getDb().prepare('INSERT INTO project_batch_commits VALUES (?,?)').run(id, 'commit-token')
  expect(openProject(id)?.tldrawSnapshot).toEqual({ audit: 'committed' })
  expect(saveProject({ id, expectedGraphVersion: 1 })?.graphVersion).toBe(2)
  expect(existsSync(projectJsonPath(id) + '.batch-rollback')).toBe(false)
})

it.each([
  'truncated',
  'missing',
  'identity',
  'version',
  'bad-node',
  'bad-snapshot',
  'readback'
] as const)('A-12: retain the main file and recovery copy on %s failure', (faultAt) => {
  const { id } = createProject('A')
  const path = projectJsonPath(id)
  saveProject({ id, tldrawSnapshot: { store: {}, audit: 'committed' } })
  expect(saveRecoveryCopySync({ id, tldrawSnapshot: { store: {}, audit: 'candidate' } })).toBe(true)
  const copyPath = path + '.local-recovery'
  const copy = JSON.parse(readFileSync(copyPath, 'utf8'))
  if (faultAt === 'missing') delete copy.nodes
  if (faultAt === 'identity') copy.meta.id = 'other'
  if (faultAt === 'version') copy.version = 77
  if (faultAt === 'bad-node') copy.nodes = [null]
  if (faultAt === 'bad-snapshot') copy.tldrawSnapshot.store = []
  if (faultAt === 'readback') fault.failRead = path
  writeFileSync(copyPath, faultAt === 'truncated' ? '{' : JSON.stringify(copy))
  const before = readFileSync(path, 'utf8')
  expect(call(IPC.project.restoreRecoveryCopy, { id })).toMatchObject({
    ok: false,
    error: { code: 'RECOVERY_RESTORE_FAILED' }
  })
  expect(readFileSync(path, 'utf8')).toBe(before)
  expect(hasRecoveryCopy(id)).toBe(true)
  expect(openProject(id)?.meta.graphVersion).toBe(1)
})

it('A-12: a legacy v1 copy lacking workspaceProfile is verified and applied once', () => {
  const { id } = createProject('A')
  saveRecoveryCopySync({ id, tldrawSnapshot: { store: {}, audit: 'candidate' } })
  const path = projectJsonPath(id) + '.local-recovery'
  const copy = JSON.parse(readFileSync(path, 'utf8'))
  delete copy.workspaceProfile
  writeFileSync(path, JSON.stringify(copy))
  expect(restoreRecoveryCopy(id)?.meta.graphVersion).toBe(1)
  expect(hasRecoveryCopy(id)).toBe(false)
  expect(openProject(id)?.tldrawSnapshot).toMatchObject({ audit: 'candidate' })
  expect(restoreRecoveryCopy(id)).toBeNull()
})
