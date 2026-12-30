import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { closeDb, getDb } from '../src/main/store/db'
import {
  createProject,
  openProject,
  projectJsonPath,
  readStageRevisionProject,
  saveProject
} from '../src/main/store/projects.repo'
import { stageBatchSnapshot } from '../src/main/store/project-batch-journal'
import { revisionProjectionMatches } from '../src/shared/agent-flow/stage-revision-projection'
import type { ProjectFile } from '../src/shared/types'

vi.mock('electron', () => ({ app: {} }))

let directory: string
const nodeId = 'shape:role'
const ref = {
  assetId: 'asset',
  versionId: 'v2',
  sourceNodeId: 'shape:role-tool',
  sourcePortId: 'out-text'
}
const outputs = { 'out-text': { kind: 'text' as const, text: '版本二' } }
const marker = {
  agentTask: JSON.stringify({ taskId: 'new', state: 'completed' }),
  nodeRun: { status: 'success', runId: 'new', startedAt: 1, finishedAt: 1, inputs: {} },
  nodeResult: JSON.stringify({ schemaVersion: 1, taskId: 'new', refs: [ref], outputs })
}
const savedVersion = (id: string): number | undefined =>
  (
    getDb().prepare('SELECT graph_version FROM projects WHERE id=?').get(id) as
      { graph_version: number } | undefined
  )?.graph_version

function isProjected(file: ProjectFile | null): boolean {
  const meta = (
    file?.tldrawSnapshot as
      { store?: Record<string, { meta: Record<string, unknown> }> } | undefined
  )?.store?.[nodeId]?.meta
  return !!meta && revisionProjectionMatches(meta, 'new', [ref], outputs)
}
function savedProject(): string {
  const { id } = createProject('Synthetic stage publication')
  expect(
    saveProject({
      id,
      expectedGraphVersion: 0,
      tldrawSnapshot: { store: { [nodeId]: { meta: marker } } }
    })
  ).toEqual({ graphVersion: 1 })
  return id
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'af-revision-saved-authority-'))
  vi.stubEnv('CANVAS_DATA_DIR', directory)
})
afterEach(() => {
  closeDb()
  vi.unstubAllEnvs()
  rmSync(directory, { recursive: true, force: true })
})
describe('D4 authoritative saved projection', () => {
  it('accepts exact main file with committed matching SQLite version after reopen', () => {
    const id = savedProject()
    closeDb()
    expect(savedVersion(id)).toBe(1)
    expect(isProjected(readStageRevisionProject(id))).toBe(true)
  })
  it('does not acknowledge an exact projected backup when primary is invalid or missing', () => {
    const id = savedProject(),
      path = projectJsonPath(id)
    expect(saveProject({ id, expectedGraphVersion: 1, tldrawSnapshot: { store: {} } })).toEqual({
      graphVersion: 2
    })
    expect(existsSync(path + '.bak')).toBe(true)
    writeFileSync(path, '{broken')
    expect(savedVersion(id)).toBe(2)
    expect(readStageRevisionProject(id)).toBeNull()
    expect(savedVersion(id)).toBe(2)
    // Ordinary user-facing recovery is unchanged, but a revision still cannot acknowledge it.
    expect(isProjected(openProject(id))).toBe(true)
    rmSync(path)
    expect(isProjected(openProject(id))).toBe(true)
    expect(readStageRevisionProject(id)).toBeNull()
  })
  it('rejects exact primary whose SQLite graph version has not committed', () => {
    const id = savedProject(),
      path = projectJsonPath(id)
    getDb().prepare('UPDATE projects SET graph_version=0 WHERE id=?').run(id)
    expect(readStageRevisionProject(id)).toBeNull()
    expect(savedVersion(id)).toBe(0)
    expect(JSON.parse(readFileSync(path, 'utf8')).meta.graphVersion).toBe(1)
    getDb().prepare('UPDATE projects SET graph_version=1 WHERE id=?').run(id)
    expect(isProjected(readStageRevisionProject(id))).toBe(true)
  })
  it('rejects a pending batch journal and an active project writer even if bytes match', () => {
    const id = savedProject(),
      path = projectJsonPath(id)
    stageBatchSnapshot(path, 'uncommitted-revision-fixture', openProject(id)!)
    expect(existsSync(path + '.batch-rollback')).toBe(true)
    expect(readStageRevisionProject(id)).toBeNull()
    expect(existsSync(path + '.batch-rollback')).toBe(true)
    rmSync(path + '.batch-rollback')
    writeFileSync(path + '.write-lock', JSON.stringify({ pid: process.pid }))
    expect(readStageRevisionProject(id)).toBeNull()
    expect(existsSync(path + '.write-lock')).toBe(true)
    rmSync(path + '.write-lock')
    expect(isProjected(readStageRevisionProject(id))).toBe(true)
  })
})
