/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Desktop acceptance for external Agent selection -> reusable node flow. No provider, paid model,
// pre-seeded database, mocked transport, or synthetic output. Run against a built development app.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

function acceptedOutput(wait, detailed, portId, expected) {
  assert.equal(wait.status, 'completed')
  assert.notEqual(wait.partial, true)
  assert.equal(detailed.run.status, 'completed')
  assert.notEqual(detailed.run.partial, true)
  assert.notEqual(detailed.run.manualSubmission, true)
  const key = 'out-' + portId
  for (const value of [wait.outputs?.[key], detailed.run.outputValues?.[key]]) {
    assert.equal(value?.kind, 'json', key + ' not a formal JSON output')
    assert.deepEqual(value.data, expected, key + ' wrong/lost/substituted input')
  }
}

function acceptedIdentity(accepted, wait, detail, expected) {
  assert.equal(accepted.runId, wait.runId, 'wait belongs to another run')
  assert.equal(detail.run.id, accepted.runId, 'detail belongs to another run')
  assert.equal(detail.run.capabilityId, expected.capabilityId, 'wrong saved flow')
  assert.equal(detail.run.capabilityVersion, expected.version, 'wrong published version')
  assert.equal(detail.run.contentHash, expected.contentHash, 'wrong snapshot bound to run')
  assert.notEqual(wait.manualSubmission, true, 'wait returned manually submitted outputs')
  return { runId: detail.run.id, capabilityId: detail.run.capabilityId,
    version: detail.run.capabilityVersion, contentHash: detail.run.contentHash }
}

// Native-only QA: an active blank canvas can have v0 without its first editor snapshot.
// Save the authoritative empty canvas explicitly, verify both views, never retry a write.
async function initializeBlank(drive, projectId) {
  const read = view => drive('graph.get', { projectId, view })
  const empty = (g, view) => {
    assert.equal(g.projectId,projectId); assert.equal(g.view,view)
    assert.equal(g.total,0)
    for (const k of ['nodes','edges','groups','backdrops']) assert.deepEqual(g[k],[])
    assert(Number.isSafeInteger(g.graphVersion) && g.graphVersion>=0)
  }
  const first = await read('latest')
  empty(first,'latest')
  const saved = await drive('project.save',{projectId,expectedGraphVersion:first.graphVersion})
  assert.equal(saved.saved,true)
  const disk = await read('persisted'), current = await read('latest')
  empty(disk,'persisted'); empty(current,'latest')
  assert(saved.graphVersion >= first.graphVersion && saved.graphVersion >= 1)
  assert.equal(disk.graphVersion,saved.graphVersion); assert.equal(current.graphVersion,saved.graphVersion)
  assert.equal(disk.unsaved,false); assert.equal(current.unsaved,false)
  return { graph:current, initial:first.graphVersion, saved:saved.graphVersion }
}

