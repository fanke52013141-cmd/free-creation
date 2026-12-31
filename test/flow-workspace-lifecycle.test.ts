import Database from 'better-sqlite3'
import AdmZip from 'adm-zip'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { migrateDatabase } from '../src/main/store/db-migrations'
import {
  StageWorkspaceHost,
  stageWorkspaceFlagKey,
  type StageWorkspacePrincipal
} from '../src/main/agent-flow/stage-workspace-host'
import {
  StageWorkspaceStore,
  type WorkspaceAccess
} from '../src/main/agent-flow/stage-workspace-store'
import type { ProjectFile } from '../src/shared/types'
import { createHash } from 'node:crypto'
import { coordinationScopePayload } from '../src/main/agent-flow/coordinator-reviews'
import { canonicalFlowJson } from '../src/shared/agent-flow/semantic-revision'
const env = vi.hoisted(() => ({ root: '', database: null as unknown }))
vi.mock('../src/main/store/db', () => ({
  getDataDir: () => env.root,
  getProjectsDir: () => join(env.root, 'projects'),
  getDb: () => env.database
}))
const audit = vi.hoisted(() => vi.fn())
vi.mock('../src/main/diagnostics/ipc-domain-events', () => ({ emitDomainEvent: audit }))
import { createProject, cloneProject, deleteProject } from '../src/main/store/projects.repo'
import { exportProject, importProject } from '../src/main/store/transfer'
let db: Database.Database
beforeEach(() => {
  env.root = mkdtempSync(join(tmpdir(), 'flow-stage-lifecycle-'))
  db = new Database(join(env.root, 'fixture.db'))
  env.database = db
  migrateDatabase(db)
  audit.mockReset()
})
afterEach(() => {
  db.close()
  rmSync(env.root, { recursive: true, force: true })
})
const access: WorkspaceAccess = {
  principalId: 'owner',
  readBody: true,
  write: true,
  canReadTurn: () => true
}
const principal: StageWorkspacePrincipal = { id: 'owner', source: 'desktop' }
const cfg = {
  schemaVersion: 1,
  role: 'coordinator',
  interactionMode: 'collaborative',
  skills: [],
  tools: [],
  allowedNodeIds: ['node1', 'node2'],
  maxSteps: 4,
  relations: []
}
const t = {
  coordinatorId: 'coord',
  nodeId: 'node1',
  stageKey: 'node1',
  identity: { kind: 'preparation' as const, preparationId: 'prepare' }
}
function file(projectId: string): ProjectFile {
  const ids = ['coord', 'node1', 'node2']
  return {
    version: 1,
    meta: { id: projectId, name: 'synthetic', createdAt: 1, updatedAt: 1, graphVersion: 1 },
    groups: [],
    edges: [],
    nodes: ids.map((id): ProjectFile['nodes'][number] => ({
      id,
      type: 'agent',
      title: 'same-title',
      ports: [],
      contractVersion: 1,
      x: 0,
      y: 0,
      w: 260,
      h: 160,
      params: {},
      content: { kind: 'empty' },
      exec: { status: 'idle' },
      meta: { source: 'input', createdAt: 1 }
    })),
    tldrawSnapshot: {
      store: Object.fromEntries(
        ids.map((id) => [
          id,
          {
            id,
            type: 'node-card',
            props: {
              nodeType: 'agent',
              config: JSON.stringify(id === 'coord' ? cfg : { ...cfg, role: 'specialist' })
            }
          }
        ])
      )
    }
  }
}
function setup() {
  const p = createProject('Test')
  const target = { ...t, projectId: p.id }
  const flags = { active: true, allow: true, body: true }
  const project = file(p.id)
  const host = new StageWorkspaceHost(db, {
    readProject: () => project,
    isActive: () => flags.active,
    authorize(actor) {
      return flags.allow
        ? { ...access, principalId: actor.id, readBody: flags.body, write: flags.body }
        : null
    }
  })
  return {
    target,
    flags,
    project,
    host,
    enable: () =>
      db
        .prepare("INSERT OR REPLACE INTO settings(key,value) VALUES(?,'true')")
        .run(stageWorkspaceFlagKey(p.id))
  }
}
describe('D1 lifecycle and actual workspace main host', () => {
  it('feature is project-opt-in, strict DTO does not accept role/permissions, inactive or revoked is denied on every access', () => {
    const { host, target, flags, enable } = setup()
    expect(() => host.open(target, principal)).toThrow('WORKSPACE_DISABLED')
    enable()
    const v = host.open(target, principal)
    const write = { ...target, branchId: v.branchId, expectedRevision: 0, operationId: 'save' }
    expect(() =>
      host.save({ ...write, patch: { draft: 'secret' }, humanConfirmed: true }, principal)
    ).toThrow()
    audit.mockImplementation(() => {
      throw Error('log offline')
    })
    const receipt = host.save({ ...write, patch: { draft: 'PRIVATE_BODY' } }, principal)
    expect(receipt.revision).toBe(1)
    expect(() => host.open({ ...target, nodeId: 'same-title' }, principal)).toThrow(
      'WORKSPACE_NOT_FOUND'
    )
    expect(() => host.open({ ...target, stageKey: 'other' }, principal)).toThrow(
      'WORKSPACE_BINDING_CHANGED'
    )
    const other = host.open({ ...target, nodeId: 'node2', stageKey: 'node2' }, principal)
    expect(other.branchId).not.toBe(v.branchId)
    // Metadata-only external list/implicit open cannot reuse a grant to read an arbitrary sibling.
    const external = { ...principal, source: 'cli' as const }
    expect(host.open(target, external).draft).toBe('')
    expect(host.list(target, external).branches[0].name).toBe('')
    expect(() => host.open({ ...target, nodeId: 'same title' }, principal)).toThrow()
    db.prepare("UPDATE settings SET value='false' WHERE key=?").run(
      stageWorkspaceFlagKey(target.projectId)
    )
    expect(() => host.get({ ...target, branchId: v.branchId }, principal)).toThrow(
      'WORKSPACE_DISABLED'
    )
    enable()
    expect(host.get({ ...target, branchId: v.branchId }, principal).draft).toBe('PRIVATE_BODY')
    flags.body = false
    expect(
      host.get({ ...target, branchId: v.branchId }, { ...principal, source: 'mcp' }).draft
    ).toBe('')
    flags.allow = false
    expect(() => host.get({ ...target, branchId: v.branchId }, principal)).toThrow(
      'WORKSPACE_FORBIDDEN'
    )
    flags.active = false
    expect(() => host.open(target, principal)).toThrow('FLOW_PROJECT_INACTIVE')
    expect(JSON.stringify(audit.mock.calls)).not.toContain('PRIVATE_BODY')
  })
  it('project clone, portable zip + import omit private rows/grants; actual deletion drops originals without affecting neighbor', () => {
    const { host, target, enable } = setup()
    enable()
    const id = host.open(target, principal).branchId
    host.save(
      {
        ...target,
        branchId: id,
        operationId: 'save',
        expectedRevision: 0,
        patch: { draft: 'PRIVATE_TEXT', note: 'PRIVATE_NOTE', mode: 'continuous' }
      },
      principal
    )
    db.prepare('INSERT INTO flow_stage_send_grants VALUES(?,?,?,?,?,?,?)').run(
      target.projectId,
      id,
      canonicalFlowJson(['desktop', 'owner']),
      'binding',
      'recipient',
      'PRIVATE_GRANT',
      'rev'
    )
    const cloned = cloneProject(target.projectId, 'clone')
    const output = exportProject(target.projectId, join(env.root, 'out'))
    const zip = new AdmZip(output.path)
    for (const e of zip.getEntries())
      if (!e.isDirectory) expect(e.getData().toString('utf8')).not.toMatch(/PRIVATE_|flow_stage_/)
    const imported = importProject(output.path)
    const tables = [
      'flow_stage_branches',
      'flow_stage_turns',
      'flow_stage_operations',
      'flow_stage_send_grants'
    ]
    for (const id of [cloned.id, imported.id])
      for (const table of tables)
        expect(
          db
            .prepare('SELECT COUNT(*) FROM ' + table + ' WHERE project_id=?')
            .pluck()
            .get(id)
        ).toBe(0)
    const store = new StageWorkspaceStore(db),
      other = { ...target, projectId: cloned.id },
      otherId = store.open(other, access).branchId
    store.save(other, access, {
      branchId: otherId,
      operationId: 'neighbor',
      expectedRevision: 0,
      patch: { draft: 'neighbor' }
    })
    expect(deleteProject(target.projectId)).toBe(true)
    for (const table of tables)
      expect(
        db
          .prepare('SELECT COUNT(*) FROM ' + table + ' WHERE project_id=?')
          .pluck()
          .get(target.projectId)
      ).toBe(0)
    expect(
      db.prepare('SELECT 1 FROM settings WHERE key=?').get(stageWorkspaceFlagKey(target.projectId))
    ).toBeUndefined()
    expect(store.get(other, access, otherId).draft).toBe('neighbor')
  })
  it('persisted run can only bind its authoritative coordinator/child-round/definition/plan/delivered refs', () => {
    const { host, target, enable } = setup()
    enable()
    const run = {
      projectId: target.projectId,
      nodeId: 'coord',
      taskId: 'runA',
      scopeIds: ['node1'],
      scopeRevision: createHash('sha256')
        .update(canonicalFlowJson(coordinationScopePayload(file(target.projectId), ['node1'])))
        .digest('hex'),
      config: cfg,
      children: [
        {
          nodeId: 'node1',
          taskId: 'child1',
          round: 2,
          outputs: [{ assetId: 'UNADOPTED' }],
          inputs: []
        }
      ],
      stageDeliveries: []
    }
    db.prepare(
      'INSERT INTO flow_coordination_runs(project_id,node_id,task_id,body_json) VALUES(?,?,?,?)'
    ).run(target.projectId, 'coord', 'runA', JSON.stringify(run))
    const runTarget = { ...target, identity: { kind: 'run' as const, runId: 'runA' } }
    expect(host.resolve(runTarget, principal, 'open').binding.identity).toMatchObject({
      kind: 'run',
      runId: 'runA',
      taskId: 'child1',
      round: 2,
      definitionRevision: 'sha256:' + run.scopeRevision,
      baseRef: null
    })
    expect(() =>
      host.open({ ...runTarget, identity: { kind: 'run', runId: 'no-such-run' } }, principal)
    ).toThrow('WORKSPACE_NOT_FOUND')
    expect(() =>
      host.open({ ...runTarget, nodeId: 'node2', stageKey: 'node2' }, principal)
    ).toThrow('WORKSPACE_NOT_FOUND')
    const view = host.open(runTarget, principal)
    host.save(
      {
        ...runTarget,
        branchId: view.branchId,
        expectedRevision: 0,
        operationId: 'save',
        patch: { draft: 'norunleak' }
      },
      principal
    )
    run.children[0].round++
    db.prepare('UPDATE flow_coordination_runs SET body_json=? WHERE task_id=?').run(
      JSON.stringify(run),
      'runA'
    )
    expect(() => host.get({ ...runTarget, branchId: view.branchId }, principal)).toThrow(
      'WORKSPACE_NOT_FOUND'
    )
  })
})
