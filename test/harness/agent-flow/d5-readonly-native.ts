/** Supplemental probe only. Never seeds adopted deliveries, consent, prices or refresh grants. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import type { BrowserWindow } from 'electron'
import { verifyD5NoStaleScreen } from './d5-readonly-screen'
import { getDb, getSetting, setSetting } from '../../../src/main/store/db'
import { getProject, createProject } from '../../../src/main/store/projects.repo'
import { stageWorkspaceFlagKey } from '../../../src/main/agent-flow/stage-workspace-host'
import { CoordinationStore } from '../../../src/main/agent-flow/coordination-store'

type External = 'CLI' | 'MCP'
type Surface = 'desktop-preload' | External
type Input = Record<string, unknown>
type Result = { status: string; error?: { code: string }; data?: unknown }
type Call = (surface: External, op: string, input: Input) => Promise<Result>
const modes = ['desktop-preload', 'CLI', 'MCP'] as const
const ops = {
  discover: 'flowStageRefreshDiscover',
  preview: 'flowStageRefreshPreview',
  inspect: 'flowStageRefreshInspect'
} as const
const read = (root: string, filename: string): unknown =>
  JSON.parse(readFileSync(join(root, filename), 'utf8'))
const empty = {
  selectiveRefreshNodeIds: [],
  staleStageBindings: [],
  receipt: null,
  resumeAvailable: false
}
function signature(projectId: string): string {
  // Hash actual row contents as well as row counts; only synthetic scope, never exported.
  const db = getDb(),
    hash = createHash('sha256')
  for (const table of [
    'flow_coordination_runs',
    'flow_commands',
    'flow_asset_versions',
    'flow_stage_revisions',
    'flow_selective_refresh_authorities'
  ]) {
    hash.update(table)
    for (const row of db
      .prepare(`SELECT * FROM ${table} WHERE project_id=? ORDER BY rowid`)
      .iterate(projectId))
      hash.update(JSON.stringify(row) + '\n')
  }
  return hash.digest('hex')
}
export async function verifyD5ReadOnlyNative(
  win: BrowserWindow,
  projectId: string,
  directory: string,
  call: Call,
  phase: 'execute' | 'reopen'
): Promise<void> {
  assert.equal(process.env.CANVAS_D5_SUPPLEMENTAL, '1')
  assert.equal(process.env.CANVAS_V2_ROUTING_EXTRA, '1')
  assert.equal(realpathSync(dirname(directory)), realpathSync(tmpdir()))
  assert.match(basename(directory), /^canvas-flow-agent-/)
  assert.equal(realpathSync(process.env.CANVAS_DATA_DIR!), realpathSync(directory))
  assert.equal(new URL(process.env.CANVAS_AGENT_FIXTURE_BASE_URL!).hostname, '127.0.0.1')
  assert.equal(process.env.CANVAS_AGENT_PROBE_KEY, undefined)
  const mark = (step: string): void =>
    writeFileSync(join(directory, `d5-${phase}-progress.txt`), step)
  mark('before-fixture-identity')
  assert.equal(
    new URL(win.webContents.getURL()).origin,
    new URL(process.env.CANVAS_AGENT_RENDERER_URL!).origin
  )
  win.showInactive()
  assert.ok(win.isVisible())
  const rows = read(directory, 'v2-routing-partial.json') as {
    surface: string
    scenario: string
    reviews?: { case: string; taskId: string; rootNodeId: string }[]
  }[]
  assert.equal(rows.length, 6)
  const run = (surface: External | 'GUI') =>
    rows
      .find((r) => r.surface === surface && r.scenario === 'rework-and-empty')
      ?.reviews?.find((r) => r.case === 'rework-valid')
  const a = run('GUI'),
    b = run('MCP')
  assert.ok(a && b)
  const store = new CoordinationStore(getDb())
  for (const r of [a, b]) {
    const actual = store.latest(projectId, r.rootNodeId)
    assert.equal(actual?.taskId, r.taskId)
    assert.equal(actual?.state, 'completed')
    assert.equal(actual.config.graph?.inputProtocol, 'scoped-v2')
  }
  assert.notEqual(a.rootNodeId, b.rootNodeId)
  assert.notEqual(a.taskId, b.taskId)
  const foreign = 'd5-native-independent-fixture'
  if (phase === 'execute') {
    assert.equal(getProject(foreign), null)
    createProject('D5 isolated other project', undefined, foreign)
    // Project feature configuration only; no task, revision, consent, price or grant is written.
    for (const id of [projectId, foreign]) setSetting(stageWorkspaceFlagKey(id), 'true')
  }
  assert.ok(getProject(foreign))
  for (const id of [projectId, foreign]) assert.equal(getSetting(stageWorkspaceFlagKey(id)), 'true')
  const scope = { projectId, coordinatorId: a.rootNodeId, runId: a.taskId }
  const original = signature(projectId),
    other = signature(foreign)
  const req = () => Number(readFileSync(join(directory, 'd5-request-count.txt'), 'utf8'))
  const startRequests = req()
  assert.ok(Number.isSafeInteger(startRequests) && startRequests > 0)
  type Step = 'discover' | 'preview' | 'inspect'
  const attempt = async (surface: Surface, step: Step, input: Input): Promise<Result> => {
    if (surface !== 'desktop-preload')
      return await call(surface, 'flowStage.refresh.' + step, input)
    const reply = await win.webContents.executeJavaScript(
      `window.api.${ops[step]}(${JSON.stringify(input)})`
    )
    assert.equal(typeof reply?.ok, 'boolean')
    return reply.ok
      ? { status: 'completed', data: reply.data }
      : { status: 'failed', error: reply.error }
  }
  const fail = (r: Result, code: string) => {
    assert.notEqual(r.status, 'completed')
    assert.equal(r.error?.code, code)
    assert.ok(r.data == null)
  }
  const steps: unknown[] = []
  for (const surface of modes) {
    mark(
      surface === 'desktop-preload'
        ? 'preload-probes'
        : surface === 'CLI'
          ? 'cli-probes'
          : 'mcp-probes'
    )
    const op = { ...scope, operationId: 'd5-inert-' + surface.toLowerCase() }
    const d = await attempt(surface, 'discover', scope)
    assert.equal(d.status, 'completed', d.error?.code)
    assert.deepEqual(d.data, empty)
    const i = await attempt(surface, 'inspect', op)
    assert.equal(i.status, 'completed', i.error?.code)
    assert.equal(i.data, null)
    // A real node in another existing graph, not a syntactically malformed ID.
    const rejectedPreview = await attempt(surface, 'preview', {
      ...op,
      selectedNodeIds: [b.rootNodeId]
    })
    const rejectedRun = await attempt(surface, 'discover', { ...scope, runId: b.taskId })
    const rejectedProject = await attempt(surface, 'discover', { ...scope, projectId: foreign })
    fail(rejectedPreview, 'FLOW_REFRESH_PREVIEW_CHANGED')
    fail(rejectedRun, 'WORKSPACE_FORBIDDEN')
    fail(
      rejectedProject,
      surface === 'desktop-preload' ? 'FLOW_PROJECT_INACTIVE' : 'ACTIVE_PROJECT_REQUIRED'
    )
    const reread = await attempt(surface, 'discover', scope)
    assert.equal(reread.status, 'completed')
    assert.deepEqual(reread.data, empty)
    assert.equal(signature(projectId), original)
    assert.equal(signature(foreign), other)
    assert.equal(req(), startRequests)
    steps.push({
      surface,
      first: d.data,
      absent: i.data,
      foreignNode: rejectedPreview.error?.code,
      foreignRun: rejectedRun.error?.code,
      foreignProject: rejectedProject.error?.code,
      repeated: reread.data,
      unchanged: [signature(projectId) === original, signature(foreign) === other],
      supplier: [startRequests, req()]
    })
  }
  const actualWriter = store
    .byTask(projectId, a.taskId)
    ?.config.graph?.nodes.filter((n) => n.nodeId.endsWith('-writer'))
  assert.equal(actualWriter?.length, 1)
  await verifyD5NoStaleScreen(win, a.rootNodeId, actualWriter![0].nodeId, directory, mark)
  assert.equal(signature(projectId), original)
  assert.equal(signature(foreign), other)
  assert.equal(req(), startRequests)
  mark('restart-continuity')
  if (phase === 'execute')
    writeFileSync(
      join(directory, 'd5-private-checkpoint.json'),
      JSON.stringify({ pid: process.pid, scope, startRequests, foreign })
    )
  else {
    const saved = read(directory, 'd5-private-checkpoint.json') as {
      pid: number
      scope: unknown
      startRequests: number
      foreign: string
    }
    assert.ok(Number.isSafeInteger(saved.pid) && saved.pid > 0)
    assert.notEqual(process.pid, saved.pid)
    assert.deepEqual(scope, saved.scope)
    assert.equal(saved.foreign, foreign)
    assert.equal(startRequests, saved.startRequests)
  }
  mark('complete')
  writeFileSync(
    join(directory, `d5-${phase}.json`),
    JSON.stringify(
      {
        phase,
        surfaces: steps,
        perEntrance: [
          'discover-empty',
          'inspect-absent',
          'foreign-node-preview-denied',
          'foreign-run-denied',
          'inactive-project-denied',
          'repeat-discover-empty'
        ],
        businessStateUnchanged: true,
        additionalProviderRequests: req() - startRequests,
        independentRestart: phase === 'reopen',
        nativeEmptyStudioOpenClose: true,
        nativeWorkspaceFeatureReady: true,
        positiveStalePreview: false,
        humanApproval: false
      },
      null,
      2
    )
  )
}
