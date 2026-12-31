// @vitest-environment jsdom
// Real saved graph, SQLite and coordination runtime. Renderer fixture uses existing
// production command bridge; no human submission/approval or model request.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { existsSync, readFileSync } from 'node:fs'
import { stageBatchSnapshot } from '../src/main/store/project-batch-journal'
import {
  mount,
  projectId,
  useNodeFetchAbortSignals
} from './helpers/agent-flow-minimum-input-fixture'
import { materializePelican } from './helpers/pelican-qa-materialize'
import { pelicanGraph } from './harness/agent-flow/stage-workspace/pelican-graph'
import { projectJsonPath, readStageRevisionProject, saveProject } from '../src/main/store/projects.repo'
import { selectReusableMethod } from '../src/main/agent-flow/method-reuse'
import { FlowDefinitionStore } from '../src/main/agent-flow/definition-store'

const state = vi.hoisted(() => ({ db: null as Database.Database | null, root: '' }))
vi.mock('../src/main/store/db', async (original) => ({
  ...(await original<typeof import('../src/main/store/db')>()),
  getDataDir: () => state.root,
  getDb: () => {
    if (!state.db) throw Error('fixture not mounted')
    return state.db
  }
}))
beforeEach(useNodeFetchAbortSignals)
afterEach(() => {
  state.db = null
  state.root = ''
  vi.unstubAllEnvs()
})

async function prepareSavedMethod() {
  const g = pelicanGraph()
  let source: { definitionId: string; version: number; contentHash: string } | undefined
  const f = await mount(g, {
    buildPersistedProject: async (db, dir) => {
      state.db = db
      state.root = dir
      vi.stubEnv('CANVAS_DATA_DIR', dir)
      const actual = await materializePelican(projectId)
      source = actual.preview.sourceGraph
      return actual.file
    }
  })
  expect(source).toBeDefined()
  f.db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)').run('stageWorkspaceV1:'+projectId,'true')
  const snapshot = readStageRevisionProject(projectId)!
  const binding = selectReusableMethod(f.db, snapshot, source)
  expect(binding.coordinatorNodeId).toBe(f.root)
  const q = {
    projectId,
    ...source!,
    requestId: 'method-first',
    traceId: 'method-trace',
    spanId: 'method-span'
  }
  return {f, q, g, source:source!}
}

it('starts two independent pinned runs on same saved graph, historical replay never rebuilds or dispatches again', async () => {
  const {f,q,g,source}=await prepareSavedMethod()
  const size = () =>
    (
      f.db.prepare('SELECT COUNT(*) AS n FROM flow_builds WHERE project_id=?').get(projectId) as {
        n: number
      }
    ).n
  expect(size()).toBe(1)
  const first = await f.coordinator.runMethod(q)
  expect(first.task.state).toBe('waiting')
  expect(first.task.taskId).toBe(q.requestId)
  expect(f.observed).toHaveLength(1)
  expect(f.coordinator.store.byTask(projectId, q.requestId)?.sourceGraph).toEqual(source)
  expect((await f.coordinator.runMethod({ ...q, spanId: 'replay-new-span' })).task.taskId).toBe(
    q.requestId
  )
  expect(f.observed).toHaveLength(1)
  expect(f.coordinator.stop({ projectId, nodeId: f.root })?.state).toBe('cancelled')
  // Persist the fixture's actual renderer facts with the normal disk store before
  // a second independently requested run. No human submission/approval is invoked.
  const current = f.file(),
    disk = readStageRevisionProject(projectId)!
  expect(
    saveProject({
      id: projectId,
      expectedGraphVersion: disk.meta.graphVersion,
      tldrawSnapshot: current.tldrawSnapshot,
      graph: { nodes: current.nodes, edges: current.edges, groups: current.groups }
    })
  ).not.toBeNull()
  const second = await f.coordinator.runMethod({ ...q, requestId: 'method-second' })
  expect(second.task.state).toBe('waiting')
  expect(second.task.taskId).not.toBe(first.task.taskId)
  expect(second.task.children?.[0]?.taskId).not.toBe(first.task.children?.[0]?.taskId)
  expect(f.observed).toHaveLength(2)
  expect(size()).toBe(1)
  const store = new FlowDefinitionStore(f.db, readStageRevisionProject)
  const v1 = store.getGraph(projectId, source!.definitionId, source!.version)!
  const v2 = store.publishGraph({
    projectId,
    definitionId: v1.definitionId,
    name: 'V2 independent',
    graph: g
  })
  expect(v2.version).toBe(2)
  expect(store.getGraph(projectId, v1.definitionId, 1)).toEqual(v1)
  await expect(
    f.coordinator.runMethod({
      ...q,
      requestId: 'method-third',
      version: v2.version,
      contentHash: v2.contentHash
    })
  ).rejects.toMatchObject({ code: 'FLOW_METHOD_CANVAS_MISSING' })
  await expect(
    f.coordinator.runMethod({ ...q, version: v2.version, contentHash: v2.contentHash })
  ).rejects.toMatchObject({ code: 'REQUEST_ID_CONFLICT' })
  const old = await f.coordinator.runMethod(q)
  expect(old.historicalReplay).toBe(true)
  expect(old.task.taskId).toBe(first.task.taskId)
  expect(f.observed).toHaveLength(2)
  expect(f.requests).toHaveLength(0)
  expect(f.coordinator.stop({ projectId, nodeId: f.root })?.state).toBe('cancelled')
  expect(size()).toBe(1)
})


