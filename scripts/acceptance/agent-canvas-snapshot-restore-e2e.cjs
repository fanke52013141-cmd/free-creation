/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Real development Electron, real CLI and MCP. Only an isolated profile and in-repo test media.
// No provider calls, no seeded DB, and no test seam to approve a restore.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { randomUUID } = require('node:crypto')
const { cli, key, launchApp, mcpOk, ok, root, sleep, startMcp } = require('./lib/e2e-transport.cjs')
const { startWireClient } = require('./lib/mcp-wire-client.cjs')
const { qaOutputPath } = require('../qa-output.cjs')
const { assertAbandonedProposal } = require('./lib/snapshot-restart-evidence.cjs')
const { withDeadline, hasLiveProcess, stopElectronTree } = require('./lib/snapshot-native-process.cjs')

const REQUEST = 'history.restore.request'
const STATUS = 'history.restore.status'
const SUPERSEDED = new Set(['stale', 'cancelled', 'blocked'])
const TERMINAL = new Set(['restored', ...SUPERSEDED, 'failed', 'unknown'])
const tag = {
  dlg: 'history-restore-preview',
  confirm: 'history-restore-confirm',
  cancel: 'history-restore-cancel',
  historyReceipt: 'history-restore-receipt',
  checkpoint: 'history-restore-checkpoint'
}

async function until(read, predicate, label, timeout = 25_000) {
  const deadline = Date.now() + timeout
  do {
    const data = await read()
    if (predicate(data)) return data
    await sleep(125)
  } while (Date.now() < deadline)
  throw new Error(label + '_TIMEOUT')
}

function hasSameContent(a, b) {
  const sort = (items, key) => [...items].sort((a, b) => a[key].localeCompare(b[key]))
  const pick = (graph) => ({
    nodes: sort(graph.nodes, 'nodeId'),
    edges: sort(graph.edges, 'edgeId'),
    groups: sort(graph.groups, 'groupId'),
    backdrops: sort(graph.backdrops, 'backdropId')
  })
  assert.deepEqual(pick(a), pick(b))
}

const edge = (from, to) => ({
  action: 'edge.create',
  from: { nodeId: from, portId: 'out-text' },
  to: { nodeId: to, portId: 'in-text' }
})

function counts(dir, projectId) {
  const db = new DatabaseSync(path.join(dir, 'app.db'), { readOnly: true })
  try {
    return {
      snapshots: db.prepare('SELECT COUNT(*) AS n FROM history_snapshots WHERE project_id = ?').get(projectId).n,
      providerJobs: db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?').get(projectId).n,
      externalRuns: db.prepare('SELECT COUNT(*) AS n FROM external_runs WHERE project_id = ?').get(projectId).n
    }
  } finally {
    db.close()
  }
}

const statusInput = ({ projectId, proposalId }) => ({ projectId, proposalId })

function assertIdentity(receipt, input) {
  assert.equal(receipt.projectId, input.projectId, 'receipt references different canvas')
  assert.equal(receipt.snapshotId, input.snapshotId, 'receipt references different snapshot')
  assert.equal(receipt.proposalId, input.proposalId, 'receipt references different proposal')
}