async function run() {
  const { key, cli, ok, launchApp, startMcp, mcpOk } = require('./lib/e2e-transport.cjs')
  const { qaOutputPath } = require('../qa-output.cjs')
  const reportPath = qaOutputPath('qa/local-agent-access/selection-flow/receipt.json')
  const report = { status: 'running', startedAt: new Date().toISOString(), checks: [], traces: [], initialization: {}, stage:'launch' }
  await fs.mkdir(path.dirname(reportPath), { recursive: true })
  const save = () => fs.writeFile(reportPath, JSON.stringify(report, null, 2))
  await save()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fc-selection-flow-'))
  const capabilityId = 'qa-' + randomUUID()
  const version = '1.0'
  const viaCli = async (op, input) => ok(await cli(dir, op.split('.'), input), op)
  let session, mcp, wire
  const viaMcp = async (op, input) => {
    // core profile: discoverable extended operations must use the same authorization as direct calls.
    const reply = await mcp.client.callTool({ name: 'canvas_ops_call', arguments: { operationId: op, input, idempotencyKey: key() } })
    return mcpOk(reply.structuredContent, op)
  }
  async function closeApp() {
    if (wire) { wire.close(); wire = undefined }
    if (mcp) { await mcp.close(); mcp = undefined }
    if (session) { await session.app.close(); session = undefined }
  }
  const previousProfile = process.env.CANVAS_MCP_PROFILE
  process.env.CANVAS_MCP_PROFILE = 'core'
  try {
    session = await launchApp(dir, '[TEST] Agent saved flow')
    mcp = await startMcp(dir, session)
    const source = (await viaCli('project.create', { name: 'QA flow source' })).meta.id
    await viaCli('project.open', { projectId: source })
    report.stage = 'source.initialize'
    const srcInit = await initializeBlank(viaCli,source)
    report.initialization.source = {initial:srcInit.initial,saved:srcInit.saved}
    const graph = srcInit.graph
    report.stage = 'source.patch'
    const edge = (from, fp, to, tp) => ({ action: 'edge.create', from: { nodeId: from, portId: fp }, to: { nodeId: to, portId: tp } })
    const patch = await viaCli('graph.patch', {
      projectId: source, expectedGraphVersion: graph.graphVersion, autoLayout: false, ops: [
        { action: 'node.create', ref: 'outer', nodeType: 'text', x: 0, y: 0, text: '{"fixture":"original"}' },
        { action: 'node.create', ref: 'relay', nodeType: 'text', x: 380, y: 0 },
        { action: 'node.create', ref: 'parse', nodeType: 'json', x: 760, y: 0 },
        edge('outer','out-text','relay','in-text'), edge('relay','out-text','parse','in-text')
      ]
    })
    const patchedGraph = await viaCli('graph.get', {projectId:source,view:'latest'})
    assert.equal(patchedGraph.graphVersion,patch.graphVersion)
    assert.equal(patchedGraph.total,3); assert.equal(patchedGraph.edges.length,2)
    assert.equal(new Set(patch.created.map(n=>n.nodeId)).size,3)
    report.stage = 'selection.plan'
    const nodes = patch.created.filter(n => ['relay','parse'].includes(n.ref)).map(n => n.nodeId)
    assert.equal(nodes.length, 2)
    const plan = await viaMcp('composite.planFromSelection', { projectId: source, nodeIds: nodes, capabilityId, name: 'QA 可复用 JSON 解析', version })
    assert.equal(plan.ok, true, JSON.stringify(plan.issues))
    assert.equal(plan.graphVersion, patch.graphVersion)
    const draft = plan.manifest
    assert.equal(draft.graph.nodes.length, 2)
    assert.equal(draft.graph.edges.length, 1)
    const inputs = draft.inputs.filter(p => p.type === 'text')
    const outputs = draft.outputs.filter(p => p.type === 'json')
    assert.equal(inputs.length, 1)
    assert.equal(outputs.length, 1)
    assert.equal((await viaCli('graph.get', { projectId: source, view: 'latest' })).graphVersion, plan.graphVersion)
    assert.equal((await viaCli('composite.draft.get', { capabilityId })), null)
    report.stage = 'draft.save'
    const saved = await viaCli('composite.draft.save', { manifest: draft })
    assert((await viaMcp('composite.validate', { manifest: draft })).ok)
    const draftOnly = await cli(dir, ['composite','execute'], { capabilityId, version, confirmCost: true,
      inputs: [{ portId: 'in-'+inputs[0].id, value: { kind:'text', text:'{"draft":true}' } }] })
    assert.equal(draftOnly.response?.error?.code, 'NOT_FOUND', 'draft was treated as published')
    assert(!draftOnly.response?.data?.runId)
    report.stage = 'v1.publish'
    await viaCli('composite.publish', { manifest: draft, expectedRevision: saved.revision })
    const found = await viaMcp('composite.search', { query: capabilityId })
    assert(found.items.some(item => item.id === capabilityId && item.latestVersion === version))
    const published = await viaMcp('composite.get', { capabilityId, version })
    assert(published.contentHash && published.manifest.inputs.some(p=>p.id===inputs[0].id))
    report.checks.push('CLI creates connected graph; MCP builds selection draft without saving it; explicit save, validate, publish, and readback')
    // Activate a DIFFERENT canvas. Calling the saved flow must not require navigating back to its authoring project.
    const target = (await viaCli('project.create', { name: 'QA independent canvas' })).meta.id
    await viaCli('project.open', { projectId: target })
    const readTarget = () => viaCli('graph.get', { projectId: target, view: 'latest' })
    assert.notEqual(source,target)
    report.stage = 'target.initialize'
    const targetInit = await initializeBlank(viaCli,target)
    report.initialization.target = {initial:targetInit.initial,saved:targetInit.saved}
    const before = targetInit.graph
    wire = await require('./lib/mcp-wire-client.cjs').startWireClient(dir)
    const viaWire = async (op,input) => mcpOk(await wire.call(op,input), op)
    const execInput = value => ({ capabilityId, version, confirmCost: true, inputs: [{ portId: 'in-'+inputs[0].id, value: { kind:'text', text:JSON.stringify(value) } }] })
    for (const [name, drive, inspect] of [['CLI',viaCli,viaMcp],['MCP SDK core',viaMcp,viaCli],['MCP independent full',viaWire,viaMcp]]) {
      const value = { fixture: name, nonce: randomUUID() }
      report.stage = ({CLI:'run.cli','MCP SDK core':'run.core','MCP independent full':'run.full'})[name]
      const accepted = await drive('composite.execute', execInput(value))
      assert.equal(accepted.version, version)
      assert(accepted.runId && !report.traces.some(t=>t.runId===accepted.runId), 'distinct runs required')
      const wait = await inspect('composite.execute.wait', { runId: accepted.runId, timeoutMs: 20000 })
      const detail = await inspect('composite.run.get', { runId: accepted.runId })
      acceptedOutput(wait, detail, outputs[0].id, value)
      report.traces.push({ driver: name, ...acceptedIdentity(accepted, wait, detail, published) })
    }
    const after = await readTarget()
    assert.deepEqual(after.nodes, before.nodes, 'standalone call inserted nodes in the active canvas')
    report.checks.push('three distinct inputs through CLI/two independent MCP clients return exact formal outputs on a different open canvas')
    assert.equal(after.graphVersion,before.graphVersion)
    assert.deepEqual(after.edges,before.edges); assert.deepEqual(after.backdrops,before.backdrops); assert.deepEqual(after.groups,before.groups)
    report.stage = 'target.instance'
    const inserted = await viaCli('graph.patch', {
      projectId: target, expectedGraphVersion: after.graphVersion, autoLayout: false, ops: [
        {action:'node.create',ref:'instance',nodeType:'composite',title:'QA pinned instance',x:500,y:40,config:{capabilityId,version}},
        {action:'node.create',ref:'external',nodeType:'text',x:100,y:40,text:'{"fixture":"connected"}'},
        edge('external','out-text','instance','in-' + inputs[0].id)
      ]
    })
    const instanceGraph = await readTarget()
    assert.equal(instanceGraph.graphVersion,inserted.graphVersion)
    assert.equal(instanceGraph.total,2); assert.equal(instanceGraph.edges.length,1)
    assert.equal(new Set(inserted.created.map(n=>n.nodeId)).size,2)
    const instanceId = inserted.created.find(n => n.ref === 'instance')?.nodeId
    assert(instanceId, 'missing reusable node instance')
    const instance = (await viaMcp('node.get', {projectId:target,nodeId:instanceId})).node
    assert(instance.edgesIn.some(e=>e.to.portId==='in-'+inputs[0].id))
    assert(instance.ports.some(p=>p.dir==='out' && p.id==='out-'+outputs[0].id))
    const v2 = {...draft, version:'2.0', name:'QA version 2', outputs:draft.outputs.map(p=>({...p,id:'v2-'+p.id}))}
    report.stage = 'v2.publish'
    await viaCli('composite.publish', {manifest:v2})
    const old = await viaMcp('composite.get',{capabilityId,version})
    assert.equal(old.contentHash,published.contentHash)
    const next = await viaMcp('composite.get',{capabilityId,version:'2.0'})
    assert.equal(next.manifest.name,v2.name)
    assert(!next.manifest.outputs.some(p=>p.id===outputs[0].id), 'v2 must have a distinguishable output contract')
    assert.notEqual(next.contentHash,old.contentHash)
    report.v2Hash = next.contentHash
    report.stage = 'v1.recheck'
    const repinValue = {fixture:'v1-after-publication-v2', nonce:randomUUID()}
    const repin = await viaWire('composite.execute',execInput(repinValue))
    assert.equal(repin.version,'1.0')
    assert(repin.runId && !report.traces.some(t=>t.runId===repin.runId))
    const pinnedWait = await viaCli('composite.execute.wait',{runId:repin.runId,timeoutMs:20000})
    const pinnedDetail = await viaMcp('composite.run.get',{runId:repin.runId})
    acceptedOutput(pinnedWait, pinnedDetail, outputs[0].id, repinValue)
    report.traces.push({driver:'v1-recheck',...acceptedIdentity(repin,pinnedWait,pinnedDetail,old)})
    report.checks.push('fixed version inserts with public ports and a real connection; v1 still runs unchanged after publishing v2')
    // Stop the desktop, retain this same isolated data directory. Neither CLI nor MCP may launch a new runner.
    await closeApp()
    report.stage = 'desktop.closed'
    const offlineInput = execInput({ fixture: 'offline-must-not-run' })
    const down = await cli(dir, ['composite','execute'], offlineInput)
    assert.notEqual(down.code, 0)
    assert.equal(down.response?.error?.code, 'APP_NOT_RUNNING')
    assert(!down.response?.data?.runId)
    mcp = await startMcp(dir)
    const downMcp = await mcp.call('composite.execute', offlineInput)
    assert.equal(downMcp.error?.code, 'APP_NOT_RUNNING')
    assert(!downMcp.data?.runId)
    await mcp.close(); mcp = undefined
    report.stage = 'desktop.reopen'
    session = await launchApp(dir, '[TEST] Agent saved flow re-open')
    for (const trace of report.traces) {
      const stored = await viaCli('composite.run.get', { runId: trace.runId })
      assert.equal(stored.run.status, 'completed')
      assert.equal(stored.run.capabilityVersion, trace.version)
      assert.equal(stored.run.contentHash, trace.contentHash)
      assert.equal(stored.run.capabilityId, trace.capabilityId)
    }
    const { DatabaseSync } = require('node:sqlite') // read-only cross-check in the isolated fixture only
    const readonly = new DatabaseSync(path.join(dir, 'app.db'), { readOnly: true })
    try {
      report.providerJobs = readonly.prepare('SELECT COUNT(*) AS n FROM tasks').get().n
      assert.equal(report.providerJobs,0,'unexpected provider job in isolated test database')
      const history = readonly.prepare('SELECT id FROM composite_runs WHERE capability_id = ? ORDER BY id').all(capabilityId)
      report.storedRuns = history.length
      assert.equal(history.length,4)
      assert.deepEqual(history.map(r=>r.id), report.traces.map(t=>t.runId).sort(), 'offline request created another run')
    } finally { readonly.close() }
    report.checks.push('closed application rejects CLI and MCP; reopening shows only previously accepted runs')
    report.stage = 'done'
    report.status = 'passed'
  } catch (e) {
    report.status = 'failed'
    const msg = String(e?.message ?? e)
    const code = /"code"\s*:\s*"([A-Z0-9_]{1,80})"/.exec(msg)?.[1] || e?.code
    if (typeof code==='string' && /^[A-Z0-9_]{1,80}$/.test(code)) report.errorCode=code
    report.error = String(e?.message ?? e).slice(0,1200)
    throw e
  } finally {
    if (previousProfile === undefined) delete process.env.CANVAS_MCP_PROFILE
    else process.env.CANVAS_MCP_PROFILE = previousProfile
    await closeApp().finally(async () => {
      report.finishedAt = new Date().toISOString()
      await save()
      await fs.rm(dir, { recursive:true, force:true })
    })
  }
}
module.exports = { acceptedOutput, acceptedIdentity, initializeBlank }
if (require.main === module) run().catch(error => { console.error(error.message); process.exitCode = 1 })
