// Run after an unpackaged QA build: node scripts/test-pi-capabilities-electron.cjs
// Use only ephemeral synthetic fixtures. This is not a licensing/package test.
// Local-only acceptance: real unpackaged Electron, preload + host IPC, SQLite restart,
// loopback MCP. Only the user's response to a transient OS prompt is simulated;
// never use a real profile, provider, token, remote endpoint, release or script.
const { _electron } = require('playwright')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { createHash } = require('node:crypto')
const { qaOutputPath } = require('./qa-output.cjs')
const output = qaOutputPath('qa/pi-native-approval')
const canary = 'isolated-body-canary-93'
const refCanary = 'isolated-ref-canary-72'
const urlCanary = 'isolated-path-canary-81'
const skillName = '演示分镜整理'
const mcpName = '合成本机工具'
const empty = { skills: [], tools: [] }
const methods = []
const checks = []
const dialogs = []
const versions = []
const projectName = '孤立测试 · 节点授权'
const leakage = new RegExp([canary, refCanary, urlCanary, skillName, mcpName].join('|'))
const entries = [
  {
    path: 'SKILL.md',
    content: '---\nname: ' + skillName + '\nversion: v3\n---\n只读取指定的分镜参考。\n' + canary
  },
  { path: 'references/story.md', content: refCanary }
]
const mock = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/' + urlCanary) return res.writeHead(405).end()
  let text = ''
  for await (const chunk of req) text += chunk
  const { id, method, params } = JSON.parse(text)
  methods.push(method)
  let result
  if (method === 'initialize')
    result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'fixture', version: '1' }
    }
  else if (method === 'tools/list')
    result = {
      tools: [
        {
          name: 'story_demo',
          description: 'Synthetic fixture only',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false }
        }
      ]
    }
  else return res.writeHead(202).end()
  res
    .writeHead(200, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
})
const check = (name, actual, expected = true) => {
  assert.deepEqual(actual, expected, name)
  checks.push(name)
  console.log('PASS', name)
}
async function settle(page, fn, arg, label) {
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    if (await page.evaluate(fn, arg)) return
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw Error('Timed out waiting for ' + label)
}
async function run() {
  await fs.mkdir(output, { recursive: true })
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-isolated-pi-'))
  await new Promise((resolve, reject) => mock.once('error', reject).listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + mock.address().port
  const url = origin + '/' + urlCanary
  let app
  let page
  let ipcCount = 0
  let expectedRejections = 1 // the inert secondary window is explicitly rejected
  let readinessReads = 0
  async function launch() {
    const env = { ...process.env, CANVAS_DATA_DIR: dir, CANVAS_LICENSE_DEV_BYPASS: '1' }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_RENDERER_URL
    app = await _electron.launch({ args: [path.resolve('.')], env, timeout: 45000 })
    page = await app.firstWindow({ timeout: 25000 })
    page.setDefaultTimeout(30000)
    await page.waitForFunction(
      () =>
        typeof window.api?.piCapabilities === 'function' &&
        typeof window.api?.openProject === 'function'
    )
    const profile = await app.evaluate(({ app, dialog, BrowserWindow }) => {
      if (app.isPackaged) throw new Error('SOURCE_ONLY')
      const original = dialog.showMessageBox.bind(dialog)
      globalThis.__testPi = { prompts: [], once: null }
      dialog.showMessageBox = (...args) => {
        const config = args.at(-1)
        if (config?.title !== 'Free Creation · 节点能力') return original(...args)
        const state = globalThis.__testPi
        const expect = state.once
        state.once = null
        const detail = String(config.detail || '')
        const ok = expect && expect.every((word) => detail.includes(word))
        const response = ok ? 1 : 0
        state.prompts.push({
          owner: args[0] === BrowserWindow.getAllWindows()[0],
          guarded:
            config.defaultId === 0 &&
            config.cancelId === 0 &&
            config.type === 'warning' &&
            config.buttons?.join('|') === '取消|允许本次操作',
          response,
          category: detail.includes('连接并读取')
            ? 'list'
            : detail.includes('替换当前节点')
              ? 'grant'
              : 'other'
        })
        return Promise.resolve({ response, checkboxChecked: false })
      }
      return {
        electron: process.versions.electron,
        platform: process.platform,
        packaged: app.isPackaged,
        pid: process.pid
      }
    })
    versions.push(profile)
    console.log('native', profile.electron, profile.platform)
  }
  const allowOnce = (scope, specific) =>
    app.evaluate(
      (_, words) => {
        globalThis.__testPi.once = words
      },
      [scope.projectId, scope.nodeId, scope.kind, ...specific]
    )
  async function close() {
    dialogs.push(...(await app.evaluate(() => globalThis.__testPi.prompts)))
    await app.close()
    app = null
  }
  const ipc = async (data, code, label = data.action) => {
    ipcCount++
    const result = await page.evaluate((request) => window.api.piCapabilities(request), data)
    if (code) {
      expectedRejections++
      check(label + ' → ' + code, result.ok ? 'unexpected success' : result.error?.code, code)
      return null
    }
    if (!result.ok) throw new Error(data.action + ': ' + JSON.stringify(result.error))
    assert.ok(!JSON.stringify(result.data).includes(canary))
    assert.ok(!JSON.stringify(result.data).includes(refCanary))
    assert.ok(!JSON.stringify(result.data).includes(urlCanary))
    return result.data
  }
  const panel = (page) => page.locator('.node-palette')
  async function createProject(name) {
    await page.getByRole('button', { name: '新建项目', exact: true }).click()
    await page.locator('input[placeholder="给这个项目起个名字"]').fill(name)
    await page.getByRole('button', { name: '创建项目', exact: true }).click()
    await panel(page).waitFor()
    return page.evaluate(
      async (name) => (await window.api.listProjects()).data.find((item) => item.name === name).id,
      name
    )
  }
  async function insert(kind) {
    await page.getByRole('button', { name: '展开AI 与自动化节点', exact: true }).click()
    await page
      .getByRole('button', {
        name: kind === 'chat' ? /添加.*AI 对话.*节点/ : /添加.*AI 处理.*节点/
      })
      .click()
    await page
      .locator('[data-node-type="' + kind + '"]')
      .first()
      .waitFor()
  }
  async function scopes(projectId, kinds) {
    await settle(
      page,
      async ({ projectId, kinds }) => {
        const r = await window.api.openProject(projectId)
        return r.ok && kinds.every((kind) => r.data?.nodes?.some((n) => n.type === kind))
      },
      { projectId, kinds },
      'persisted nodes'
    )
    const nodes = await page.evaluate(
      async (projectId) => (await window.api.openProject(projectId)).data.nodes,
      projectId
    )
    return kinds.map((kind) => ({ projectId, nodeId: nodes.find((n) => n.type === kind).id, kind }))
  }
  try {
    await launch()
    const projectId = await createProject(projectName)
    await insert('chat')
    await insert('ai-process')
    const [chat, processNode] = await scopes(projectId, ['chat', 'ai-process'])
    check('existing AI nodes have distinct saved IDs', chat.nodeId !== processNode.nodeId)
    const list = (scope) => ipc({ ...scope, action: 'list' })
    check('first use has zero node permissions', (await list(chat)).binding, empty)
    // Negative regression: a second inert test window with the same preload
    // must not be a capability manager merely because it can use that bridge.
    const secondWindowResult = await app.evaluate(
      async ({ BrowserWindow }, { preload, request }) => {
        const sandbox = BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences().sandbox
        const isolated = new BrowserWindow({
          show: false,
          webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox }
        })
        try {
          await isolated.loadURL('data:text/html,%3Cp%3Etest%20only%3C/p%3E')
          const result = await isolated.webContents.executeJavaScript(
            'window.api.piCapabilities(' + JSON.stringify(request) + ')'
          )
          return result?.error?.code || 'unexpected success'
        } finally {
          isolated.destroy()
        }
      },
      { preload: path.resolve('out/preload/index.js'), request: { ...chat, action: 'list' } }
    )
    check('secondary window has no authority', secondWindowResult, 'PI_SENDER_REJECTED')
    await ipc(
      { ...chat, action: 'list', kind: 'ai-process' },
      'PI_PROJECT_INACTIVE',
      'wrong node kind'
    )
    await ipc(
      { ...chat, action: 'list', nodeId: 'shape:removed' },
      'PI_PROJECT_INACTIVE',
      'missing node'
    )
    await ipc(
      { ...chat, action: 'list', projectId: 'other-project' },
      'PI_PROJECT_INACTIVE',
      'wrong project'
    )
    await ipc({ ...chat, action: 'list', extra: 'unexpected' }, 'PI_INVALID_INPUT')
    await ipc(
      { ...chat, action: 'install-skill', entries: [{ path: 'widget.js', content: 'fixture' }] },
      'PI_SKILL_INVALID'
    )
    await ipc({ ...chat, action: 'install-skill', entries, trusted: true }, 'PI_CONFIRM_REQUIRED')
    check('reject trusted source leaves no candidate', (await list(chat)).skills.length, 0)
    const installed = (await ipc({ ...chat, action: 'install-skill', entries })).skills[0]
    const { id, version, contentHash } = installed
    check(
      'manual installation stays disabled and untrusted',
      [
        installed.name,
        version,
        installed.installed,
        installed.enabled,
        installed.trusted,
        installed.resources
      ],
      [skillName, 'v3', true, false, false, ['references/story.md']]
    )
    const skillBinding = { skills: [{ id, version, contentHash }], tools: [] }
    await ipc({ ...chat, action: 'grant', binding: skillBinding }, 'PI_DISABLED')
    const on = await ipc({ ...chat, action: 'enable-skill', id, version, enabled: true })
    check('enable does not grant', on.binding, empty)
    await ipc(
      {
        ...chat,
        action: 'grant',
        binding: { skills: [{ id, version, contentHash: 'sha256:' + '0'.repeat(64) }], tools: [] }
      },
      'PI_REVISION_MISMATCH'
    )
    await ipc({ ...chat, action: 'grant', binding: skillBinding }, 'PI_CONFIRM_REQUIRED')
    check('cancel grant leaves no permission', (await list(chat)).binding, empty)
    await allowOnce(chat, ['替换当前节点', skillName, '@v3'])
    check(
      'approved fixture skill grants chat only',
      (await ipc({ ...chat, action: 'grant', binding: skillBinding })).binding,
      skillBinding
    )
    check('sibling process receives no inherited grant', (await list(processNode)).binding, empty)
    await ipc(
      { ...processNode, action: 'add-server', name: mcpName, url: url + '?ignored=1' },
      'PI_ENDPOINT_INVALID'
    )
    const server = (await ipc({ ...processNode, action: 'add-server', name: mcpName, url }))
      .servers[0]
    const { serverId } = server
    check(
      'only origin visible; adding never connects or enables',
      [server.endpoint, server.enabled, server.tools, methods.length],
      [origin, false, [], 0]
    )
    await ipc(
      { ...processNode, action: 'enable-server', serverId, enabled: true },
      'PI_TEST_REQUIRED'
    )
    await ipc({ ...processNode, action: 'test-server', serverId }, 'PI_CONFIRM_REQUIRED')
    check('cancel MCP test produces no loopback call', methods.length, 0)
    await allowOnce(processNode, ['连接并读取', url, mcpName])
    const verified = (await ipc({ ...processNode, action: 'test-server', serverId })).servers[0]
    check(
      'only inert local MCP list read; no action',
      ['initialize', 'tools/list']
        .map((m) => methods.filter((item) => item === m).length)
        .concat(methods.filter((m) => m === 'tools/call').length),
      [1, 1, 0]
    )
    check(
      'verified still disabled',
      [verified.enabled, verified.tools.map((t) => t.name)],
      [false, ['story_demo']]
    )
    await ipc({ ...processNode, action: 'enable-server', serverId, enabled: true })
    const toolBinding = {
      skills: [],
      tools: [{ serverId, name: 'story_demo', contentHash: verified.tools[0].contentHash }]
    }
    await allowOnce(processNode, ['替换当前节点', mcpName, 'story_demo'])
    check(
      'matching tool hash can be authorized only for sibling',
      (await ipc({ ...processNode, action: 'grant', binding: toolBinding })).binding,
      toolBinding
    )
    check('chat skill unaffected by process grant', (await list(chat)).binding, skillBinding)
    const summary = await page.evaluate(
      async (id) => JSON.stringify((await window.api.openProject(id)).data),
      projectId
    )
    check(
      'neither grant nor private resources written into project',
      !leakage.test(summary) && !summary.includes(contentHash) && !summary.includes(serverId)
    )
    await page.screenshot({ path: path.join(output, 'native-pair.png') })
    await close()
    await launch()
    const back = page.getByRole('button', { name: '打开项目 ' + projectName, exact: true })
    await panel(page).or(back).first().waitFor()
    if (await back.isVisible()) await back.click()
    await panel(page).waitFor()
    await page.locator('[data-node-type="ai-process"]').first().waitFor()
    const deadline = Date.now() + 15000
    for (;;) {
      const current = await page.evaluate(
        (scope) => window.api.piCapabilities({ ...scope, action: 'list' }),
        chat
      )
      readinessReads++
      if (current.ok) break
      assert.equal(current.error.code, 'PI_PROJECT_INACTIVE')
      expectedRejections++
      if (Date.now() > deadline) throw Error('no active project after restart')
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    check('different Electron process on restart', versions[0].pid !== versions[1].pid)
    check('skill restored through real IPC', (await list(chat)).binding, skillBinding)
    check('MCP tool restored through real IPC', (await list(processNode)).binding, toolBinding)
    check(
      'revocation persisted immediately',
      (await ipc({ ...chat, action: 'revoke' })).binding,
      empty
    )
    check('revocation isolated from sibling', (await list(processNode)).binding, toolBinding)
    check(
      'disabled server also revokes its grant',
      (await ipc({ ...processNode, action: 'enable-server', serverId, enabled: false })).binding,
      empty
    )
    check(
      're-enable cannot recreate old grant',
      (await ipc({ ...processNode, action: 'enable-server', serverId, enabled: true })).binding,
      empty
    )
    await page.getByRole('button', { name: '回到主页', exact: true }).click()
    await page.getByRole('button', { name: '新建项目', exact: true }).waitFor()
    const other = await createProject('另一个测试项目')
    await insert('chat')
    const [second] = await scopes(other, ['chat'])
    const isolated = await list(second)
    check(
      'new valid project has no inherited authorization or catalog',
      [isolated.binding, isolated.skills.length, isolated.servers.length],
      [empty, 0, 0]
    )
    await ipc({ ...chat, action: 'list' }, 'PI_PROJECT_INACTIVE', 'previous active project')
    await close()
    check(
      'all six prompts owned by main and default-cancel',
      dialogs.length === 6 && dialogs.every((d) => d.owner && d.guarded)
    )
    check(
      'narrow opt-in only',
      dialogs.map((d) => d.response),
      [0, 0, 1, 0, 1, 1]
    )
    const rows = []
    async function scan(root) {
      for (const file of await fs.readdir(root, { withFileTypes: true })) {
        const p = path.join(root, file.name)
        if (file.isDirectory()) await scan(p)
        else if (file.name.endsWith('.jsonl')) {
          const text = await fs.readFile(p, 'utf8')
          assert.ok(!leakage.test(text), 'diagnostic leakage')
          for (const line of text.split('\n').filter(Boolean)) rows.push(JSON.parse(line))
        }
      }
    }
    await scan(path.join(dir, 'diagnostics'))
    const starts = rows.filter((e) => e.event === 'pi.capabilities.started')
    const complete = rows.filter((e) => e.event === 'pi.capabilities.completed')
    const failed = rows.filter((e) => e.event === 'pi.capabilities.failed')
    check('all real IPC requests recorded', starts.length, ipcCount + 1 + readinessReads)
    check(
      'exact rejection count includes only deliberately blocked cases and startup readiness',
      failed.length,
      expectedRejections
    )
    check(
      'every started operation has a single terminal record without private content',
      starts.every(
        (s) => [...complete, ...failed].filter((e) => e.traceId === s.traceId).length === 1
      )
    )
    const sha256 = async (p) =>
      createHash('sha256')
        .update(await fs.readFile(p))
        .digest('hex')
    assert.equal(checks.length, 42, 'native acceptance case count')
    await fs.writeFile(
      path.join(output, 'report.json'),
      JSON.stringify(
        {
          mode: 'Electron source developer test; Playwright IPC; simulated dialog decision only; no real account/provider',
          checks,
          status: 'pass',
          versions: versions.map(({ electron, platform, packaged }) => ({
            electron,
            platform,
            packaged
          })),
          dialogs,
          methods,
          paidCalls: 0,
          ipcCount,
          readinessReads,
          diagnosticTraces: { starts: starts.length, ok: complete.length, failed: failed.length },
          hashes: {
            main: await sha256('out/main/index.js'),
            preload: await sha256('out/preload/index.js'),
            renderer: await sha256('out/renderer/index.html')
          }
        },
        null,
        2
      )
    )
    console.log(
      'PASS',
      checks.length,
      'cases;',
      ipcCount,
      'direct IPC calls;',
      starts.length,
      'total trace pairs;',
      methods.join('→')
    )
  } catch (error) {
    if (page && !page.isClosed()) {
      await page.screenshot({ path: path.join(output, 'failure.png') }).catch(() => {})
    }
    throw error
  } finally {
    if (app) await app.close().catch(() => {})
    mock.closeAllConnections()
    await new Promise((resolve) => mock.close(resolve))
    if (
      path.dirname(dir) === path.resolve(os.tmpdir()) &&
      path.basename(dir).startsWith('canvas-isolated-pi-')
    )
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 4 })
  }
}
run().catch((error) => {
  mock.close()
  console.error(error.stack)
  process.exitCode = 1
})