async function run() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fc-snapshot-restore-e2e-'))
  const reportPath = qaOutputPath('qa/local-agent-access/snapshot-restore/receipt.json')
  const fullScreenshot = path.join(path.dirname(reportPath), 'preview.png')
  const shortScreenshot = path.join(path.dirname(reportPath), 'preview-short-window.png')
  const report = { status: 'running', stage: 'boot', phase: null, checks: [], screenshots: [], providerJobs: null }
  const save = async () => {
    const staged = reportPath + '.tmp'
    await fs.writeFile(staged, JSON.stringify(report, null, 2))
    await fs.rename(staged, reportPath)
  }
  const phase = async (value) => {
    report.phase = value
    await save()
  }
  await fs.mkdir(path.dirname(reportPath), { recursive: true })
  await save()
  const prevProfile = process.env.CANVAS_MCP_PROFILE
  let desktop, sdk, wire
  process.env.CANVAS_MCP_PROFILE = 'core'
  async function boot() {
    let abandoned = false
    const launch = () => launchApp(dir, '[TEST] Free Creation native snapshot restore', undefined, {
      onLaunched(app) {
        // Retain ownership even if the first window, renderer or connection never becomes ready.
        if (abandoned) {
          // _electron.launch is itself bounded, but never let a late launch escape the fixture.
          if (hasLiveProcess(app)) void stopElectronTree(app).catch(() => undefined)
          throw new Error('SNAPSHOT_LATE_ELECTRON_LAUNCH')
        }
        desktop = { app }
      }
    })
    try {
      desktop = await withDeadline(launch, 'start-desktop', 75_000)
    } finally {
      abandoned = true
    }
    sdk = await connectWithin(() => startMcp(dir, desktop), 'start-sdk-mcp', 30_000)
    wire = await connectWithin(() => startWireClient(dir), 'start-wire-mcp', 95_000)
  }
  async function connectWithin(connect, label, timeout) {
    let expired = false
    try {
      return await withDeadline(async () => {
        const instance = await connect()
        if (expired) await instance.close()
        return instance
      }, label, timeout)
    } finally {
      expired = true
    }
  }
  async function closeClients() {
    try {
      if (wire) wire.close()
    } finally {
      wire = undefined
      const old = sdk
      sdk = undefined
      if (old) await withDeadline(() => old.close(), 'close-sdk-mcp', 10_000)
    }
  }
  async function close() {
    let failure
    try {
      await closeClients()
    } catch (error) {
      failure = error
    }
    if (desktop) {
      const old = desktop
      try {
        await withDeadline(() => old.app.close(), 'close-desktop', 12_000)
      } catch (error) {
        failure ??= error // Forced cleanup cannot make a graceful-close test pass.
        try {
          if (hasLiveProcess(old.app)) await stopElectronTree(old.app)
        } catch (stopError) {
          failure = new AggregateError([failure, stopError], 'SNAPSHOT_DESKTOP_CLEANUP_FAILED')
        }
      } finally {
        desktop = undefined
      }
    }
    if (failure) throw failure
  }
  const command = async (op, input) => ok(await cli(dir, op.split('.'), input), op)
  const coreRaw = async (op, input, idempotencyKey = key()) => (await sdk.client.callTool({
    name: 'canvas_ops_call',
    arguments: { operationId: op, input, idempotencyKey }
  }, undefined, { timeout: 35_000 })).structuredContent
  const core = async (op, input, idem) => mcpOk(await coreRaw(op, input, idem), op)
  const fullRaw = (op, input) => wire.call(op, input)
  const full = async (op, input) => mcpOk(await fullRaw(op, input), op)
  const click = async (target) => desktop.page.getByTestId(target).click({ timeout: 12_000 })
  const preview = () => desktop.page.getByTestId(tag.dlg)
  const waitPreview = async () => preview().waitFor({ state: 'visible', timeout: 15_000 })
  async function awaitApproval(input) {
    const ready = await until(() => full(STATUS, statusInput(input)),
      (value) => value.status === 'awaiting_confirmation' || TERMINAL.has(value.status),
      'DESKTOP_APPROVAL_READY')
    assertIdentity(ready, input)
    assert.equal(ready.status, 'awaiting_confirmation', 'restore cannot reach a valid approval')
    await waitPreview()
    await desktop.page.getByTestId(tag.confirm).waitFor({ state: 'visible', timeout: 8_000 })
  }
  async function terminal(input, drive = full) {
    const out = await until(() => drive(STATUS, statusInput(input)), (v) => TERMINAL.has(v.status), 'RESTORE_TERMINAL')
    assertIdentity(out, input)
    return out
  }
  let runFailure
  try {
    await boot()
    report.stage = 'setup-profile-a'
    const projectId = (await command('project.create', { name: 'QA 画布原位恢复' })).meta.id
    const another = (await command('project.create', { name: 'QA 独立画布' })).meta.id
    const scope = { projectId }
    const graph = (view = 'persisted', p = scope) => full('graph.get', { ...p, view })
    const loaded = () => desktop.page.waitForFunction(() => Boolean(window.__canvasEditor))
    const synced = () => until(async () => {
      const persisted = await graph()
      const live = await graph('latest')
      return { persisted, live }
    }, ({ persisted, live }) => !live.unsaved && persisted.graphVersion === live.graphVersion,
      'EDITOR_SYNCED').then(({ persisted }) => persisted)
    const history = () => full('history.list', scope)
    const openHistory = async () => {
      const saveButton = desktop.page.locator('.history-save-btn')
      if (!(await saveButton.isVisible())) {
        await desktop.page.getByRole('button', { name:'打开历史记录' }).click()
      }
      await saveButton.waitFor({ state:'visible' })
      return saveButton
    }
    async function manualSnapshot() {
      const previousIds = new Set((await history()).items.map((item) => item.snapshotId))
      await (await openHistory()).click()
      return until(async () => (await history()).items.find((item) => !previousIds.has(item.snapshotId)),
        Boolean, 'GUI_SNAPSHOT_CAPTURE')
    }
    const inputFor = (snapshotId) => ({ projectId, snapshotId, proposalId: randomUUID() })
    async function apply(ops) {
      const before = await synced()
      const result = await command('graph.patch', {
        ...scope, expectedGraphVersion: before.graphVersion, ops, autoLayout: false
      })
      assert.equal(result.saved, true)
      return result
    }
    async function snapshot(label) {
      const before = await synced()
      return command('history.snapshot.create', { ...scope, expectedGraphVersion: before.graphVersion, label })
    }
    async function ensure(graphBefore, countsBefore) {
      const actual = await graph()
      assert.equal(actual.graphVersion, graphBefore.graphVersion, 'unexpected saved graph revision')
      hasSameContent(actual, graphBefore)
      assert.deepEqual(counts(dir, projectId), countsBefore)
    }
    const openP = async (id) => {
      await command('project.open', { projectId: id })
      await loaded()
    }
    const register = async (name, fixture) => {
      const exportsDir = path.join(dir, 'agent-exports')
      await fs.mkdir(exportsDir, { recursive: true })
      const filePath = path.join(exportsDir, name + '.png')
      await fs.copyFile(path.join(root, 'qa-fixtures', 'media', fixture), filePath)
      return command('media.import', { ...scope, filePath, name })
    }
    const initialAnother = await graph('persisted', { projectId: another })
    await openP(projectId)
    // Initialized empty tldraw document is a legitimate one-time write, separate from the restores.
    const empty = await synced()
    assert.equal(empty.total, 0)
    const initialized = await command('project.save', { ...scope, expectedGraphVersion: empty.graphVersion })
    assert.equal(initialized.saved, true)
    const image = await register('snapshot-image', 'images/I-A.png')
    const otherImage = await register('snapshot-missing-image', 'images/I-W.png')
    assert.notEqual(image.mediaId, otherImage.mediaId, 'fixture requires two independent media objects')
    const create = await apply([
      { action:'node.create', ref:'outer', nodeType:'text', title:'QA 外部输入', x:0, y:0, text:'{"seed":1}' },
      { action:'node.create', ref:'relay', nodeType:'text', title:'QA 原位置', x:350, y:0 },
      { action:'node.create', ref:'parse', nodeType:'json', title:'QA JSON', x:700, y:0 },
      { action:'node.create', ref:'photo', nodeType:'image', title:'QA 素材', x:1050, y:0,
        media:{ mediaId:image.mediaId } },
      edge('outer','relay'), edge('relay','parse'),
      { action:'backdrop.create', backdropId:'shape:qa-snapshot-backdrop', nodeIds:['parse','photo'] },
      { action:'backdrop.update', backdropId:'shape:qa-snapshot-backdrop', title:'QA 原背景板' }
    ])
    const ids = Object.fromEntries(create.created.map(n => [n.ref, n.nodeId]))
    const target = await synced()
    const expectedCanvasId = target.projectId ?? projectId
    assert.equal(target.nodes.length, 4)
    assert.equal(target.edges.length, 2)
    assert.equal(target.backdrops[0]?.title, 'QA 原背景板')
    assert.equal(target.nodes.find(n => n.nodeId === ids.photo)?.mediaId, image.mediaId)
    const publishedId = 'qa-snapshot-' + randomUUID()
    const publishedVersion = '1.0'
    const plan = await full('composite.planFromSelection', {
      ...scope, nodeIds:[ids.relay,ids.parse], capabilityId:publishedId, name:'QA 不回退的已发布节点流',
      version:publishedVersion
    })
    assert.equal(plan.ok, true, 'cannot publish deterministic saved-flow fixture')
    const draft = await command('composite.draft.save', { manifest:plan.manifest })
    await command('composite.publish', { manifest:plan.manifest, expectedRevision:draft.revision })
    const flow = () => full('composite.get', { capabilityId:publishedId, version:publishedVersion })
    const fixedFlow = await flow()
    assert(fixedFlow.contentHash)
    const wanted = await manualSnapshot()
    assert.equal(wanted.restorable, true)
    const oldEntry = await command('history.restore.precheck', { ...scope, snapshotId:wanted.snapshotId })
    assert(oldEntry.blockers.includes('ACTIVE_PROJECT'), 'old on-disk restore got unlocked while open')
    await apply([
      { action:'node.update', nodeId:ids.relay, title:'QA 当前移动位置', x:400, y:95 },
      { action:'node.delete', nodeId:ids.photo },
      { action:'backdrop.update', backdropId:'shape:qa-snapshot-backdrop', title:'QA 当前背景板' },
      { action:'node.create', ref:'new', nodeType:'text', title:'QA 当前新增', x:1400, y:70, text:'nonempty' }
    ])
    const current = await synced()
    const initialCounts = counts(dir, projectId)

    report.stage = 'cancel-and-isolate'
    const cancelled = inputFor(wanted.snapshotId)
    const pending = await command(REQUEST, cancelled)
    assertIdentity(pending, cancelled)
    await awaitApproval(cancelled)
    await ensure(current, initialCounts)
    const wrongScope = await coreRaw(STATUS, { projectId: another, proposalId:cancelled.proposalId })
    assert(wrongScope?.error, 'a different canvas must not expose live restore status')
    await click(tag.cancel)
    assert.equal((await terminal(cancelled)).status, 'cancelled')
    await ensure(current, initialCounts)
    report.checks.push('CLI requested a real preview; cross-canvas status was denied; cancel added no history, task or graph revision.')

    report.stage = 'stale-preview'
    const stale = inputFor(wanted.snapshotId)
    assertIdentity(await full(REQUEST, stale), stale)
    await awaitApproval(stale)
    // Deliberately change the _real_ editor document while the modal is open without using a
    // protected click seam. No direct file/DB write; the actual delayed autosave must persist it.
    await desktop.page.evaluate((id) => {
      const active = window.__canvasEditor
      const card = active.getShape(id)
      if (!card || card.type !== 'node-card') throw new Error('QA_STALE_FIXTURE_NODE_MISSING')
      active.updateShape({ id, type: card.type, x: card.x + 137 })
    }, ids.relay)
    const edited = await until(synced, (value) =>
      value.nodes.find(n => n.nodeId === ids.relay)?.x === current.nodes.find(n => n.nodeId === ids.relay).x + 137,
    'USER_EDIT_PERSISTED')
    if (await preview().isVisible()) {
      const action = desktop.page.getByTestId(tag.confirm)
      if (await action.isVisible() && await action.isEnabled()) await click(tag.confirm)
    }
    const staleResult = await terminal(stale)
    assert(SUPERSEDED.has(staleResult.status), 'stale proposal did not refuse old authorization')
    await ensure(edited, initialCounts)
    if (await preview().isVisible()) await click(tag.cancel)
    await apply([{ action:'node.update', nodeId:ids.relay, x:current.nodes.find(n => n.nodeId === ids.relay).x }])
    const exactPreRestore = await synced()
    hasSameContent(exactPreRestore, current)
    report.checks.push('A real editor change during an open preview was autosaved; the stale proposal could not restore or add a checkpoint.')

    report.stage = 'confirm-and-replay'
    const approved = inputFor(wanted.snapshotId)
    const idem = key()
    assertIdentity(await core(REQUEST, approved, idem), approved)
    await awaitApproval(approved)
    await ensure(exactPreRestore, initialCounts)
    const repeat = await core(REQUEST, approved, idem)
    assertIdentity(repeat, approved)
    assert.equal(await preview().count(), 1, 'replay created a second dialog')
    assert.equal(await desktop.page.getByTestId(tag.confirm).isEnabled(), true)
    await desktop.page.screenshot({ path: fullScreenshot })
    report.screenshots.push('preview.png')
    const modal = preview()
    await desktop.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1024, 650))
    await modal.waitFor({ state:'visible' })
    await desktop.page.waitForFunction(() =>
      window.innerWidth > 0 && window.innerHeight > 0 &&
      window.innerWidth <= 1024 && window.innerHeight <= 650, undefined, { timeout: 7_000 })
    const button = await desktop.page.getByTestId(tag.confirm).boundingBox()
    const viewport = await desktop.page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }))
    assert(button && button.x >= 0 && button.y >= 0 && button.x + button.width <= viewport.w
      && button.y + button.height <= viewport.h, 'confirm button clipped in short window')
    await desktop.page.screenshot({ path: shortScreenshot })
    report.screenshots.push('preview-short-window.png')
    await click(tag.confirm)
    const done = await terminal(approved)
    assert.equal(done.status, 'restored')
    assert(done.checkpointSnapshotId && done.checkpointSnapshotId !== wanted.snapshotId)
    const after = await synced()
    assert.equal(after.projectId ?? projectId, expectedCanvasId)
    assert(after.graphVersion > exactPreRestore.graphVersion, 'restoring a historical version must still advance current revision')
    hasSameContent(after, target)
    hasSameContent(await graph('latest'), after)
    await desktop.page.waitForFunction(({id,title,board,restoredPhoto}) => {
      const edit = window.__canvasEditor
      return edit?.getShape(id)?.props?.title === title &&
        edit.getShape(board)?.props?.title === 'QA 原背景板' && Boolean(edit.getShape(restoredPhoto))
    }, { id:ids.relay, title:'QA 原位置', board:'shape:qa-snapshot-backdrop', restoredPhoto:ids.photo })
    const afterCounts = counts(dir, projectId)
    assert.equal(afterCounts.snapshots, initialCounts.snapshots + 1, 'successful restore must create one preceding checkpoint')
    assert.deepEqual(await core(STATUS, statusInput(approved)), done)
    assertIdentity(await core(REQUEST, approved, idem), approved)
    await ensure(after, afterCounts)
    assert.equal((await flow()).contentHash, fixedFlow.contentHash, 'restore changed published flow')
    hasSameContent(await graph('persisted', { projectId:another }), initialAnother)
    report.checks.push('Core SDK request plus one genuine Electron click restored 4 nodes, two edges, coordinates, media and background in place; replay created no additional checkpoint or graph revision.')

    report.stage = 'restart-reverse'
    await close()
    await boot()
    await openP(projectId)
    hasSameContent(await synced(), target)
    const checkpoint = (await history()).items.find(row => row.snapshotId === done.checkpointSnapshotId)
    assert(checkpoint?.restorable, 'reverse checkpoint did not survive native restart')
    const reverse = inputFor(checkpoint.snapshotId)
    assertIdentity(await full(REQUEST, reverse), reverse)
    await awaitApproval(reverse)
    await click(tag.confirm)
    const reversed = await terminal(reverse, core)
    assert.equal(reversed.status, 'restored')
    const returned = await synced()
    hasSameContent(returned, current)
    assert(returned.graphVersion > after.graphVersion)
    assert.equal((await flow()).contentHash, fixedFlow.contentHash)
    report.checks.push('After restart, history kept the checkpoint; independent full-profile MCP request and its own human approval reversed the operation.')
    const preThird = counts(dir, projectId)
    await openHistory()
    const receipt = desktop.page.getByTestId(tag.historyReceipt)
    await receipt.waitFor({ state: 'visible', timeout: 7_000 })
    await click(tag.checkpoint)
    await waitPreview()
    await ensure(returned, preThird)
    await click(tag.cancel)
    await preview().waitFor({ state: 'hidden', timeout: 7_000 })
    await ensure(returned, preThird)
    report.checks.push('The GUI receipt provided a discoverable return-to-checkpoint action; opening and dismissing it left the restored graph unchanged.')


    report.stage = 'already-at-target'
    const same = inputFor(checkpoint.snapshotId)
    const noChangeCounts = counts(dir, projectId)
    assertIdentity(await full(REQUEST, same), same)
    const nothing = await terminal(same)
    assert.equal(nothing.status, 'blocked')
    assert.equal(nothing.reason, 'NO_CHANGE')
    await ensure(returned, noChangeCounts)
    await click(tag.cancel)
    report.checks.push('An already-identical snapshot had no confirmation action; document revision, task counts and checkpoint count stayed unchanged.')

    report.stage = 'crash-before-confirm'
    await phase('open-unconfirmed-preview')
    const abandoned = inputFor(wanted.snapshotId)
    const stable = await synced()
    const stableCounts = counts(dir, projectId)
    assertIdentity(await full(REQUEST, abandoned), abandoned)
    await awaitApproval(abandoned)
    const interrupted = desktop
    await phase('hard-stop-electron-tree')
    await stopElectronTree(interrupted.app)
    desktop = undefined
    await phase('close-old-clients')
    await closeClients()
    await phase('relaunch-desktop')
    await boot()
    assert.notEqual(desktop.instanceId, interrupted.instanceId, 'desktop did not actually restart')
    await phase('reopen-project')
    await withDeadline(() => openP(projectId), 'reopen-project-after-hard-stop', 45_000)
    // Record which invariant was about to run, never the graph, path, IDs or IPC payload.
    // Keep the strict persisted-graph/version/count checks even when the preview cache was lost.
    await phase('check-unconfirmed-graph-read')
    const persistedAfterCrash = await graph()
    await phase('check-unconfirmed-revision')
    assert.equal(persistedAfterCrash.graphVersion, stable.graphVersion, 'unexpected saved graph revision')
    await phase('check-unconfirmed-content')
    hasSameContent(persistedAfterCrash, stable)
    await phase('check-unconfirmed-counts')
    assert.deepEqual(counts(dir, projectId), stableCounts)
    await phase('check-unconfirmed-dialog')
    assert.equal(await preview().isVisible(), false, 'crash retriggered a pending preview without a fresh request')
    await phase('check-unconfirmed-status-read')
    const lost = await fullRaw(STATUS, statusInput(abandoned))
    await phase('check-unconfirmed-status')
    assertAbandonedProposal(lost, abandoned)
    report.checks.push('Hard-stopping the isolated process with an open but unconfirmed preview left the original graph and history intact; no new authorization on restart.')

    report.stage = 'isolated-storage-refusal'
    await phase(null)
    const refused = inputFor(wanted.snapshotId)
    const beforeRefusal = await synced()
    const countBeforeRefusal = counts(dir, projectId)
    assertIdentity(await full(REQUEST, refused), refused)
    await awaitApproval(refused)
    const json = path.join(dir, 'projects', projectId, 'project.json')
    const originalBytes = await fs.readFile(json)
    const targetDir = json + '.tmp'
    // Deterministic real OS refusal, isolated to a disposable QA-only project. This is not
    // a test seam in the application, nor a claim about a physical disk failure or power loss.
    await fs.mkdir(targetDir)
    try {
      await click(tag.confirm)
      const rejected = await terminal(refused)
      assert.equal(rejected.status, 'failed', 'disk write failure was misreported as success/unknown')
      assert((await fs.readFile(json)).equals(originalBytes), 'failed restore changed the saved project bytes')
      const notApplied = await graph('latest')
      hasSameContent(notApplied, beforeRefusal)
      assert.equal((await graph()).graphVersion, beforeRefusal.graphVersion)
      const countAfterRefusal = counts(dir, projectId)
      assert.equal(countAfterRefusal.providerJobs, countBeforeRefusal.providerJobs)
      assert.equal(countAfterRefusal.externalRuns, countBeforeRefusal.externalRuns)
      assert.equal(countAfterRefusal.snapshots, countBeforeRefusal.snapshots + 1,
        'the actual preimage checkpoint should survive a known write failure')
    } finally {
      await fs.rmdir(targetDir).catch((error) => {
        if (error?.code !== 'ENOENT') throw error
      })
    }
    if (await preview().isVisible()) await click(tag.cancel)
    report.checks.push('A real OS refusal at project.json.tmp preserved original bytes, visible graph and revision; exactly one preceding checkpoint remained.')

    report.stage = 'missing-media'
    const addMissing = await apply([{ action:'node.create', ref:'missing', nodeType:'image',
      title:'QA 将删除的素材', x:1700, y:0, media:{mediaId:otherImage.mediaId} }])
    const missing = await snapshot('QA 有缺失素材的版本')
    await apply([{ action:'node.delete', nodeId:addMissing.created[0].nodeId }])
    await command('media.delete', { ...scope, mediaId:otherImage.mediaId })
    const notDeleted = await full('media.list', scope)
    assert(notDeleted.items.some(row => row.mediaId === image.mediaId))
    assert(!notDeleted.items.some(row => row.mediaId === otherImage.mediaId))
    const beforeMissing = await synced()
    const beforeMissingCounts = counts(dir, projectId)
    const blocked = inputFor(missing.snapshotId)
    const tried = await fullRaw(REQUEST, blocked)
    if (tried?.error) {
      assert(typeof tried.error.code === 'string' && /MEDIA|SNAPSHOT/.test(tried.error.code))
    } else {
      assertIdentity(mcpOk(tried, REQUEST), blocked)
      const result = await terminal(blocked)
      assert.equal(result.status, 'blocked')
    }
    if (await preview().isVisible()) {
      assert.equal(await desktop.page.getByTestId(tag.confirm).isEnabled().catch(() => false), false)
      await click(tag.cancel)
    }
    await ensure(beforeMissing, beforeMissingCounts)
    report.checks.push('Actual removal of a test-library media object blocked restoration without substituting a different file or making a new checkpoint.')
    report.stage = 'active-task-blocks-restore'
    await apply([{ action:'node.create', ref:'pending-input', nodeType:'text',
      title:'QA 等待输入的运行', x:1900, y:0, text:'' }])
    const runPlan = await full('graph.runPlan', scope)
    const run = await command('graph.execute', { ...scope,
      expectedGraphVersion:runPlan.graphVersion, expectedScopeHash:runPlan.scopeHash })
    assert(run.accepted && run.taskId)
    const waitInput = desktop.page.getByRole('dialog', { name: '补充运行输入' })
    await waitInput.waitFor({ state:'visible', timeout:20_000 })
    const restoreIdBefore = (await history()).total
    const whileActive = inputFor(wanted.snapshotId)
    const activeResult = await fullRaw(REQUEST, whileActive)
    if (activeResult?.error) {
      assert(/BUSY|OCCUP|RUN/.test(activeResult.error.code), 'unexpected active-task decision')
    } else {
      assert.equal((await terminal(whileActive)).status, 'blocked')
    }
    assert.equal((await history()).total, restoreIdBefore, 'busy restore created a checkpoint')
    const running = await full('run.get', { ...scope, taskId:run.taskId })
    assert(['accepted','running'].includes(running.state), 'restore silently stopped running canvas')
    await full('run.cancel', { ...scope, taskId:run.taskId })
    const cancelledRun = await until(() => full('run.get', { ...scope, taskId:run.taskId }),
      (r) => r.state === 'cancelled', 'INPUT_GATE_CANCELLED')
    assert.equal(cancelledRun.taskId, run.taskId)
    report.checks.push('During a real canvas run held at human input, restore blocked and did not auto-cancel; only the explicit normal cancel stopped the original run.')
    report.providerJobs = counts(dir, projectId).providerJobs
    assert.equal(report.providerJobs, 0)
    assert.equal(counts(dir, projectId).externalRuns, 1, 'restore created a workflow run; only one explicit run is expected')
    report.status = 'passed'
  } catch (error) {
    report.status = 'failed'
    const failure = String(error?.message ?? error)
    // Detailed Playwright or CLI text stays in restricted runner logs, never in public evidence.
    report.errorType = error?.name ?? 'Error'
    console.error('Snapshot restore stopped at', report.stage, failure.slice(0, 1200))
    runFailure = new Error('SNAPSHOT_RESTORE_' + report.stage, {cause:error})
  }
  if (prevProfile === undefined) delete process.env.CANVAS_MCP_PROFILE
  else process.env.CANVAS_MCP_PROFILE = prevProfile
  const recordCleanupFailure = (error) => {
    report.status = 'failed'
    report.cleanupFailed = true
    runFailure ??= error
  }
  await close().catch(recordCleanupFailure)
  await withDeadline(
    () => fs.rm(dir, { recursive: true, force: true, maxRetries: 2 }),
    'remove-isolated-profile',
    10_000
  ).catch(recordCleanupFailure)
  await save()
  if (runFailure) throw runFailure
}

if (require.main === module) run().catch((error) => {
  // A failed fixture may leave an unrelated automation IPC handle alive. Cleanup and receipt
  // have already run; finish red rather than waiting out the CI step or reporting a pass.
  require('node:fs').writeSync(2, String(error?.message ?? error).slice(0, 350) + '\n')
  process.exit(1)
})