it('holds a real SQLite writer reservation from final build pin check through scope creation and releases it before dispatch', async () => {
  const { f, q } = await prepareSavedMethod()
  const contender = new Database(f.db.name, { timeout: 0 })
  const revoke = contender.prepare("UPDATE flow_builds SET body_json=json_set(body_json,'$.state','discarded') WHERE project_id=? AND source='graph'")
  const create = f.coordinator.store.create.bind(f.coordinator.store)
  let writeAtAdmission = '', heldAtCommand: boolean | undefined
  vi.spyOn(f.coordinator.store,'create').mockImplementationOnce((run,scope) => {
    try {
      writeAtAdmission = String(revoke.run(projectId).changes)
    } catch (error) {
      writeAtAdmission = (error as {code:string}).code
    }
    create(run,scope)
  })
  const prepare = f.ledger.prepare.bind(f.ledger)
  vi.spyOn(f.ledger, 'prepare').mockImplementation((...args) => {
    heldAtCommand = f.db.inTransaction
    return prepare(...args)
  })
  try {
    const run = await f.coordinator.runMethod(q)
    expect(writeAtAdmission).toBe('SQLITE_BUSY')
    expect(run.task.state).toBe('waiting')
    expect(heldAtCommand).toBe(false)
    expect(f.observed).toHaveLength(1)
    expect(f.requests).toHaveLength(0)
    expect(f.coordinator.stop({projectId,nodeId:f.root})?.state).toBe('cancelled')
    expect(revoke.run(projectId).changes).toBe(1)
    await expect(f.coordinator.runMethod({...q,requestId:'method-after-revoke'})).rejects.toMatchObject({code:'FLOW_CANVAS_DIVERGED'})
    expect(f.coordinator.store.byTask(projectId,'method-after-revoke')).toBeNull()
    expect(f.observed).toHaveLength(1)
  } finally { contender.close() }
})

it('a published project-version change after initial method selection rejects the start without reconciling, ledger or scope writes', async () => {
  const {f,q}=await prepareSavedMethod()
  const contender = new Database(f.db.name, {timeout:0})
  const latest=f.coordinator.store.latest.bind(f.coordinator.store)
  vi.spyOn(f.coordinator.store,'latest').mockImplementationOnce((...args)=>{
    expect(contender.prepare('UPDATE projects SET graph_version=graph_version+1 WHERE id=?').run(projectId).changes).toBe(1)
    return latest(...args)
  })
  try{
    await expect(f.coordinator.runMethod(q)).rejects.toMatchObject({code:'FLOW_CANVAS_DIVERGED'})
    expect(f.coordinator.store.byTask(projectId,q.requestId)).toBeNull()
    expect(f.coordinator.store.owner(projectId,f.root)).toBeNull()
    expect(f.observed).toHaveLength(0)
    expect(f.requests).toHaveLength(0)
  }finally{contender.close()}
})

it('a genuine unfinished batch journal appearing after the method selection refuses admission without reconciling either primary or backup',async()=>{
  const {f,q}=await prepareSavedMethod()
  const file=readStageRevisionProject(projectId)!
  const path=projectJsonPath(projectId), journal=path+'.batch-rollback'
  const primaryBytes=readFileSync(path)
  const backupBytes=existsSync(path+'.bak')?readFileSync(path+'.bak'):null
  let journalBytes:Buffer|undefined
  const latest=f.coordinator.store.latest.bind(f.coordinator.store)
  vi.spyOn(f.coordinator.store,'latest').mockImplementationOnce((...args)=>{
    // Existing product writer protocol, not an invented malformed marker.
    stageBatchSnapshot(path,'actual-unfinished-test-batch',file)
    journalBytes=readFileSync(journal)
    return latest(...args)
  })
  await expect(f.coordinator.runMethod(q)).rejects.toMatchObject({code:'FLOW_CANVAS_DIVERGED'})
  expect(journalBytes).toBeDefined()
  expect(readFileSync(journal)).toEqual(journalBytes)
  expect(readFileSync(path)).toEqual(primaryBytes)
  expect(existsSync(path+'.bak')).toBe(backupBytes!==null)
  if(backupBytes)expect(readFileSync(path+'.bak')).toEqual(backupBytes)
  expect(f.coordinator.store.byTask(projectId,q.requestId)).toBeNull()
  expect(f.coordinator.store.owner(projectId,f.root)).toBeNull()
  expect(f.observed).toHaveLength(0)
  expect(f.requests).toHaveLength(0)
})

it('feature-off blocks new method starts/replays without hiding history or disabling the ordinary legacy coordinator start',async()=>{
  const {f,q,source}=await prepareSavedMethod()
  const set=(on:boolean)=>f.db.prepare('UPDATE settings SET value=? WHERE key=?').run(String(on),'stageWorkspaceV1:'+projectId)
  set(false)
  await expect(f.coordinator.runMethod(q)).rejects.toMatchObject({code:'WORKSPACE_DISABLED'})
  expect(f.coordinator.store.byTask(projectId,q.requestId)).toBeNull()
  expect(f.observed).toHaveLength(0)
  expect(new FlowDefinitionStore(f.db,readStageRevisionProject).getGraph(projectId,source.definitionId,source.version)?.contentHash).toBe(source.contentHash)
  const ordinary=await f.start('existing-ordinary-path')
  expect(ordinary.task.state).toBe('waiting')
  expect(f.coordinator.store.byTask(projectId,'existing-ordinary-path')).not.toBeNull()
  expect(f.observed).toHaveLength(1)
  expect(f.coordinator.stop({projectId,nodeId:f.root})?.state).toBe('cancelled')
  expect(f.requests).toHaveLength(0)
})
