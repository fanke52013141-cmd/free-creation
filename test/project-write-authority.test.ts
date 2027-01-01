import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type * as NodeFs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDb, closeDb } from '../src/main/store/db'
import {
  createProject,
  inspectProjectForCompositeMutation,
  openProject,
  projectJsonPath,
  saveProject,
  saveProjectAsync
} from '../src/main/store/projects.repo'
import { GraphVersionConflictError } from '../src/shared/graph-snapshot-sync'
const fault = vi.hoisted(() => ({
  path: '',
  left: 0,
  hits: 0,
  where: 'read',
  code: 'EBUSY',
  reappear: '',
  noLink: false,
  stage: '',
  captureStage: false
}))
vi.mock('fs', async () => {
  const real = await vi.importActual<typeof import('node:fs')>('node:fs')
  function on(p: unknown, where: string) {
    if (String(p) === fault.path && fault.where === where && fault.left > 0) {
      fault.left--
      fault.hits++
      throw Object.assign(new Error('controlled isolated read'), { code: fault.code })
    }
  }
  return {
    ...real,
    linkSync: (from: string, to: string) => {
      if (fault.noLink && to === fault.path)
        throw Object.assign(new Error('controlled unavailable hardlink'), { code: 'ENOTSUP' })
      const out = real.linkSync(from, to)
      if (fault.captureStage && to === fault.path) fault.stage = String(from)
      return out
    },
    statSync: (...a: Parameters<typeof real.statSync>) => {
      on(a[0], 'stat')
      return real.statSync(...a)
    },
    readFileSync: (...a: Parameters<typeof real.readFileSync>) => {
      on(a[0], 'read')
      const bytes = real.readFileSync(...a)
      if (fault.reappear && String(a[0]) === fault.path + '.bak') {
        real.writeFileSync(fault.path, fault.reappear, { flag: 'wx' })
        fault.reappear = ''
      }
      return bytes
    }
  }
})
const fs = await vi.importActual<typeof NodeFs>('node:fs')
const original = process.env.CANVAS_DATA_DIR
let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'a07-cas-'))
  process.env.CANVAS_DATA_DIR = dir
  getDb()
})
afterEach(() => {
  Object.assign(fault, {
    path: '',
    left: 0,
    hits: 0,
    where: 'read',
    code: 'EBUSY',
    reappear: '',
    noLink: false
  })
  fault.captureStage = false
  fault.stage = ''
  closeDb()
  if (original === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = original
  fs.rmSync(dir, { recursive: true, force: true })
})
function seed() {
  const id = createProject('A07').id
  saveProject({ id, expectedGraphVersion: 0, tldrawSnapshot: { value: 'X' } })
  return { id, path: projectJsonPath(id) }
}
function raw(path: string) {
  return fs.readFileSync(path, 'utf8')
}
function observedKey(path: string) {
  const s = fs.statSync(path)
  return [s.ino, s.size, s.mtimeMs]
}
function atomicReplaceWithSameStat() {
  const { id, path } = seed()
  const old = raw(path),
    stamp = 1700000010
  fs.utimesSync(path, stamp, stamp)
  expect(openProject(id)?.meta.graphVersion).toBe(1)
  const before = observedKey(path)
  const file = JSON.parse(old)
  file.meta.graphVersion = 2
  file.tldrawSnapshot.value = 'Y'
  const second = JSON.stringify(file)
  expect(second.length).toBe(old.length)
  // Keep former file identity alive, atomically switch away from it, then re-promote it with newer bytes.
  fs.linkSync(path, path + '.held')
  fs.writeFileSync(path + '.intermediate', old)
  fs.renameSync(path + '.intermediate', path)
  fs.writeFileSync(path + '.held', second)
  fs.utimesSync(path + '.held', stamp, stamp)
  fs.renameSync(path + '.held', path)
  expect(observedKey(path)).toEqual(before)
  expect(raw(path)).toBe(second)
  return { id, path }
}
for (const mode of ['sync', 'async'] as const) {
  const save =
    mode === 'sync'
      ? async (p: Parameters<typeof saveProject>[0]) => saveProject(p)
      : saveProjectAsync
  it(
    mode +
      ': equal-stat real atomic replacement honors latest version and preserves its new payload',
    async () => {
      const { id, path } = atomicReplaceWithSameStat()
      await expect(save({ id, expectedGraphVersion: 2 })).resolves.toEqual({ graphVersion: 3 })
      expect(JSON.parse(raw(path)).tldrawSnapshot).toEqual({ value: 'Y' })
    }
  )
  it(
    mode + ': stale revision cannot overwrite newer primary with the same stat triple',
    async () => {
      const { id, path } = atomicReplaceWithSameStat(),
        before = raw(path),
        bak = raw(path + '.bak')
      await expect(save({ id, expectedGraphVersion: 1 })).rejects.toBeInstanceOf(
        GraphVersionConflictError
      )
      expect(raw(path)).toBe(before)
      expect(raw(path + '.bak')).toBe(bak)
    }
  )
  it(
    mode + ': a single negative stat on an existing primary must not authorize its backup',
    async () => {
      const { id, path } = seed(),
        before = raw(path)
      Object.assign(fault, { path, left: 1, where: 'stat', code: 'ENOENT' })
      await expect(save({ id, expectedGraphVersion: 0 })).rejects.toBeInstanceOf(
        GraphVersionConflictError
      )
      expect(fault.hits).toBe(1)
      expect(raw(path)).toBe(before)
    }
  )
  it(mode + ': a file which exists but cannot be read must not authorize its backup', async () => {
    const { id, path } = seed(),
      before = raw(path)
    Object.assign(fault, { path, left: 10, where: 'read', code: 'ENOENT' })
    await expect(save({ id, expectedGraphVersion: 0 })).rejects.toMatchObject({
      phase: 'read-snapshot'
    })
    expect(fault.hits).toBe(2)
    expect(raw(path)).toBe(before)
  })
  it(
    mode + ': a genuinely missing primary retains documented verified backup recovery',
    async () => {
      const { id, path } = seed()
      fs.unlinkSync(path)
      await expect(save({ id, expectedGraphVersion: 0 })).resolves.toEqual({ graphVersion: 1 })
      expect(JSON.parse(raw(path)).meta.graphVersion).toBe(1)
    }
  )

  it(
    mode + ': repeatedly false negative stat cannot overwrite an existing readable primary',
    async () => {
      const { id, path } = seed(),
        before = raw(path),
        bak = raw(path + '.bak')
      Object.assign(fault, { path, left: 10, where: 'stat', code: 'ENOENT' })
      await expect(save({ id, expectedGraphVersion: 0 })).rejects.toBeInstanceOf(
        GraphVersionConflictError
      )
      expect(fault.hits).toBe(2)
      expect(raw(path)).toBe(before)
      expect(raw(path + '.bak')).toBe(bak)
    }
  )
  it(
    mode + ': a primary reappearing after backup selection keeps all bytes and index',
    async () => {
      const { id, path } = seed(),
        before = raw(path),
        bak = raw(path + '.bak')
      fs.unlinkSync(path)
      Object.assign(fault, { path, reappear: before })
      await expect(save({ id, expectedGraphVersion: 0 })).rejects.toMatchObject({
        phase: 'promote-tmp'
      })
      expect(raw(path)).toBe(before)
      expect(raw(path + '.bak')).toBe(bak)
      expect(getDb().prepare('SELECT graph_version v FROM projects WHERE id=?').get(id)).toEqual({
        v: 1
      })
      expect(fs.existsSync(path + '.tmp')).toBe(false)
    }
  )
  it(
    mode + ': unavailable no-replace primitive never falls back to overwriting via rename',
    async () => {
      const { id, path } = seed(),
        bak = raw(path + '.bak')
      fs.unlinkSync(path)
      Object.assign(fault, { path, noLink: true })
      await expect(save({ id, expectedGraphVersion: 0 })).rejects.toMatchObject({
        phase: 'promote-tmp'
      })
      expect(fs.existsSync(path)).toBe(false)
      expect(raw(path + '.bak')).toBe(bak)
      expect(fs.existsSync(path + '.tmp')).toBe(false)
    }
  )
  it(
    mode +
      ': failure to update index during missing-primary restoration keeps the original recovery source',
    async () => {
      const { id, path } = seed(),
        bak = raw(path + '.bak')
      fs.unlinkSync(path)
      getDb().exec(
        "CREATE TRIGGER a07_abort BEFORE UPDATE OF graph_version ON projects BEGIN SELECT RAISE(ABORT,'controlled failure'); END"
      )
      await expect(save({ id, expectedGraphVersion: 0 })).rejects.toMatchObject({
        phase: 'update-db'
      })
      expect(fs.existsSync(path)).toBe(false)
      expect(raw(path + '.bak')).toBe(bak)
      expect(fs.existsSync(path + '.tmp')).toBe(false)
      expect(getDb().prepare('SELECT graph_version v FROM projects WHERE id=?').get(id)).toEqual({
        v: 1
      })
    }
  )
  it(
    mode + ': conflict, then reload and retry use the newer disk revision and contents',
    async () => {
      const { id, path } = atomicReplaceWithSameStat()
      await expect(save({ id, expectedGraphVersion: 1 })).rejects.toBeInstanceOf(
        GraphVersionConflictError
      )
      const reloaded = openProject(id)
      expect(reloaded?.meta.graphVersion).toBe(2)
      expect(reloaded?.tldrawSnapshot).toEqual({ value: 'Y' })
      expect(getDb().prepare('SELECT graph_version v FROM projects WHERE id=?').get(id)).toEqual({
        v: 2
      })
      await expect(
        save({ id, expectedGraphVersion: reloaded!.meta.graphVersion })
      ).resolves.toEqual({ graphVersion: 3 })
      expect(JSON.parse(raw(path)).tldrawSnapshot).toEqual({ value: 'Y' })
    }
  )

  it(
    mode +
      ': if recovery crashes between link and cleanup, a later save cannot truncate the current file through its staging name',
    async () => {
      const { id, path } = seed()
      fs.unlinkSync(path)
      Object.assign(fault, { captureStage: true, path })
      await expect(save({ id, expectedGraphVersion: 0 })).resolves.toEqual({ graphVersion: 1 })
      expect(fault.stage.length).toBeGreaterThan(0)
      expect(fs.existsSync(fault.stage)).toBe(false)
      // Model a crash at the actual link captured from the product: both names resolve to the same physical file.
      fs.linkSync(path, fault.stage)
      const previous = raw(path)
      await expect(
        save({ id, expectedGraphVersion: 1, tldrawSnapshot: { value: 'next edit' } })
      ).resolves.toEqual({ graphVersion: 2 })
      expect(raw(path + '.bak')).toBe(previous)
    }
  )
  it(
    mode +
      ': index failure after exclusive publication preserves a newer independently replaced primary',
    async () => {
      const { id, path } = seed(),
        newcomer = raw(path),
        bak = raw(path + '.bak')
      fs.unlinkSync(path)
      getDb().function('a07_replace', () => {
        fs.writeFileSync(path + '.other', newcomer)
        fs.renameSync(path + '.other', path)
        return 1
      })
      getDb().exec(
        "CREATE TRIGGER a07_abort_replaced BEFORE UPDATE OF graph_version ON projects BEGIN SELECT a07_replace(); SELECT RAISE(ABORT,'controlled failure'); END"
      )
      await expect(save({ id, expectedGraphVersion: 0 })).rejects.toMatchObject({
        phase: 'update-db',
        rollbackFailed: true
      })
      expect(raw(path)).toBe(newcomer)
      expect(raw(path + '.bak')).toBe(bak)
      expect(getDb().prepare('SELECT graph_version v FROM projects WHERE id=?').get(id)).toEqual({
        v: 1
      })
    }
  )
  for (const stage of ['read', 'stat'] as const) {
    it(
      mode +
        ': one temporary primary ' +
        stage +
        ' failure resolves current revision, not previous backup',
      async () => {
        const { id, path } = seed()
        Object.assign(fault, { path, left: 1, where: stage })
        await expect(save({ id, expectedGraphVersion: 1 })).resolves.toEqual({ graphVersion: 2 })
        expect(fault.hits).toBe(1)
        expect(JSON.parse(raw(path)).tldrawSnapshot).toEqual({ value: 'X' })
      }
    )
    it(
      mode +
        ': persistent primary ' +
        stage +
        ' failure denies stale request without touching files/index',
      async () => {
        const { id, path } = seed(),
          before = raw(path),
          bak = raw(path + '.bak')
        Object.assign(fault, { path, left: 10, where: stage })
        await expect(save({ id, expectedGraphVersion: 0 })).rejects.toMatchObject({
          phase: 'read-snapshot'
        })
        expect(fault.hits).toBe(2)
        expect(raw(path)).toBe(before)
        expect(raw(path + '.bak')).toBe(bak)
        expect(getDb().prepare('SELECT graph_version v FROM projects WHERE id=?').get(id)).toEqual({
          v: 1
        })
      }
    )
  }
}

it('destructive preflight checks the real current primary even when its metadata triple repeats', () => {
  const { id } = atomicReplaceWithSameStat()
  const file = inspectProjectForCompositeMutation(id)
  expect(file?.meta.graphVersion).toBe(2)
  expect(file?.tldrawSnapshot).toEqual({ value: 'Y' })
})
it('destructive preflight still returns null on unreadable primary even with a warmed cache and a valid backup', () => {
  const { id, path } = seed()
  expect(openProject(id)?.meta.graphVersion).toBe(1)
  Object.assign(fault, { path, left: 10, where: 'read' })
  expect(inspectProjectForCompositeMutation(id)).toBeNull()
  expect(fault.hits).toBe(2)
})
it('destructive preflight never promotes a backup as the latest primary', () => {
  const { id, path } = seed()
  fs.unlinkSync(path)
  expect(inspectProjectForCompositeMutation(id)).toBeNull()
})
