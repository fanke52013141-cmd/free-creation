/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Native desktop probe only: use a new profile and bundled fake assets; never invoke a generator.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const { DatabaseSync } = require('node:sqlite')
const path = require('node:path')
const { cli, key, launchApp, mcpOk, ok, root, startMcp } = require('./lib/e2e-transport.cjs')
const { startWireClient } = require('./lib/mcp-wire-client.cjs')
const { qaOutputPath } = require('../qa-output.cjs')

async function run() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fc-phase2-canvas-'))
  const destination = qaOutputPath('qa/local-agent-access/phase2/receipt.json')
  const report = { status: 'running', stage: 'launch', checks: [], metrics: {} }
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
    report.stage = 'snapshot-init'
    const opened = await throughCli('project.open', { projectId })
    assert.equal(opened.meta.id, projectId)
    assert.equal(opened.opened, true)
    const graph = (view) => throughFull('graph.get', { projectId, view })
    // New projects can have an empty persisted graph with no initial tldraw snapshot.
    // Let the real workbench flush that snapshot first. No write or conflict is retried.
    const initial = await graph('persisted')
    assert.equal(initial.projectId, projectId)
    assert.equal(initial.total, 0)
    const init = await throughCli('project.save', { projectId, expectedGraphVersion: initial.graphVersion })
    assert.equal(init.saved, true)
    const before = await graph('persisted')
    assert.equal(before.projectId, projectId)
    assert.equal(before.graphVersion, init.graphVersion)
    assert.equal(before.total, 0)
    assert.equal(before.unsaved, false)
    const disk = JSON.parse(await fs.readFile(path.join(dir, 'projects', projectId, 'project.json'), 'utf8'))
    assert.equal(disk.meta.id, projectId)
    assert.equal(disk.meta.graphVersion, init.graphVersion)
    assert.ok(disk.tldrawSnapshot?.store, 'fresh workbench snapshot not initialized')
    report.metrics.snapshotReady = true
    report.stage = 'media-import'
    const authorized = path.join(dir, 'agent-exports')
    await fs.mkdir(authorized, { recursive: true })
    async function register(file, name) {
      const filePath = path.join(authorized, path.basename(file))
      await fs.copyFile(path.join(root, 'qa-fixtures', 'media', file), filePath)
      return (await throughCli('media.import', { projectId, filePath, name })).mediaId
    }
    const imageId = await register('images/I-A.png', 'QA image')
    const videoId = await register('video/V-SILENT.mp4', 'QA video')
    assert(imageId && videoId && imageId !== videoId)
    report.metrics.registeredMedia = new Set([imageId, videoId]).size
    report.stage = 'placement-plan'
    const items = [
      { kind: 'text', ref: 'copy', text: 'Fixture copy', x: 0, y: 80 },
      { kind: 'media', ref: 'photo', mediaId: imageId, x: 400, y: 80 },
      { kind: 'media', ref: 'clip', mediaId: videoId, x: 800, y: 80 }
    ]
    const plan = await throughCore('media.planPlacement', { projectId, items })
    assert.equal(plan.patch.expectedGraphVersion, before.graphVersion)
    assert.deepEqual(plan.patch.ops.map((item) => item.nodeType), ['text', 'image', 'video-asset'])
    assert.equal((await graph('persisted')).nodes.length, before.nodes.length, 'planning wrote canvas nodes')
    report.stage = 'placement-apply'
    const applied = await throughCli('graph.patch', plan.patch)
    assert.equal(applied.saved, true)
    assert.equal(applied.applied.nodeCreated, 3)
    const ids = new Map(applied.created.map(({ ref, nodeId }) => [ref, nodeId]))
    const persisted = await graph('persisted')
    assert.equal(persisted.graphVersion, applied.graphVersion)
    assert.equal(persisted.total, 3)
    assert.equal(new Set(ids.values()).size, 3)
    report.metrics.placedNodes = persisted.total
    for (const item of items) {
      const view = persisted.nodes.find(({ nodeId }) => nodeId === ids.get(item.ref))
      assert(view, 'missing persisted node ' + item.ref)
      assert.deepEqual([view.x, view.y], [item.x, item.y])
      if (item.kind === 'media') assert.equal(view.mediaId, item.mediaId)
    }
    const text = (await throughFull('node.get', { projectId, nodeId: ids.get('copy') })).node.text
    assert.equal(text, items[0].text)
    report.checks.push('CLI registers controlled files; core MCP plans without writes; one CLI patch seals text/image/video; full MCP reads exact saved positions and asset IDs')

    report.stage = 'crop-schema'
    const type = await throughCore('node.type.get', { typeId: 'image-crop' })
    assert(type.configContract?.schema?.properties?.rect, 'crop config not discoverable')
    const cropConfig = { mode: 'rect', rect: { x: 0.1, y: 0.1, width: 0.6, height: 0.6 } }
    const invalid = { action: 'node.create', ref: 'crop', nodeType: 'image-crop', x: 1200, y: 80,
      config: { ...cropConfig, rect: { ...cropConfig.rect, width: -1 } } }
    report.stage = 'crop-invalid'
    const denied = await cli(dir, ['graph', 'patch'], {
      projectId, expectedGraphVersion: persisted.graphVersion, ops: [
        { action: 'node.create', ref: 'atomic-marker', nodeType: 'text', x: 1600, y: 80, text: 'must not persist' },
        invalid
      ]
    })
    assert.equal(denied.response?.error?.code, 'CONFIG_INVALID')
    const afterInvalid = await graph('persisted')
    assert.deepEqual(afterInvalid, persisted, 'invalid batch changed persisted graph')
    const live = await graph('latest')
    assert.equal(live.total, persisted.total)
    assert.deepEqual(live.nodes.map(n => n.nodeId).sort(), persisted.nodes.map(n => n.nodeId).sort())
    assert.equal(live.graphVersion, persisted.graphVersion)
    assert.equal(live.unsaved, false)
    report.metrics.invalidPatchDelta = afterInvalid.total - persisted.total
    report.stage = 'crop-valid'
    const crop = await throughCli('graph.patch', {
      projectId, expectedGraphVersion: persisted.graphVersion, ops: [{ ...invalid, config: cropConfig }]
    })
    const cropId = crop.created[0].nodeId
    assert.deepEqual((await throughFull('node.get', { projectId, nodeId: cropId })).node.config.rect, cropConfig.rect)
    report.checks.push('crop schema discovery, invalid config atomic rejection, valid config saved and read back')

    // Drive live selection through the real tldraw editor; this is not a pointer-gesture test.
    // Never return a fluent Editor object from page.evaluate: serializing the Editor is not part of the test.
    report.stage = 'selection-baseline'
    const baselinePersisted = await graph('persisted')
    const baselineLive = await graph('latest')
    const expected = [ids.get('photo'), cropId].sort()
    const observed = report.selectionEvidence = {
      expectedGraphVersion: crop.graphVersion,
      beforeLiveGraphVersion: baselineLive.graphVersion,
      beforePersistedGraphVersion: baselinePersisted.graphVersion
    }
    assert.equal(baselinePersisted.graphVersion, crop.graphVersion)
    assert.equal(baselineLive.graphVersion, crop.graphVersion)
    assert.equal(baselineLive.unsaved, false)
    assert.equal(baselinePersisted.total, 4)
    assert.equal(baselineLive.total, 4)
    assert.equal(expected.length, new Set(expected.filter(Boolean)).size)

    report.stage = 'selection-hook'
    await desktop.page.waitForFunction((picked) => {
      const editor = window.__canvasEditor
      return Boolean(editor && picked.every((id) => editor.getShape(id)?.type === 'node-card'))
    }, expected, { timeout: 10000 })

    report.stage = 'selection-editor-set'
    const editorSelected = await desktop.page.evaluate((picked) => {
      const editor = window.__canvasEditor
      editor.setSelectedShapes(picked)
      return [...editor.getSelectedShapeIds()]
    }, expected)
    observed.editorSelected = editorSelected.length
    assert.deepEqual(editorSelected.sort(), expected)

    report.stage = 'selection-mcp-full'
    const selected = await throughFull('canvas.selection.get', { projectId })
    report.stage = 'selection-mcp-full-verify'
    observed.fullSelected = selected.items.length
    observed.fullIgnored = selected.ignoredCount
    observed.fullGraphVersion = selected.graphVersion
    assert.equal(selected.projectId, projectId)
    assert.deepEqual(selected.items.map(({ kind, id }) => [kind, id]).sort(),
      expected.map((id) => ['node', id]))
    assert.equal(selected.ignoredCount, 0)
    assert.equal(selected.graphVersion, baselineLive.graphVersion)
    report.metrics.selected = selected.items.length

    report.stage = 'selection-editor-clear'
    const editorCleared = await desktop.page.evaluate(() => {
      const editor = window.__canvasEditor
      editor.setSelectedShapes([])
      return [...editor.getSelectedShapeIds()]
    })
    observed.editorCleared = editorCleared.length
    assert.deepEqual(editorCleared, [])

    report.stage = 'selection-mcp-core'
    const cleared = await throughCore('canvas.selection.get', { projectId })
    report.stage = 'selection-mcp-core-verify'
    observed.coreSelected = cleared.items.length
    observed.coreIgnored = cleared.ignoredCount
    observed.coreGraphVersion = cleared.graphVersion
    assert.equal(cleared.projectId, projectId)
    assert.deepEqual(cleared.items, [])
    assert.equal(cleared.ignoredCount, 0)
    assert.equal(cleared.graphVersion, baselineLive.graphVersion)
    report.metrics.afterClear = cleared.items.length

    report.stage = 'selection-unchanged'
    const afterSelection = await graph('persisted')
    const afterSelectionLive = await graph('latest')
    observed.afterLiveGraphVersion = afterSelectionLive.graphVersion
    observed.afterPersistedGraphVersion = afterSelection.graphVersion
    assert.deepEqual(afterSelection, baselinePersisted, 'selection changed saved graph')
    assert.deepEqual(afterSelectionLive, baselineLive, 'selection changed live graph')
    report.checks.push('full MCP reads only real selection; core MCP reads cleared selection; saved graph unchanged')
    report.stage = 'side-effects'
    const db = new DatabaseSync(path.join(dir, 'app.db'), { readOnly: true })
    try {
      report.metrics.providerJobs = db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?').get(projectId).n
      report.metrics.externalRuns = db.prepare('SELECT COUNT(*) AS n FROM external_runs WHERE project_id = ?').get(projectId).n
    } finally { db.close() }
    assert.equal(report.metrics.providerJobs, 0)
    assert.equal(report.metrics.externalRuns, 0)
    report.stage = 'done'
    report.status = 'passed'
  } catch (error) {
    report.status = 'failed'
    const message = String(error?.message ?? error)
    const code = message.match(/"code":"([A-Z][A-Z0-9_]{0,79})"/)?.[1] ?? error?.code
    report.errorCode = typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'FIXTURE_FAILED'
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
