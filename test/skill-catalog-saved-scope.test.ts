import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDb, getDb } from '../src/main/store/db'
import {
  createProject,
  getProject,
  hasSavedProjectSnapshot,
  projectJsonPath
} from '../src/main/store/projects.repo'
import type { ProjectFile } from '../src/shared/types'

vi.mock('electron', () => ({ app: undefined }))

let dir: string
const originalDir = process.env.CANVAS_DATA_DIR
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'skill-catalog-scope-'))
  process.env.CANVAS_DATA_DIR = dir
})
afterEach(() => {
  closeDb()
  if (originalDir === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = originalDir
  rmSync(dir, { recursive: true, force: true })
})

it('validates a saved active-project snapshot without openProject index reconciliation', () => {
  const project = createProject('技能目录')
  const path = projectJsonPath(project.id)
  const file: ProjectFile = JSON.parse(readFileSync(path, 'utf8'))
  file.meta.graphVersion += 1
  writeFileSync(path, JSON.stringify(file))
  expect(hasSavedProjectSnapshot(project.id)).toBe(true)
  expect(getProject(project.id)?.graphVersion).toBe(project.graphVersion)

  const db = getDb()
  db.pragma('query_only=ON')
  expect(hasSavedProjectSnapshot(project.id)).toBe(true)
  expect(hasSavedProjectSnapshot('other-project')).toBe(false)
  file.meta.id = 'other-project'
  writeFileSync(path, JSON.stringify(file))
  expect(hasSavedProjectSnapshot(project.id)).toBe(false)
  expect(getProject(project.id)?.graphVersion).toBe(project.graphVersion)
})
