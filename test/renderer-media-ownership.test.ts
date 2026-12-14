import Database from 'better-sqlite3'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteMedia } from '../src/main/store/media.repo'

const state = vi.hoisted(() => ({ root: '', db: null as Database.Database | null }))
vi.mock('../src/main/store/db', () => ({
  getDataDir: () => state.root,
  getDb: () => state.db
}))

beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), 'free-creation-media-ownership-'))
  state.db = new Database(':memory:')
  state.db.exec(
    'CREATE TABLE media (id TEXT PRIMARY KEY, path TEXT NOT NULL); CREATE TABLE artifact_recipes (media_id TEXT PRIMARY KEY)'
  )
  const dir = join(state.root, 'projects', 'A', 'media')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'a.txt'), 'A')
  state.db.prepare('INSERT INTO media VALUES (?, ?)').run('a', 'projects/A/media/a.txt')
  state.db.prepare('INSERT INTO artifact_recipes VALUES (?)').run('a')
})

afterEach(() => {
  state.db?.close()
  rmSync(state.root, { recursive: true, force: true })
})

describe('C08: material deletion is scoped by the actual SQLite project membership', () => {
  it('a mismatched project does not unlink or remove the media or its recipe; the owner can remove both', async () => {
    const path = join(state.root, 'projects/A/media/a.txt')
    await expect(deleteMedia('a', 'B')).resolves.toBe(false)
    expect(readFileSync(path, 'utf8')).toBe('A')
    expect(state.db!.prepare('SELECT id FROM media').get()).toEqual({ id: 'a' })
    expect(state.db!.prepare('SELECT media_id FROM artifact_recipes').get()).toEqual({
      media_id: 'a'
    })
    await expect(deleteMedia('a', 'A')).resolves.toBe(true)
    expect(existsSync(path)).toBe(false)
    expect(state.db!.prepare('SELECT id FROM media').get()).toBeUndefined()
    expect(state.db!.prepare('SELECT media_id FROM artifact_recipes').get()).toBeUndefined()
  })

  it('unknown ownership is rejected before any disk mutation', async () => {
    state
      .db!.prepare('UPDATE media SET path = ? WHERE id = ?')
      .run('projects/B/media/../../A/media/a.txt', 'a')
    await expect(deleteMedia('a', 'B')).resolves.toBe(false)
    expect(readFileSync(join(state.root, 'projects/A/media/a.txt'), 'utf8')).toBe('A')
  })
})
