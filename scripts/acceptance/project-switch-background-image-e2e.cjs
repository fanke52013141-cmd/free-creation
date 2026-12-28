/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Build the personal QA edition first. The test uses a new data directory and a loopback image server.
const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { resolve, join, dirname, basename } = require('node:path')
const { promisify } = require('node:util')
const { createCanvas } = require('@napi-rs/canvas')
const { _electron } = require('playwright')
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')

const electron = require('electron')
const root = resolve(__dirname, '../..')
const cli = join(root, 'out/main/local-agent.js')
const executeFile = promisify(execFile)
const key = () => `${Date.now()}:${randomUUID()}`
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function waitFor(predicate, label, limit = 15000) {
  const deadline = Date.now() + limit
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(100)
  }
  throw new Error(`timeout ${label}`)
}

async function run() {
  assert.equal(process.env.CANVAS_OWNER, '1', 'Build and run with CANVAS_OWNER=1')
  const image = createCanvas(16, 16).toBuffer('image/png').toString('base64')
  const replies = new Map()
  const calls = []
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/images/generations') {
      response.writeHead(404).end('{}')
      return
    }
    const body = []
    for await (const chunk of request) body.push(chunk)
    const { prompt } = JSON.parse(Buffer.concat(body).toString())
    calls.push(prompt)
    replies.set(prompt, () => response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ data: [{ url: `data:image/png;base64,${image}` }] })))
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const dir = await mkdtemp(join(tmpdir(), 'canvas-project-switch-qa-'))
  const env = { ...process.env, CANVAS_DATA_DIR: dir }
  delete env.ELECTRON_RUN_AS_NODE
  const cliEnv = { ...env, ELECTRON_RUN_AS_NODE: '1' }
  const requestPath = join(dir, 'fixture-request.json')
  const invoke = async (op, input = {}, write = false) => {
    await writeFile(requestPath, JSON.stringify({ input, ...(write ? { idempotencyKey: key() } : {}) }))
    const args = [cli, op, '--data-dir', dir, '--input-file', requestPath]
    const { stdout } = await executeFile(electron, args, { env: cliEnv, windowsHide: true, timeout: 35_000 })
    assert.ok(stdout.trim(), `No CLI response for ${op}`)
    const result = JSON.parse(stdout)
    assert.equal(result.status, 'completed', `${op} ${result.error?.code} ${result.error?.phase}`)
    return result.data
  }
  let app
  let mcp
  try {
    app = await _electron.launch({ executablePath: electron,
      args: [root, '--local-agent-access', `--user-data-dir=${join(dir, 'chromium')}`], env })
    const page = await app.firstWindow()
    page.setDefaultTimeout(17000)
    await page.getByRole('button', { name: '新建项目', exact: true }).waitFor()
    const baseURL = `http://127.0.0.1:${server.address().port}/v1`
    const provider = await page.evaluate(async (url) => window.api.gateway.saveProvider({
      name: 'Local QA', apiKey: 'offline-qa-placeholder', specId: 'toapis', baseURL: url,
      models: [{ id: 'gpt-image-2', modality: 'image' }]
    }), baseURL)
    assert.ok(provider.ok, provider.error?.code)
    assert.equal(provider.data.baseURL, baseURL)
    const projects = []
    for (const title of ['QA Switch A', 'QA Switch B']) {
      const id = (await invoke('project.create', { name: title }, true)).meta.id
      await invoke('project.open', { projectId: id }, true)
      const { meta } = await invoke('project.get', { projectId: id })
      const { created } = await invoke('graph.patch', {
        projectId: id, expectedGraphVersion: meta.graphVersion,
        ops: [{ action: 'node.create', ref: 'probe', nodeType: 'image-gen', x: 140, y: 140, text: title,
          config: { providerKey: provider.data.id, modelKey: `${provider.data.id}::gpt-image-2`, count: 1 } }]
      }, true)
      projects.push({ title, id, nodeId: created.find(({ ref }) => ref === 'probe').nodeId })
    }
    const [a, b] = projects
    await invoke('project.open', { projectId: a.id }, true)
    await page.getByRole('button', { name: '生成图片', exact: true }).click()
    await waitFor(() => replies.has(a.title), 'supplier A received once')
    await page.getByRole('button', { name: '项目', exact: true }).hover()
    await page.getByRole('region', { name: '切换项目' }).getByRole('button', { name: b.title }).click()
    await page.locator(`[data-local-agent-project="${b.id}"] .tl-canvas`).waitFor()
    const version = (await invoke('project.get', { projectId: b.id })).meta.graphVersion
    const task = await invoke('node.execute', { projectId: b.id, nodeIds: [b.nodeId],
      mode: 'single', expectedGraphVersion: version }, true)
    await waitFor(() => replies.has(b.title), 'supplier B received once')
    await invoke('project.close', { projectId: b.id }, true)
    await page.getByRole('button', { name: `打开项目 ${a.title}` }).waitFor()
    replies.get(a.title)()
    replies.get(b.title)()
    const result = await invoke('run.wait', { projectId: b.id, taskId: task.taskId, timeoutMs: 14000 })
    assert.equal(result.state, 'completed', result.error)
    for (const project of projects) {
      await waitFor(async () => {
        const file = JSON.parse(await readFile(join(dir, 'projects', project.id, 'project.json'), 'utf8'))
        if (file.tldrawSnapshot.store[project.nodeId]?.meta.nodeRun?.status !== 'success') return false
        const asset = Object.values(file.tldrawSnapshot.store).find((record) => record.meta?.artifactProducerId === project.nodeId)
        assert.ok(asset?.props.mediaPath.startsWith(`projects/${project.id}/media/`))
        assert.ok((await readFile(join(dir, asset.props.mediaPath))).length > 0)
        return true
      }, `${project.title} saved output`)
    }
    assert.deepEqual(calls, [a.title, b.title])
    mcp = new Client({ name: 'project-switch-qa', version: '1' })
    await mcp.connect(new StdioClientTransport({ command: electron,
      args: [cli, 'mcp', 'serve', '--data-dir', dir], env: cliEnv }))
    const external = await mcp.callTool({ name: 'project_list', arguments: { input: { query: 'qa switch', sort: 'last-operated-asc' } } })
    assert.notEqual(external.isError, true)
    const payload = external.structuredContent ?? JSON.parse(external.content[0].text)
    assert.equal(payload.data.total, 2)
    assert.deepEqual(payload.data.projects.map(({ id }) => id), [a.id, b.id])
    console.log('Native Electron, controlled loopback image provider, two persisted project outputs, one request each; CLI and MCP verified.')
  } finally {
    await mcp?.close()
    await app?.close()
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
    if (dirname(resolve(dir)) === resolve(tmpdir()) && basename(dir).startsWith('canvas-project-switch-qa-'))
      await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
  }
}

run().catch((error) => { console.error(error.message); process.exitCode = 1 })
