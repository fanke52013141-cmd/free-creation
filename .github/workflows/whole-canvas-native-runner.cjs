// Run from repository root with a built development desktop, local IPC, Node >= 22.13,
// and a graphical session. Production CLI, SDK/core and independent full-profile MCP;
// the app, SQLite and per-node execution records are real. No model nodes or credentials.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { randomUUID } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { cli, key, ok, mcpOk, launchApp, startMcp, sleep } = require('./lib/e2e-transport.cjs')
const { startWireClient } = require('./lib/mcp-wire-client.cjs')
const { qaOutputPath } = require('../qa-output.cjs')

const rootCount = 51
function fixture(nonce) {
  const ops = Array.from({ length: rootCount }, (_, i) => ({
    action: 'node.create', ref: 'source' + i, nodeType: 'text', title: 'QA ' + i,
    x: (i % 9) * 400, y: Math.floor(i / 9) * 300, text: JSON.stringify({ nonce, index: i })
  }))
  ops.push({ action: 'node.create', ref: 'result', nodeType: 'json', x: 3600, y: 1500, text: '' })
  ops.push({ action: 'edge.create', from: { nodeId: 'source50', portId: 'out-text' },
    to: { nodeId: 'result', portId: 'in-text' } })
  return ops
}
const submitInput = (plan) => ({
  projectId: plan.projectId, expectedGraphVersion: plan.graphVersion, expectedScopeHash: plan.scopeHash
})
function checkScope(row, plan) {
  for (const name of ['projectId', 'mode', 'graphVersion', 'scopeHash', 'nodeCount', 'edgeCount']) {
    assert.equal(row[name], plan[name], 'scope mismatch: ' + name)
  }
  assert.equal(row.mode, 'canvas')
  assert.equal(Object.hasOwn(row, 'nodeIds'), false, 'must not encode an explicit-target run')
}
async function poll(read, passes, label) {
  const deadline = Date.now() + 60000
  do {
    const value = await read()
    if (passes(value)) return value
    await sleep(150)
  } while (Date.now() < deadline)
  throw new Error('Timeout: ' + label)
}
async function seedFreshProject(request, projectId, ops, assertNoTasks, evidence) {
  const latestEmpty = async () => {
    const graph = ok(await request('graph.get', { projectId, view: 'latest' }), 'fixture graph.get latest')
    assert.equal(graph.projectId, projectId)
    assert.equal(graph.view, 'latest', 'fixture requires the active desktop, not a persisted fallback')
    assert.equal(graph.total, 0, 'fixture canvas is no longer empty')
    for (const relation of ['nodes', 'edges', 'groups', 'backdrops']) {
      assert.equal(graph.pages[relation].total, 0, 'unexpected fixture ' + relation)
      assert.deepEqual(graph[relation], [], 'unexpected fixture ' + relation)
    }
    assertNoTasks()
    return graph
  }
  const original = await latestEmpty()
  evidence.initialGraphVersion = original.graphVersion
  const apply = (expectedGraphVersion) => {
    evidence.patchAttempts = (evidence.patchAttempts ?? 0) + 1
    return request('graph.patch', { projectId, expectedGraphVersion, ops, autoLayout: false })
  }
  const first = await apply(original.graphVersion)
  if (first.code === 0) return ok(first, 'initial fixture graph.patch')

  // The first patch can flush a newly mounted blank snapshot before its CAS.
  // Retry only an explicit pre-admission desktop rejection; never an unknown outcome.
  const failure = first.response?.error
  const newer = failure?.currentGraphVersion
  if (!Number.isInteger(first.code) || first.response?.status !== 'failed' ||
      failure?.code !== 'REVISION_CONFLICT' || failure.phase !== 'desktop-handshake' ||
      !Number.isSafeInteger(newer) || newer <= original.graphVersion) {
    return ok(first, 'initial fixture graph.patch')
  }
  evidence.firstRejection = { code: failure.code, phase: failure.phase, graphVersion: newer }
  const current = await latestEmpty()
  assert.equal(current.unsaved, false, 'fixture snapshot not settled after first rejection')
  assert.equal(current.graphVersion, newer, 'fixture changed again after first rejection')
  return ok(await apply(current.graphVersion), 'one guarded fixture graph.patch retry')
}
function rowsFor(dir, projectId) {
  const db = new DatabaseSync(path.join(dir, 'app.db'), { readOnly: true })
  try {
    return {
      runs: db.prepare('SELECT id, status, mode FROM external_runs WHERE project_id = ? ORDER BY id')
        .all(projectId).map((r) => ({ ...r })),
      providerJobs: db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?').get(projectId).n
    }
  } finally { db.close() }
}
async function readSavedNodes(dir, projectId) {
  const data = JSON.parse(await fs.readFile(path.join(dir, 'projects', projectId, 'project.json'), 'utf8'))
  assert.equal(data.meta.id, projectId)
  return data.tldrawSnapshot?.store ?? {}
}
function records(store, ids) {
  return ids.map((id) => {
    const meta = store[id]?.meta
    return { id, status: meta?.nodeRun?.status, runId: meta?.nodeRun?.runId,
      executionId: meta?.nodeRun?.nodeExecutionId, history: meta?.nodeRunHistory?.length ?? 0 }
  })
}
async function run() {
  const nonce = randomUUID()
  const output = qaOutputPath('qa/local-agent-access/whole-canvas/desktop-receipt.json')
  await fs.mkdir(path.dirname(output), { recursive: true })
  const report = { status: 'running', stage: 'open-desktop', setup: {}, checks: [], traces: [] }
  const save = () => fs.writeFile(output, JSON.stringify(report, null, 2))
  await save()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fc-whole-canvas-e2e-'))
  let desktop, sdk, full
  const previous = process.env.CANVAS_MCP_PROFILE
  process.env.CANVAS_MCP_PROFILE = 'core'
  async function open() {
    desktop = await launchApp(dir, '[TEST] Agent whole-canvas acceptance')
    sdk = await startMcp(dir, desktop)
    full = await startWireClient(dir)
  }
  async function close() {
    if (full) { full.close(); full = undefined }
    if (sdk) { await sdk.close(); sdk = undefined }
    if (desktop) { await desktop.app.close(); desktop = undefined }
  }
  const request = (op, input) => cli(dir, op.split('.'), input)
  const command = async (op, input) => ok(await request(op, input), op)
  const rawCore = async (op, input, token = key()) => (await sdk.client.callTool({
    name: 'canvas_ops_call', arguments: { operationId: op, input, idempotencyKey: token }
  })).structuredContent
  const core = async (op, input, token) => mcpOk(await rawCore(op, input, token), op)
  const wire = async (op, input) => mcpOk(await full.call(op, input), op)
  const terminal = (op, input) => poll(
    () => op('run.wait', { ...input, timeoutMs: 4000 }),
    (r) => ['completed', 'failed', 'cancelled'].includes(r.state), 'run terminal'
  )
  try {
    await open()
    report.stage = 'create-and-open-project'
    const projectId = (await command('project.create', { name: 'QA whole-canvas ' + nonce })).meta.id
    await command('project.open', { projectId })
    const project = { projectId }
    report.stage = 'write-initial-fixture'
    const added = await seedFreshProject(request, projectId, fixture(nonce), () => {
      assert.deepEqual(rowsFor(dir, projectId), { runs: [], providerJobs: 0 })
    }, report.setup)
    assert.deepEqual(added.applied, {
      nodeCreated: 52, nodeUpdated: 0, nodeDeleted: 0, edgeCreated: 1, edgeDeleted: 0
    })
    const ids = added.created.map((n) => n.nodeId)
    assert.equal(ids.length, 52)
    assert.equal(new Set(ids).size, 52)
    report.setup.writtenGraphVersion = added.graphVersion
    report.stage = 'plan-and-check-explicit-limit'
    const sink = added.created.find((n) => n.ref === 'result').nodeId
    const outputAtSink = () => wire('output.get', { ...project, nodeId: sink })
    assert.equal((await outputAtSink()).outputs.length, 0)
    const plan = await command('graph.runPlan', project)
    assert.equal(plan.nodeCount, 52)
    assert.equal(plan.edgeCount, 1)
    assert.deepEqual(await wire('graph.runPlan', project), plan)
    assert.deepEqual(rowsFor(dir, projectId), { runs: [], providerJobs: 0 })
    const explicit = await cli(dir, ['node', 'execute'], { ...project, expectedGraphVersion: plan.graphVersion,
      nodeIds: ids.slice(0, rootCount), mode: 'subgraph' })
    assert.notEqual(explicit.code, 0)
    assert.equal(explicit.response?.error?.code, 'INVALID_INPUT', 'targeted-run limit changed')
    assert.deepEqual(rowsFor(dir, projectId), { runs: [], providerJobs: 0 })
    report.stage = 'submit-and-observe-whole-run'
    const idem = key()
    const submitted = await core('graph.execute', submitInput(plan), idem)
    assert(submitted.accepted && submitted.taskId)
    checkScope(submitted, plan)
    const replay = await core('graph.execute', submitInput(plan), idem)
    assert.equal(replay.taskId, submitted.taskId, 'same intent was resubmitted')
    const id = { ...project, taskId: submitted.taskId }
    const done = await terminal(wire, id)
    assert.equal(done.state, 'completed', JSON.stringify(done))
    assert.equal(done.taskId, id.taskId)
    checkScope(done, plan)
    report.stage = 'verify-first-run-durability'
    const projected = await poll(outputAtSink, (r) => r.outputs.some((p) => p.portId === 'out-json'),
      'persisted JSON output')
    assert.equal(projected.outputSource, 'run')
    assert.deepEqual(projected.outputs.find((v) => v.portId === 'out-json')?.json, { nonce, index: 50 })
    const first = await poll(
      async () => records(await readSavedNodes(dir, projectId), ids),
      (rs) => rs.every((r) => r.status === 'success' && r.history === 1 && r.executionId && r.runId),
      'all 52 nodes have one committed success on disk'
    )
    assert.equal(new Set(first.map((r) => r.runId)).size, 1, 'execution was split into multiple workflows')
    assert.equal(new Set(first.map((r) => r.executionId)).size, 52, 'execution identity missing or reused')
    assert.deepEqual(rowsFor(dir, projectId), {
      runs: [{ id: id.taskId, status: 'completed', mode: 'canvas' }], providerJobs: 0
    })
    report.traces.push({ taskId: id.taskId, digest: plan.scopeHash, state: 'completed',
      roots: rootCount, successfulNodes: first.length, engineRunId: first[0].runId, externalTaskRows: 1 })
    report.checks.push('51 independent roots and one downstream result: all 52 actually executed once; CLI/core/full saw one ticket and the expected persisted output.')
    await save()

    // A deliberately empty text node makes the actual desktop input dialog wait. No time race,
    // model, paid confirmation, simulated delay, paid provider or synthetic task report is involved.
    report.stage = 'add-cancellation-gate'
    const clean = await poll(() => wire('graph.get', { ...project, view: 'latest' }),
      (r) => !r.unsaved, 'canvas saved before second edit')
    const plus = await command('graph.patch', { ...project, expectedGraphVersion: clean.graphVersion,
      ops: [{ action: 'node.create', ref: 'gate', nodeType: 'text', title: 'QA 待填输入',
        text: '', x: 3800, y: 0 }], autoLayout: false })
    const gate = plus.created.find((n) => n.ref === 'gate').nodeId
    const secondPlan = await wire('graph.runPlan', project)
    assert.equal(secondPlan.nodeCount, 53)
    assert.notEqual(secondPlan.scopeHash, plan.scopeHash)
    report.stage = 'observe-and-cancel-gui-input'
    const second = await command('graph.execute', submitInput(secondPlan))
    assert(second.accepted && second.taskId !== id.taskId)
    checkScope(second, secondPlan)
    const secondId = { ...project, taskId: second.taskId }
    const modal = desktop.page.getByRole('dialog', { name: '补充运行输入' })
    await modal.waitFor({ state: 'visible', timeout: 20000 })
    await modal.getByText('QA 待填输入', { exact: false }).first().waitFor({ state: 'visible', timeout: 5000 })
    const live = await core('run.get', secondId)
    assert(['accepted', 'running'].includes(live.state), JSON.stringify(live))
    const cancel = await wire('run.cancel', secondId)
    assert.equal(cancel.taskId, second.taskId)
    const stopped = await terminal(core, secondId)
    assert.equal(stopped.state, 'cancelled', JSON.stringify(stopped))
    checkScope(stopped, secondPlan)
    await modal.waitFor({ state: 'hidden', timeout: 5000 })
    report.traces.push({ taskId: second.taskId, digest: secondPlan.scopeHash,
      cancelResponse: cancel.state, state: stopped.state, dialogDismissed: true })
    report.stage = 'restart-and-verify-durable-receipts'
    await close()
    await open()
    for (const [task, target, state] of [[submitted, plan, 'completed'], [second, secondPlan, 'cancelled']]) {
      const got = await core('run.get', { ...project, taskId: task.taskId })
      assert.equal(got.taskId, task.taskId)
      assert.equal(got.state, state)
      checkScope(got, target)
    }
    const persisted = await readSavedNodes(dir, projectId)
    assert.deepEqual(records(persisted, ids), first, 'cancelled run overwrote or executed previous nodes')
    assert(persisted[gate], 'missing saved input node')
    assert.equal(persisted[gate].meta?.nodeRun?.runId, undefined, 'input gate ran despite cancellation')
    assert.deepEqual((await outputAtSink()).outputs.find((v) => v.portId === 'out-json')?.json, { nonce, index: 50 })
    const receipt = rowsFor(dir, projectId)
    assert.deepEqual(receipt.runs, [
      { id: submitted.taskId, status: 'completed', mode: 'canvas' },
      { id: second.taskId, status: 'cancelled', mode: 'canvas' }
    ].sort((a, b) => a.id < b.id ? -1 : 1))
    assert.equal(receipt.providerJobs, 0)
    report.checks.push('One cancellation closed the GUI input dialog. After desktop restart, both terminal tickets, all prior outputs and exactly two ledger rows survived; zero provider jobs.')
    report.stage = 'complete'
    report.status = 'passed'
  } catch (error) {
    report.status = 'failed'
    report.error = String(error.message || error).slice(0, 1200)
    throw error
  } finally {
    if (previous === undefined) delete process.env.CANVAS_MCP_PROFILE
    else process.env.CANVAS_MCP_PROFILE = previous
    try { await close() } finally {
      await save()
      await fs.rm(dir, { force: true, recursive: true })
    }
  }
}
module.exports = { fixture, records, checkScope, seedFreshProject }
if (require.main === module) run().catch((error) => { console.error(error.message); process.exitCode = 1 })
