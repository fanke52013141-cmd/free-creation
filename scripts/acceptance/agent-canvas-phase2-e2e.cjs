/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Native desktop probe only: use a new profile and bundled fake assets; never invoke a generator.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { cli, key, launchApp, mcpOk, ok, root, startMcp } = require('./lib/e2e-transport.cjs')
const { startWireClient } = require('./lib/mcp-wire-client.cjs')
const { qaOutputPath } = require('../qa-output.cjs')

async function run() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fc-phase2-canvas-'))
  const destination = qaOutputPath('qa/local-agent-access/phase2/receipt.json')
  const report = { status: 'running', checks: [], paidCalls: 0 }
  const previousProfile = process.env.CANVAS_MCP_PROFILE
  process.env.CANVAS_MCP_PROFILE = 'core'
  let desktop, core, full
  try {
    desktop = await launchApp(dir, '[TEST] External Agent canvas phase 2')
    core = await startMcp(dir, desktop)
    full = await startWireClient(dir)
    const throughCli = async (operation, input) => ok(await cli(dir, operation.split('.'), input), operation)
    const throughCore = async (operation, input) => {
      const reply = await core.client.callTool({
        name: 'canvas_ops_call',
        arguments: { operationId: operation, input, idempotencyKey: key() }
      })
      return mcpOk(reply.structuredContent, operation)
    }
    const throughFull = async (operation, input) => mcpOk(await full.call(operation, input), operation)
    const projectId = (await throughCli('project.create', { name: 'QA canvas materials' })).meta.id
    await throughCli('project.open', { projectId })
    const graph = (view) => throughFull('graph.get', { projectId, view })
    const before = await graph('persisted')
    const authorized = path.join(dir, 'agent-exports')
    await fs.mkdir(authorized, { recursive: true })
    async function register(file, name) {
      const filePath = path.join(authorized, path.basename(file))
      await fs.copyFile(path.join(root, 'qa-fixtures', 'media', file), filePath)
      return (await throughCli('media.import', { projectId, filePath, name })).mediaId
    }
    const imageId = await register('images/I-A.png', 'QA image')
    const videoId = await register('video/V-SILENT.mp4', 'QA video')
    const items = [
      { kind: 'text', ref: 'copy', text: 'Fixture copy', x: 0, y: 80 },
      { kind: 'media', ref: 'photo', mediaId: imageId, x: 400, y: 80 },
      { kind: 'media', ref: 'clip', mediaId: videoId, x: 800, y: 80 }
    ]
    const plan = await throughCore('media.planPlacement', { projectId, items })
    assert.equal(plan.patch.expectedGraphVersion, before.graphVersion)
    assert.deepEqual(plan.patch.ops.map((item) => item.nodeType), ['text', 'image', 'video-asset'])
    assert.equal((await graph('persisted')).nodes.length, before.nodes.length, 'planning wrote canvas nodes')
    const applied = await throughCli('graph.patch', plan.patch)
    assert.equal(applied.saved, true)
    assert.equal(applied.applied.nodeCreated, 3)
    const ids = new Map(applied.created.map(({ ref, nodeId }) => [ref, nodeId]))
    const persisted = await graph('persisted')
    assert.equal(persisted.graphVersion, applied.graphVersion)
    for (const item of items) {
      const view = persisted.nodes.find(({ nodeId }) => nodeId === ids.get(item.ref))
      assert(view, 'missing persisted node ' + item.ref)
      assert.deepEqual([view.x, view.y], [item.x, item.y])
      if (item.kind === 'media') assert.equal(view.mediaId, item.mediaId)
    }
    const text = (await throughFull('node.get', { projectId, nodeId: ids.get('copy') })).node.text
    assert.equal(text, items[0].text)
    report.checks.push('CLI registers controlled files; core MCP plans without writes; one CLI patch seals text/image/video; full MCP reads exact saved positions and asset IDs')

    const type = await throughCore('node.type.get', { typeId: 'image-crop' })
    assert(type.configContract?.schema?.properties?.rect, 'crop config not discoverable')
    const cropConfig = { version: 1, mode: 'rect', rect: { x: 0.1, y: 0.1, width: 0.6, height: 0.6 } }
    const invalid = { action: 'node.create', ref: 'crop', nodeType: 'image-crop', x: 1200, y: 80,
      config: { ...cropConfig, rect: { ...cropConfig.rect, width: -1 } } }
    const denied = await cli(dir, ['graph', 'patch'], {
      projectId, expectedGraphVersion: persisted.graphVersion, ops: [invalid]
    })
    assert.equal(denied.response?.error?.code, 'CONFIG_INVALID')
    assert.equal((await graph('persisted')).graphVersion, persisted.graphVersion, 'invalid crop changed revision')
    const crop = await throughCli('graph.patch', {
      projectId, expectedGraphVersion: persisted.graphVersion, ops: [{ ...invalid, config: cropConfig }]
    })
    const cropId = crop.created[0].nodeId
    assert.deepEqual((await throughFull('node.get', { projectId, nodeId: cropId })).node.config.rect, cropConfig.rect)
    report.checks.push('crop schema discovery, invalid config atomic rejection, valid config saved and read back')

    // Use the real editor's own selection setter via the repository debug hook; this is not a pointer-gesture test.
    const expected = [ids.get('photo'), cropId]
    await desktop.page.waitForFunction((picked) => {
      const editor = window.__canvasEditor
      return Boolean(editor && picked.every((id) => editor.getShape(id)))
    }, expected)
    await desktop.page.evaluate((picked) => window.__canvasEditor.setSelectedShapes(picked), expected)
    const selected = await throughFull('canvas.selection.get', { projectId })
    assert.deepEqual(selected.items.map(({ kind, id }) => [kind, id]).sort(),
      expected.map((id) => ['node', id]).sort())
    assert.equal(selected.ignoredCount, 0)
    assert.equal(selected.graphVersion, crop.graphVersion)
    await desktop.page.evaluate(() => window.__canvasEditor.setSelectedShapes([]))
    assert.deepEqual((await throughCore('canvas.selection.get', { projectId })).items, [])
    assert.equal((await graph('persisted')).graphVersion, crop.graphVersion, 'selection changed saved graph')
    report.checks.push('full MCP reads only real selection; core MCP reads cleared selection; saved graph unchanged')
    report.status = 'passed'
  } catch (error) {
    report.status = 'failed'
    report.error = String(error?.message ?? error).slice(0, 1200)
    throw error
  } finally {
    if (previousProfile === undefined) delete process.env.CANVAS_MCP_PROFILE
    else process.env.CANVAS_MCP_PROFILE = previousProfile
    if (full) full.close()
    await core?.close().catch(() => undefined)
    await desktop?.app.close().catch(() => undefined)
    await fs.mkdir(path.dirname(destination), { recursive: true })
    await fs.writeFile(destination, JSON.stringify(report, null, 2))
    await fs.rm(dir, { recursive: true, force: true })
  }
}

if (require.main === module) run().catch((error) => { console.error(error.message); process.exitCode = 1 })
