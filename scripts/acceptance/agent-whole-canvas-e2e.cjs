// Native opt-in smoke: real Electron with CLI, core MCP and independent full stdio MCP.
// Only local text nodes in a fresh temporary profile. Never starts a model or a paid channel.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { cli, key, launchApp, mcpOk, ok, startMcp } = require('./lib/e2e-transport.cjs')
const { startWireClient } = require('./lib/mcp-wire-client.cjs')
const { qaOutputPath } = require('../qa-output.cjs')

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fc-qa-whole-canvas-'))
  const output = qaOutputPath('qa/local-agent-access/whole-canvas/native-receipt.json')
  const previous = process.env.CANVAS_MCP_PROFILE
  const evidence = { status: 'running', fixture: 'fresh-profile-text-only', checks: [] }
  let desktop, core, full
  try {
    process.env.CANVAS_MCP_PROFILE = 'core'
    desktop = await launchApp(dir, '[TEST] Agent whole canvas')
    core = await startMcp(dir, desktop)
    full = await startWireClient(dir)
    const plain = async (operation, input) => ok(await cli(dir, operation.split('.'), input), operation)
    const sdk = async (operation, input) => {
      const result = await core.client.callTool({ name: 'canvas_ops_call', arguments: { operationId: operation, input, idempotencyKey: key() } })
      return mcpOk(result.structuredContent, operation)
    }
    const wire = async (operation, input) => mcpOk(await full.call(operation, input), operation)
    const projectId = (await plain('project.create', { name: 'QA 51 isolated text nodes' })).meta.id
    await plain('project.open', { projectId })
    const graph = () => plain('graph.get', { projectId, view: 'persisted' })
    const initial = await graph()
    assert.equal(initial.total, 0, 'QA must start on a pristine canvas')
    const created = await plain('graph.patch', {
      projectId, expectedGraphVersion: initial.graphVersion,
      ops: Array.from({ length: 51 }, (_, n) => ({
        action: 'node.create', ref: 'item' + n, nodeType: 'text', title: 'QA ' + n,
        text: 'local value ' + n, x: (n % 8) * 380, y: Math.floor(n / 8) * 300
      }))
    })
    const ids = created.created.map(item => item.nodeId)
    assert.equal(new Set(ids).size, 51)
    const refused = await cli(dir, ['node', 'execute'], { projectId, expectedGraphVersion: created.graphVersion, mode: 'subgraph', nodeIds: ids })
    assert.equal(refused.response.error.code, 'INVALID_INPUT')
    const submit = async () => {
      const plan = await sdk('graph.runPlan', { projectId })
      assert.equal(plan.nodeCount, 51)
      assert.equal(plan.edgeCount, 0)
      return plain('graph.execute', { projectId, expectedGraphVersion: plan.graphVersion, expectedScopeHash: plan.scopeHash })
    }
    const first = await submit()
    assert.equal(first.mode, 'canvas')
    const completed = await wire('run.wait', { projectId, taskId: first.taskId, timeoutMs: 30000 })
    assert.equal(completed.state, 'completed')
    assert.equal(completed.nodeCount, 51)
    // Read per-node run records from the actual mounted editor (not the input text, which existed before running).
    const records = await desktop.page.evaluate((nodeIds) => nodeIds.map(id => {
      const raw = window.__canvasEditor?.getShape(id)?.meta?.nodeRun
      const record = typeof raw === 'string' ? JSON.parse(raw) : raw
      return { status: record?.status, runId: record?.runId }
    }), ids)
    assert(records.every(r => r.status === 'success' && typeof r.runId === 'string'))
    assert.equal(new Set(records.map(r => r.runId)).size, 1)
    evidence.checks.push({ taskId: first.taskId, state: completed.state, successfulNodes: records.length, engineRuns: 1 })

    // A local blank text source opens the real input dialog. Cancel while it is waiting:
    // no timer race against a fast graph, and no simulated provider or auto-approved payment.
    await plain('graph.patch', { projectId, expectedGraphVersion: (await graph()).graphVersion,
      ops: [{ action: 'node.update', nodeId: ids[0], text: '' }] })
    const second = await submit()
    assert.notEqual(second.taskId, first.taskId)
    const prompt = desktop.page.getByRole('button', { name: '取消运行', exact: true })
    await prompt.waitFor({ state: 'visible', timeout: 10000 })
    const stop = await sdk('run.cancel', { projectId, taskId: second.taskId })
    assert.equal(stop.taskId, second.taskId)
    const cancelled = await wire('run.wait', { projectId, taskId: second.taskId, timeoutMs: 10000 })
    assert.equal(cancelled.state, 'cancelled')
    await prompt.waitFor({ state: 'hidden', timeout: 5000 })
    assert.equal((await plain('run.get', { projectId, taskId: first.taskId })).state, 'completed')
    evidence.checks.push({ taskId: second.taskId, state: cancelled.state, nodeCount: cancelled.nodeCount, inputDialogDismissed: true })
    evidence.status = 'passed'
  } catch (e) {
    evidence.status = 'failed'
    evidence.error = String(e.message ?? e).slice(0, 1500)
    throw e
  } finally {
    if (previous === undefined) delete process.env.CANVAS_MCP_PROFILE
    else process.env.CANVAS_MCP_PROFILE = previous
    full?.close()
    await core?.close().catch(() => undefined)
    await desktop?.app.close().catch(() => undefined)
    await fs.mkdir(path.dirname(output), { recursive: true })
    await fs.writeFile(output, JSON.stringify(evidence, null, 2))
    await fs.rm(dir, { recursive: true, force: true })
  }
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1 })
