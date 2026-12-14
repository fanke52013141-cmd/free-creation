import AdmZip from 'adm-zip'
import { exportProject } from '../src/main/store/transfer'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { migrateDatabase } from '../src/main/store/db-migrations'
const state = vi.hoisted(() => ({ root: '', database: null as unknown }))
vi.mock('../src/main/store/db', () => ({
  getDataDir: () => state.root,
  getProjectsDir: () => join(state.root, 'projects'),
  getDb: () => state.database
}))
import {
  cloneProject,
  createProject,
  deleteProject,
  listProjects,
  openProject
} from '../src/main/store/projects.repo'
let db: DatabaseSync
beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), 'canvas-hard-delete-'))
  db = new DatabaseSync(':memory:')
  state.database = {
    prepare: (sql: string) => db.prepare(sql),
    transaction: (fn: () => unknown) => {
      const run = () => {
        db.exec('BEGIN')
        try {
          const result = fn()
          db.exec('COMMIT')
          return result
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      }
      return Object.assign(run, { immediate: run })
    }
  }
  migrateDatabase({
    exec: (sql) => db.exec(sql),
    pragma: (sql, options) =>
      options?.simple
        ? (db.prepare(`PRAGMA ${sql}`).get() as { user_version: number }).user_version
        : db.exec(`PRAGMA ${sql}`)
  })
})
afterEach(() => {
  db.close()
  rmSync(state.root, { recursive: true, force: true })
})
it('彻底删除同时移除项目行与项目目录，无法再打开', () => {
  const p = createProject('原项目')
  const dir = join(state.root, 'projects', p.id)
  expect(existsSync(join(dir, 'project.json'))).toBe(true)
  expect(deleteProject(p.id)).toBe(true)
  expect(listProjects()).toHaveLength(0)
  expect(openProject(p.id)).toBeNull()
  expect(existsSync(dir)).toBe(false)
  expect(deleteProject('absent')).toBe(false)
})

it('含下划线的项目克隆/导出只复制本项目文件，不计入邻居素材', () => {
  const id = 'ab_cdefghijk'
  const neighbor = 'abXcdefghijk'
  for (const projectId of [id, neighbor]) {
    const meta = { id: projectId, name: projectId, createdAt: 1, updatedAt: 1, graphVersion: 0 }
    db.prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,1,1)').run(
      projectId,
      projectId
    )
    const dir = join(state.root, 'projects', projectId, 'media')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'one.png'), 'image')
    writeFileSync(
      join(state.root, 'projects', projectId, 'project.json'),
      JSON.stringify({ version: 1, meta, nodes: [], edges: [], groups: [] })
    )
    db.prepare(
      'INSERT INTO media (id,kind,mime,path,size_bytes,created_at) VALUES (?,?,?,?,5,1)'
    ).run(projectId + '-media', 'image', 'image/png', `projects/${projectId}/media/one.png`)
  }
  const cloned = cloneProject(id, '独立副本')
  const copyRows = db
    .prepare('SELECT path FROM media WHERE substr(path,1,length(?)) = ?')
    .all(`projects/${cloned.id}/media/`, `projects/${cloned.id}/media/`)
  expect(copyRows).toHaveLength(1)
  const exported = exportProject(id, join(state.root, 'safe.canvasbundle'))
  expect(exported.missingMediaCount).toBe(0)
  expect(
    new AdmZip(exported.path).getEntries().filter((entry) => entry.entryName.startsWith('media/'))
  ).toHaveLength(1)
})
