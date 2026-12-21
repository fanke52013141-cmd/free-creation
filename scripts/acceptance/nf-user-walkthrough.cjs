/* eslint-disable */
// 节点流用户视角全流程走查（2026-11-11 新 UI）：
// 画布建节点 → 保存为节点流 1.0 → 面板卡片三按钮 → 编辑节点（加节点/保存/取消）
// → 恢复草稿 → 另存为新版本 2.0 → 历史版本弹层切换旧版本 → 编辑基础信息（保存/另存为）
// → 卡片插入实例 → 跨项目拆分并移库 → 移除无引用条目。
// 隔离数据目录 + [TEST] 窗口标题；截图留证 qa/nf-walkthrough/；退出关闭应用并清理临时目录。
const { _electron } = require('playwright')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

const root = path.resolve(__dirname, '..', '..')
const unpackOnly = process.argv.includes('--unpack-only')
const evidenceDir = path.join(root, 'qa', unpackOnly ? 'nf-unpack' : 'nf-walkthrough')
const key = () => `${Date.now()}:${randomUUID()}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function cli(dir, args, input) {
  const file = path.join(dir, `input-${randomUUID()}.json`)
  if (input) fs.writeFileSync(file, JSON.stringify({ input, idempotencyKey: key() }))
  return await new Promise((resolve, reject) => {
    const child = spawn(require('electron'), [
      path.join(root, 'out/main/local-agent.js'),
      ...args,
      '--data-dir', dir,
      ...(input ? ['--input-file', file] : [])
    ], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    let out = '', err = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error('CLI_TIMEOUT')) }, 40000)
    child.stdout.on('data', (c) => (out += c))
    child.stderr.on('data', (c) => (err = (err + c).slice(-1000)))
    child.once('error', reject)
    child.once('exit', (code) => {
      clearTimeout(timer)
      try { resolve({ code, response: JSON.parse(out), err }) } catch { resolve({ code, response: null, raw: out, err }) }
    })
  })
}
function ok(res, label) {
  if (res.code !== 0 || !res.response || res.response.status === 'failed' || res.response.error) {
    throw new Error(`${label}:${JSON.stringify(res.response || res).slice(0, 600)}`)
  }
  return res.response.data
}

;(async () => {
  fs.mkdirSync(evidenceDir, { recursive: true })
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'canvas-nf-walk-'))
  // 与 composite-gui-acceptance 一致：复用本机授权安全目录，隔离数据目录才能过许可门禁。
  const security = path.join(process.env.APPDATA || '', 'canvas-studio/data/security')
  await fsp.cp(security, path.join(dir, 'security'), { recursive: true })
  let app, page
  const receipt = { mode: 'playwright-driven-real-electron', checks: [], observations: [], screenshots: [] }
  let shotIndex = 0
  const shot = async (name) => {
    if (!page) return
    const file = path.join(evidenceDir, `${String(++shotIndex).padStart(2, '0')}-${name}.png`)
    await page.screenshot({ path: file }).catch(() => undefined)
    receipt.screenshots.push(path.basename(file))
  }
  const check = (label) => { receipt.checks.push(label); console.log(`[check] ${label}`) }
  const note = (label) => { receipt.observations.push(label); console.log(`[note] ${label}`) }
  const toastText = async () => (await page.locator('.global-toast').innerText().catch(() => '')) || ''

  try {
    const launchEnv = { ...process.env, CANVAS_DATA_DIR: dir, CANVAS_OWNER: '1' }
    delete launchEnv.ELECTRON_RUN_AS_NODE
    app = await _electron.launch({ executablePath: require('electron'), args: [root, '--local-agent-access'], env: launchEnv })
    page = await app.firstWindow()
    await page.waitForLoadState()
    await app.evaluate(({ BrowserWindow }) => {
      for (const w of BrowserWindow.getAllWindows()) w.setTitle('[TEST] 节点流用户流程走查')
    })
    for (let i = 0; i < 100; i++) {
      if (fs.existsSync(path.join(dir, 'agent-access/connection.json'))) break
      await sleep(200)
    }
    let created = null
    for (let i = 0; i < 15; i++) {
      const res = await cli(dir, ['project', 'create'], { name: '[TEST] 节点流走查' })
      if (res.code === 0 && res.response && !res.response.error) { created = res.response.data; break }
      await sleep(1000)
    }
    if (!created) throw new Error('CREATE_FAILED_AFTER_RETRIES')
    const projectId = created.meta.id
    ok(await cli(dir, ['project', 'open'], { projectId }), 'OPEN')
    await page.waitForSelector('.node-palette', { timeout: 30000 })
    await shot('00-canvas-ready')

    if (unpackOnly) {
      const capabilityId = 'nf-unpack-fixture'
      const name = '双项目拆分验收'
      const input = { id: 'in-text', name: '文本', dir: 'in', type: 'text', required: false, cardinality: 'many' }
      const output = { id: 'out-text', name: '文本', dir: 'out', type: 'text', required: true, cardinality: 'one' }
      for (const version of ['1.0', '2.0']) {
        const manifest = {
          schemaVersion: 1, runtimeVersion: 2, capabilityId, name, version, inputs: [],
          outputs: [{ id: 'result', label: '文本', type: 'text', cardinality: 'one', required: true, source: { nodeId: 'b', portId: 'out-text' } }],
          dependencies: [{ kind: 'node', id: 'text', contractVersion: 3 }],
          graph: {
            nodes: ['a', 'b'].map((id, index) => ({
              id, nodeType: 'text', contractVersion: 3, title: `${version}-${id}`, dx: index * 420, dy: 0,
              w: 340, h: 300, text: id, ports: [input, output]
            })),
            edges: [{ from: { nodeId: 'a', portId: 'out-text' }, to: { nodeId: 'b', portId: 'in-text' } }]
          }
        }
        ok(await cli(dir, ['composite', 'publish'], { manifest }), 'UNPACK_FIXTURE_PUBLISH')
      }
      const second = ok(await cli(dir, ['project', 'create'], { name: '[TEST] 拆分副本' }), 'UNPACK_FIXTURE_CREATE')
      const insert = async (id, version) => {
        ok(await cli(dir, ['project', 'open'], { projectId: id }), 'UNPACK_FIXTURE_OPEN')
        for (let attempt = 0; attempt < 5; attempt++) {
          const graph = ok(await cli(dir, ['graph', 'get'], { projectId: id }), 'UNPACK_FIXTURE_GRAPH')
          const result = await cli(dir, ['graph', 'patch'], {
            projectId: id, expectedGraphVersion: graph.graphVersion,
            ops: [{ action: 'node.create', nodeType: 'composite', title: name, x: 260, y: 180, config: { capabilityId, version } }]
          })
          if (result.response?.error?.code === 'REVISION_CONFLICT' && attempt < 4) continue
          ok(result, 'UNPACK_FIXTURE_INSERT')
          break
        }
      }
      await insert(projectId, '1.0')
      await insert(second.meta.id, '2.0')
      ok(await cli(dir, ['project', 'open'], { projectId }), 'UNPACK_FIXTURE_REOPEN')
      await page.locator('.node-card-wrap [data-node-type="composite"]').waitFor()
      await page.getByRole('button', { name: '打开节点流' }).click()
      const card = page.locator('.workflow-panel .asset-card', { has: page.getByText(name, { exact: true }) })
      await card.hover()
      await card.getByRole('button', { name: `删除 ${name}` }).click()
      const confirm = page.getByRole('dialog', { name: `删除节点流「${name}」` })
      await confirm.getByText('将拆开 2 个项目里的 2 个实例', { exact: false }).waitFor()
      await shot('unpack-confirm-two-projects')
      await confirm.getByRole('button', { name: '删除', exact: true }).click()
      await card.waitFor({ state: 'hidden', timeout: 15000 })
      await page.locator('.node-card-wrap [data-node-type="text"]').first().waitFor()
      for (const [id, version] of [[projectId, '1.0'], [second.meta.id, '2.0']]) {
        const graph = ok(await cli(dir, ['graph', 'get'], { projectId: id }), 'UNPACK_RESULT')
        if (graph.nodes.map((item) => item.title).sort().join(',') !== `${version}-a,${version}-b` || graph.edges.length !== 1)
          throw new Error(`UNPACK_RESULT_WRONG:${id}`)
      }
      await shot('unpack-finished')
      check('桌面删除拆开活动与未打开的两个项目；CLI 读取磁盘核对固定版本、节点和连线')
      const expectNoInstance = async (label) => {
        const graph = ok(await cli(dir, ['graph', 'get'], { projectId }), label)
        if (graph.nodes.some((item) => item.type === 'composite')) throw new Error(`INSTANCE_REMAINED:${label}`)
      }
      await insert(projectId, '1.0')
      ok(await cli(dir, ['composite', 'delete'], { capabilityId, unpack: true }), 'CLI_UNPACK')
      await expectNoInstance('CLI_UNPACK_RESULT')
      await insert(projectId, '2.0')
      const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
      const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')
      const mcp = new Client({ name: 'nf-unpack-acceptance', version: '1.0.0' }, { capabilities: {} })
      await mcp.connect(new StdioClientTransport({
        command: require('electron'),
        args: [path.join(root, 'out/main/local-agent.js'), 'mcp', 'serve', '--profile', 'full', '--stdio', '--data-dir', dir],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stderr: 'pipe'
      }))
      try {
        const result = await mcp.callTool({
          name: 'composite_delete',
          arguments: { input: { capabilityId, unpack: true }, idempotencyKey: key() }
        })
        if (result.structuredContent?.status !== 'completed' || result.structuredContent?.data?.deleted !== true)
          throw new Error(`MCP_UNPACK_FAILED:${JSON.stringify(result)}`)
        await expectNoInstance('MCP_UNPACK_RESULT')
      } finally {
        await mcp.close()
      }
      check('CLI 和 MCP 分别通过 unpack 模式拆分实例，并从磁盘复查结果')
      fs.writeFileSync(path.join(evidenceDir, 'unpack-receipt.json'), JSON.stringify({ ok: true, ...receipt }, null, 2))
      return
    }

    const latestNodes = async () =>
      ok(await cli(dir, ['graph', 'get'], { projectId, view: 'latest', limit: 200 }), 'GRAPH').nodes
    const addNode = async (categoryLabel, nodeLabel) => {
      const before = new Set((await latestNodes()).map((n) => n.nodeId))
      for (let attempt = 0; ; attempt++) {
        try {
          await page.hover(`button[aria-label="展开${categoryLabel}节点"]`)
          const item = page.locator(`button[aria-label="添加${nodeLabel}节点"]`)
          await item.waitFor({ timeout: 5000 })
          await page.hover('.palette-node-flyout-list')
          await item.click({ timeout: 5000 })
          break
        } catch (e) { if (attempt >= 3) throw e; await sleep(600) }
      }
      let node = null
      for (let i = 0; i < 40; i++) {
        node = (await latestNodes()).find((n) => !before.has(n.nodeId))
        if (node) break
        await sleep(300)
      }
      if (!node) throw new Error(`NODE_NOT_CREATED:${nodeLabel}`)
      await sleep(400)
      return page.locator(`.node-card-wrap[data-node-id="${node.nodeId}"]`)
    }
    const typeIntoCard = async (card, text) => {
      await card.hover()
      await card.locator('button[data-original-action="text-empty-action"]').click()
      const area = card.locator('textarea.node-textarea')
      await area.waitFor({ timeout: 10000 })
      await area.fill(text)
      await card.locator('button:has-text("保存文本")').click()
      await sleep(300)
    }

    // ── 1. 画布建两个节点并连线 ──
    const text1 = await addNode('输入与素材', '文本')
    await typeIntoCard(text1, '赛博朋克侦探角色设定')
    const ai1 = await addNode('AI 与自动化', 'AI 处理')
    const outPort = text1.locator('.port-dot.out[data-port-id="out-text"]')
    const inPort = ai1.locator('.port-dot.in').first()
    const from = await outPort.boundingBox()
    const to = await inPort.boundingBox()
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 18 })
    await page.mouse.up()
    await sleep(600)
    await shot('01-two-nodes-connected')
    check('画布添加文本+AI处理并拖线连接')

    // ── 2. 多选 → 右键保存节点 → 组合节点 → 发布 1.0 ──
    await text1.click()
    await ai1.click({ modifiers: ['Shift'] })
    await ai1.click({ button: 'right' })
    await page.waitForSelector('.node-context-menu', { timeout: 10000 })
    await page.click('.node-context-menu button:has-text("保存节点")')
    const saveDialog = page.locator('.workflow-save-dialog')
    await saveDialog.waitFor({ timeout: 10000 })
    await saveDialog.locator('input').first().fill('角色到分镜')
    await saveDialog.getByTestId('wf-kind-composite').click()
    await saveDialog.locator('input[placeholder="character-design"]').fill('nf-walk')
    await saveDialog.getByTestId('save-port-in-text').first().getByText('运行时提供').click()
    await sleep(400)
    await saveDialog.getByRole('region', { name: '输入', exact: true }).waitFor()
    await saveDialog.getByRole('region', { name: '其他', exact: true }).waitFor()
    await shot('02-create-dialog')
    await saveDialog.getByRole('button', { name: '保存并加入节点库', exact: true }).click()
    await saveDialog.waitFor({ state: 'detached', timeout: 30000 })
    const v1 = ok(await cli(dir, ['composite', 'get'], { capabilityId: 'nf-walk', version: '1.0' }), 'GET_10')
    check('多选保存为节点流「角色到分镜」1.0（创建弹窗）')

    // ── 3. 节点流面板：卡片四按钮（编辑节点 / 编辑名称 / 复制 / 删除）──
    await page.click('button[aria-label="打开节点流"]')
    await page.waitForSelector('.workflow-panel', { timeout: 10000 })
    const libCard = (name) => page.locator('.workflow-panel .asset-card', { has: page.locator(`.asset-name:text-is("${name}")`) })
    const cardAction = async (name, label) => {
      // 契约面板等动作会收起侧栏；用卡片动作前确保节点流面板开着。
      if (!(await page.locator('.workflow-panel').isVisible().catch(() => false))) {
        await page.click('button[aria-label="打开节点流"]')
        await page.waitForSelector('.workflow-panel', { timeout: 10000 })
      }
      const c = libCard(name)
      const btn = c.locator(`button[aria-label="${label} ${name}"]`)
      // 悬浮才显示动作（opacity:0 默认）。真实悬浮 reveal 已由
      // nf-debug-hover.cjs 验证；走查用原生 click 推进业务流程，
      // 避免自动化可命中检查与悬浮层竞态。
      await btn.evaluate((el) => el.click())
    }
    const card = libCard('角色到分镜')
    await card.waitFor({ timeout: 10000 })
    const btnLabels = await card.locator('button[aria-label]').evaluateAll((els) =>
      els.map((el) => el.getAttribute('aria-label').replace(/\s+角色到分镜$/, ''))
    )
    if (JSON.stringify(btnLabels.sort()) !== JSON.stringify(['删除', '复制', '编辑名称', '编辑节点'].sort()))
      throw new Error(`CARD_BUTTONS_WRONG:${JSON.stringify(btnLabels)}`)
    // 卡片只显示名称：无版本/节点流字样；动作悬浮才可见。
    const cardText = await card.innerText()
    if (cardText.includes('v1.0') || cardText.includes('节点流')) throw new Error(`CARD_META_PRESENT:${cardText}`)
    const actionsOpacity = await card.locator('.composite-card-edit').evaluate((el) => getComputedStyle(el).opacity)
    if (actionsOpacity !== '0') throw new Error(`CARD_ACTIONS_NOT_HOVER_ONLY:${actionsOpacity}`)
    await shot('03-library-card')
    check('卡片动作 = 编辑节点 / 编辑名称 / 复制 / 删除（无归档）')

    // ── 4. 编辑节点：全屏画布复刻检查 + 加分镜板 + 保存 + 取消 ──
    await cardAction('角色到分镜', '编辑节点')
    await page.waitForSelector('.composite-canvas-overlay', { timeout: 15000 })
    await sleep(900)
    const editActions = page.getByRole('group', { name: '节点流编辑动作' })
    await editActions.waitFor({ state: 'visible' })
    for (const sel of ['.composite-canvas-stage .node-palette', '.composite-canvas-stage .canvas-dock']) {
      if (!(await page.locator(sel).isVisible())) throw new Error(`EDITOR_CHROME_MISSING:${sel}`)
    }
    // 2026-11-23 用户裁决：编辑页恢复真·全屏与自有纯黑顶栏，标题在 composite-canvas-title
    //（11-21 弹窗统一时曾被并进 XL 弹窗壳——这里同时断言「确实铺满窗口」，再被改成弹窗会直接失败）。
    const editorBox = await page.locator('.composite-canvas-overlay').boundingBox()
    const windowSize = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
    if (
      !editorBox ||
      Math.abs(editorBox.x) > 1 ||
      Math.abs(editorBox.y) > 1 ||
      editorBox.width < windowSize.width - 1 ||
      editorBox.height < windowSize.height - 1
    )
      throw new Error(`EDITOR_NOT_FULLSCREEN:${JSON.stringify(editorBox)} window=${JSON.stringify(windowSize)}`)
    if (await page.locator('.composite-canvas-topbar').count() !== 1)
      throw new Error('EDITOR_TOPBAR_MISSING:应有自有的纯黑顶栏')
    const topText = await page.locator('#composite-canvas-title').innerText()
    if (topText.includes('未保存') || topText.includes('当前 v') || topText.trim() !== '角色到分镜')
      throw new Error(`TOPBAR_NOT_NAME_ONLY:${topText}`)
    await shot('04-editor-chrome')
    check('全屏编辑器：左侧面板+底部缩放坞+右下动作簇；顶栏仅名称')

    // ── 4b. 编辑器交互与主画布一致 ──
    const stageCard = (type) =>
      page.locator(`.composite-canvas-stage .node-card-wrap:has([data-node-type="${type}"])`).first()
    const stageCount = () => page.locator('.composite-canvas-stage .node-card-wrap').count()
    // 单击节点 = 只选中，不弹契约面板
    await stageCard('text').click()
    await sleep(400)
    if (await page.locator('.node-contract-panel').isVisible().catch(() => false))
      throw new Error('EDITOR_CLICK_OPENED_PANEL')
    // info 按钮显式打开契约面板
    await stageCard('text').hover()
    await stageCard('text').locator('button[aria-label="打开节点说明"]').click()
    await page.locator('.node-contract-panel').waitFor({ timeout: 5000 })
    await page.keyboard.press('Escape')
    await sleep(300)
    check('编辑器单击只选中；info 按钮显式打开契约面板')
    // 右键空白 = 创建菜单，经分类添加文本节点
    const stageBox = await page.locator('.composite-canvas-stage').boundingBox()
    const blankX = stageBox.x + stageBox.width / 2
    const blankY = stageBox.y + stageBox.height - 140
    const countBeforeCreate = await stageCount()
    await page.mouse.click(blankX, blankY, { button: 'right' })
    await page.locator('.composite-canvas-overlay .node-menu').waitFor({ timeout: 5000 })
    await page.locator('.composite-canvas-overlay .node-menu-category-item', { hasText: '输入与素材' }).hover()
    await page.locator('.composite-canvas-overlay .node-menu-submenu .node-menu-label:text-is("文本")').click()
    await sleep(500)
    if ((await stageCount()) !== countBeforeCreate + 1) throw new Error('EDITOR_RIGHTCLICK_CREATE_FAILED')
    check('编辑器右键空白弹创建菜单并可添加节点')
    // 双击空白不再插入 tldraw 文本输入框
    await page.mouse.dblclick(blankX + 260, blankY)
    await sleep(400)
    if ((await page.locator('.composite-canvas-stage .tl-text-input').count()) > 0)
      throw new Error('EDITOR_DBLCLICK_CREATED_TEXTBOX')
    if ((await stageCount()) !== countBeforeCreate + 1) throw new Error('EDITOR_DBLCLICK_CHANGED_NODES')
    // 双击文本节点 = inline 编辑，不退出编辑器
    await stageCard('text').dblclick()
    await sleep(400)
    if (!(await page.locator('.composite-canvas-overlay').isVisible()))
      throw new Error('EDITOR_DBLCLICK_NODE_EXITED')
    await page.keyboard.press('Escape')
    await sleep(300)
    check('编辑器双击空白无输入框；双击节点不退出编辑')
    // 端口拉线：新文本节点 out-text → AI 处理 in-text，保存后 CLI 复核边数
    const draftBeforeDrag = ok(await cli(dir, ['composite', 'draft', 'get'], { capabilityId: 'nf-walk' }), 'DRAFT_BEFORE_DRAG')
    const edgesBeforeDrag = draftBeforeDrag ? draftBeforeDrag.manifest.graph.edges.length : 0
    const newTextCard = page
      .locator('.composite-canvas-stage .node-card-wrap:has([data-node-type="text"])')
      .filter({ hasNotText: '赛博朋克' })
      .first()
    const aiCard = stageCard('ai-process')
    const dragOut = newTextCard.locator('.port-dot.out[data-port-id="out-text"]')
    const dragIn = aiCard.locator('.port-dot.in').first()
    const dragFrom = await dragOut.boundingBox()
    const dragTo = await dragIn.boundingBox()
    if (!dragFrom || !dragTo) throw new Error('EDITOR_PORTS_NOT_VISIBLE')
    await page.mouse.move(dragFrom.x + dragFrom.width / 2, dragFrom.y + dragFrom.height / 2)
    await page.mouse.down()
    await page.mouse.move(dragTo.x + dragTo.width / 2, dragTo.y + dragTo.height / 2, { steps: 18 })
    await page.mouse.up()
    await sleep(500)
    await page.getByTestId('nf-save-open').click()
    await page.getByRole('dialog', { name: '保存节点流' }).getByRole('button', { name: '保存草稿', exact: true }).last().click()
    await sleep(900)
    const draftAfterDrag = ok(await cli(dir, ['composite', 'draft', 'get'], { capabilityId: 'nf-walk' }), 'DRAFT_AFTER_DRAG')
    if (draftAfterDrag.manifest.graph.edges.length <= edgesBeforeDrag)
      throw new Error('EDITOR_PORT_DRAG_NO_EDGE')
    check('编辑器端口可拉出连接线（草稿边数 CLI 复核）')

    const innerCount = async () => page.locator('.composite-canvas-stage .node-card-wrap').count()
    const before = await innerCount()
    for (let attempt = 0; ; attempt++) {
      try {
        await page.hover('.composite-canvas-stage button[aria-label="展开视频创作节点"]')
        const item = page.locator('.palette-node-flyout button[aria-label="添加分镜板节点"]')
        await item.waitFor({ timeout: 5000 })
        await page.hover('.composite-canvas-stage .palette-node-flyout-list')
        await item.click({ timeout: 5000 })
        break
      } catch (e) { if (attempt >= 3) throw e; await sleep(600) }
    }
    await sleep(500)
    if ((await innerCount()) !== before + 1) throw new Error('EDITOR_ADD_NODE_FAILED')
    await shot('05-editor-added-storyboard')
    // 分镜板默认落在视口中心，会盖住文本节点（后续 hover 被拦截）——拖开避让
    const sb = page.locator('.composite-canvas-stage .node-card-wrap:has([data-node-type="storyboard"])').first()
    const sbBox = await sb.boundingBox()
    if (sbBox) {
      await page.mouse.move(sbBox.x + sbBox.width / 2, sbBox.y + 14)
      await page.mouse.down()
      await page.mouse.move(sbBox.x + sbBox.width / 2 - 460, sbBox.y + 14, { steps: 8 })
      await page.mouse.up()
      await sleep(400)
    }
    check('编辑节点内用左侧面板添加分镜板（与主画布同规格）')
    await page.getByTestId('nf-save-open').click()
    await page.getByRole('dialog', { name: '保存节点流' }).getByRole('button', { name: '保存草稿', exact: true }).last().click()
    await sleep(900)
    const topNoticeText = await page.locator('.global-top-notice').innerText().catch(() => '')
    if (!topNoticeText.includes('已保存')) throw new Error(`SAVE_TOP_NOTICE_MISSING:${topNoticeText}`)
    const draft1 = ok(await cli(dir, ['composite', 'draft', 'get'], { capabilityId: 'nf-walk' }), 'DRAFT_1')
    if (!draft1 || draft1.manifest.graph.nodes.length !== before + 1) throw new Error('DRAFT_SAVE_MISSING_NODE')
    note(`保存顶部提示：${topNoticeText}`)
    await shot('06-editor-saved')
    await editActions.getByRole('button', { name: '取消', exact: true }).click()
    await page.waitForSelector('.composite-canvas-overlay', { state: 'detached', timeout: 10000 })
    check('保存=草稿（CLI 复核含新节点）；取消直接退出（无未保存修改）')

    // ── 5. 重新编辑节点：草稿恢复 → 改正文 → 另存为新版本 2.0 ──
    await cardAction('角色到分镜', '编辑节点')
    await page.waitForSelector('.composite-canvas-overlay', { timeout: 15000 })
    await sleep(900)
    if ((await innerCount()) !== before + 1) throw new Error('DRAFT_NOT_RESTORED_IN_EDITOR')
    const innerText = page.locator('.composite-canvas-stage .node-card-wrap:has([data-node-type="text"])').first()
    await typeIntoCard(innerText, '赛博朋克侦探角色设定（第二版修改）')
    await shot('07-editor-draft-restored-modified')
    await page.getByTestId('nf-save-open').click()
    await page.getByTestId('composite-publish-impact').waitFor({ timeout: 20000 })
    await shot('08-publish-impact')
    await page.getByRole('button', { name: '发布新版本', exact: true }).click()
    await page.waitForSelector('.composite-canvas-overlay', { state: 'detached', timeout: 30000 })
    const publishNotice = await page.locator('.global-top-notice').innerText().catch(() => '')
    if (!publishNotice.includes('已另存为')) throw new Error(`PUBLISH_TOP_NOTICE_MISSING:${publishNotice}`)
    const v2 = ok(await cli(dir, ['composite', 'get'], { capabilityId: 'nf-walk', version: '2.0' }), 'GET_20')
    if (!JSON.stringify(v2.manifest).includes('第二版修改')) throw new Error('PUBLISH_20_CONTENT_MISSING')
    // 公开边界按节点规范自动推导：文本开头 → 文本输入；每个汇节点暴露其主输出，
    // 输出类型必须与源节点端口规范一致（不允许手动挑选类型）。
    if (v2.manifest.inputs[0]?.type !== 'text') throw new Error(`BOUNDARY_INPUT_WRONG:${JSON.stringify(v2.manifest.inputs)}`)
    const nodeById = new Map(v2.manifest.graph.nodes.map((n) => [n.id, n]))
    for (const out of v2.manifest.outputs) {
      const src = nodeById.get(out.source.nodeId)
      const port = src?.ports?.find((p) => p.id === out.source.portId)
      if (!port || port.type !== out.type) throw new Error(`BOUNDARY_OUTPUT_TYPE_MISMATCH:${JSON.stringify(out)}`)
    }
    if (v2.manifest.outputs.length < 1) throw new Error('BOUNDARY_OUTPUT_EMPTY')
    check('草稿自动恢复；另存为新版本 2.0（预览→确认，CLI 复核内容）')
    check('公开边界自动推导：文本输入 + 汇节点单个主输出，无手动挑选')

    // ── 6. 历史版本底部弹层：查看列表 → 切换为 1.0 ──
    await cardAction('角色到分镜', '编辑节点')
    await page.waitForSelector('.composite-canvas-overlay', { timeout: 15000 })
    await sleep(700)
    await editActions.getByRole('button', { name: '历史版本', exact: true }).click()
    const sheet = page.locator('.nf-sheet')
    await sheet.waitFor({ timeout: 10000 })
    await sheet.locator('.nf-version-row').first().waitFor({ timeout: 10000 })
    const rows = await sheet.locator('.nf-version-row').allInnerTexts()
    if (rows.length !== 2) throw new Error(`VERSION_ROWS_WRONG:${JSON.stringify(rows)}`)
    await shot('09-version-sheet')
    check('历史版本底部弹层：v2.0 当前 + v1.0 可切换')
    const oldRow = sheet.locator('.nf-version-row', { hasText: 'v1.0' })
    await oldRow.locator('button:has-text("用此版发布新版")').click()
    // 确认弹窗叠在其他 ModalShell 之上：portal 后进居顶，取最后一个 overlay 即最新弹窗
    const confirmDialog = () => page.locator('.modal-shell-overlay').last()
    await confirmDialog().waitFor({ timeout: 10000 })
    await shot('10-switch-confirm')
    await confirmDialog().locator('button:has-text("发布新版")').click()
    await page.waitForSelector('.composite-canvas-overlay', { state: 'detached', timeout: 30000 })
    const v3 = ok(await cli(dir, ['composite', 'get'], { capabilityId: 'nf-walk', version: '3.0' }), 'GET_30')
    if (JSON.stringify(v3.manifest).includes('第二版修改')) throw new Error('SWITCH_DID_NOT_USE_OLD_CONTENT')
    check('切换为 1.0 → 以旧内容发布 3.0（历史保留，CLI 复核）')

    // ── 6b. 取消即退出：有未保存修改也不弹二次确认 ──
    await cardAction('角色到分镜', '编辑节点')
    await page.waitForSelector('.composite-canvas-overlay', { timeout: 15000 })
    await sleep(700)
    await typeIntoCard(
      page.locator('.composite-canvas-stage .node-card-wrap:has([data-node-type="text"])').first(),
      '临时修改（应被取消丢弃）'
    )
    await editActions.getByRole('button', { name: '取消', exact: true }).click()
    await page.waitForSelector('.composite-canvas-overlay', { state: 'detached', timeout: 5000 })
    if (await page.locator('.modal-shell-overlay').isVisible().catch(() => false))
      throw new Error('CANCEL_SHOWED_CONFIRM')
    check('取消立即退出，无二次确认')

    // ── 7. 编辑名称：仅名称输入 + 取消/保存；改名不产生新版本 ──
    await cardAction('角色到分镜', '编辑名称')
    const info = page.locator('.workflow-save-dialog[aria-label="编辑名称"]')
    await info.waitFor({ timeout: 10000 })
    await info.locator('input').first().waitFor({ timeout: 10000 })
    if ((await info.locator('input').count()) !== 1) throw new Error('INFO_DIALOG_NOT_NAME_ONLY')
    const infoButtons = await info.locator('.modal-shell-footer button').allInnerTexts()
    if (JSON.stringify(infoButtons.map((s) => s.trim())) !== JSON.stringify(['取消', '保存']))
      throw new Error(`INFO_FOOTER_WRONG:${JSON.stringify(infoButtons)}`)
    await shot('11-info-dialog')
    await info.locator('input').first().fill('角色到分镜·改')
    await info.locator('.modal-shell-footer').getByRole('button', { name: '保存', exact: true }).click()
    await info.waitFor({ state: 'detached', timeout: 15000 })
    await libCard('角色到分镜·改').waitFor({ timeout: 10000 })
    const versionsAfterRename = ok(await cli(dir, ['composite', 'version', 'list'], { capabilityId: 'nf-walk' }), 'VERSIONS_AFTER_RENAME')
    if (versionsAfterRename.length !== 3) throw new Error(`RENAME_CREATED_VERSION:${versionsAfterRename.length}`)
    await shot('12-info-saved')
    check('编辑名称仅名称输入+取消/保存；改名即时生效且不产生新版本')

    // ── 7b. 复制：新组合名称加「副本」，独立 1.0，原流不受影响 ──
    await cardAction('角色到分镜·改', '复制')
    await libCard('角色到分镜·改副本').waitFor({ timeout: 15000 })
    const copies = ok(await cli(dir, ['composite', 'search'], {}), 'SEARCH_COPIES').items
    const copy = copies.find((c) => c.name === '角色到分镜·改副本')
    if (!copy) throw new Error('COPY_NOT_REGISTERED')
    const copyVersions = ok(await cli(dir, ['composite', 'version', 'list'], { capabilityId: copy.id }), 'COPY_VERSIONS')
    if (copyVersions.length !== 1 || copyVersions[0].version !== '1.0')
      throw new Error(`COPY_VERSION_WRONG:${JSON.stringify(copyVersions)}`)
    const copyManifest = ok(await cli(dir, ['composite', 'get'], { capabilityId: copy.id, version: '1.0' }), 'COPY_GET')
    const originManifest = ok(await cli(dir, ['composite', 'get'], { capabilityId: 'nf-walk', version: '3.0' }), 'ORIGIN_GET')
    if (JSON.stringify(copyManifest.manifest.graph) !== JSON.stringify(originManifest.manifest.graph))
      throw new Error('COPY_GRAPH_DRIFT')
    if (copy.id === 'nf-walk') throw new Error('COPY_REUSED_ID')
    await shot('12b-copy-created')
    check('复制生成「原名称+副本」独立节点流（1.0，内容与原流一致，原流不变）')

    // ── 8. 卡片点击插入实例（固定最新版本 3.0）──
    await libCard('角色到分镜·改').locator('.asset-name').click()
    await sleep(1200)
    let graphNow = ok(await cli(dir, ['graph', 'get'], { projectId }), 'GRAPH_AFTER_INSERT')
    let inst = graphNow.nodes.find((n) => n.type === 'composite' && n.title === '角色到分镜·改')
    if (!inst) {
      note(`插入未生效 toast=${await toastText()} composites=${JSON.stringify(graphNow.nodes.filter((n) => n.type === 'composite').map((n) => n.title))}`)
      await libCard('角色到分镜·改').click()
      await sleep(1200)
      graphNow = ok(await cli(dir, ['graph', 'get'], { projectId }), 'GRAPH_AFTER_INSERT2')
      inst = graphNow.nodes.find((n) => n.type === 'composite' && n.title === '角色到分镜·改')
    }
    if (!inst) throw new Error('INSTANCE_NOT_INSERTED')
    const instDetail = ok(await cli(dir, ['node', 'get'], { projectId, nodeId: inst.nodeId }), 'NODE_GET')
    if (instDetail.node.config?.version !== '3.0') throw new Error(`INSTANCE_VERSION_WRONG:${JSON.stringify(instDetail.node.config)}`)
    await shot('13-instance-inserted')
    check('卡片点击插入实例，固定 v3.0')

    // ── 9. 复制含实例的项目，删除时同时拆分活动项目和未打开的副本 ──
    const copiedProject = ok(await cli(dir, ['project', 'clone'], {
      projectId, expectedGraphVersion: graphNow.graphVersion, name: '[TEST] 拆分节点流副本'
    }), 'CLONE_BEFORE_UNPACK')
    await cardAction('角色到分镜·改', '删除')
    const unpackConfirm = confirmDialog()
    await unpackConfirm.getByText('将拆开 2 个项目里的 2 个实例', { exact: false }).waitFor()
    await shot('14-unpack-confirm')
    await unpackConfirm.getByRole('button', { name: '删除', exact: true }).click()
    await libCard('角色到分镜·改').waitFor({ state: 'hidden', timeout: 15000 })
    for (const id of [projectId, copiedProject.meta.id]) {
      const graph = ok(await cli(dir, ['graph', 'get'], { projectId: id }), 'GRAPH_AFTER_UNPACK')
      if (graph.nodes.some((item) => item.type === 'composite' && item.title === '角色到分镜·改'))
        throw new Error(`INSTANCE_NOT_UNPACKED:${id}`)
      if (graph.nodes.length <= graphNow.nodes.length) throw new Error(`UNPACKED_NODES_MISSING:${id}`)
    }
    check('GUI 删除拆分两个项目里的实例，CLI 重新读取两份项目快照核对')

    // ── 10. 无引用条目：二次确认后删除 ──
    const text2 = await addNode('输入与素材', '文本')
    await text2.click({ button: 'right' })
    await page.waitForSelector('.node-context-menu', { timeout: 10000 })
    await page.click('.node-context-menu button:has-text("保存节点")')
    await saveDialog.waitFor({ timeout: 10000 })
    await saveDialog.locator('input').first().fill('临时待删')
    await saveDialog.getByTestId('wf-kind-composite').click()
    await saveDialog.locator('input[placeholder="character-design"]').fill('nf-delete-me')
    await saveDialog.getByRole('button', { name: '保存并加入节点库', exact: true }).click()
    await saveDialog.waitFor({ state: 'detached', timeout: 30000 })
    await cardAction('临时待删', '删除')
    await confirmDialog().waitFor({ timeout: 10000 })
    await shot('15-delete-confirm')
    await confirmDialog().locator('button:has-text("删除")').click()
    await sleep(900)
    if (await libCard('临时待删').isVisible().catch(() => false)) throw new Error('DELETE_NOT_APPLIED')
    check('无引用节点流：二次确认后删除成功')

    console.log(JSON.stringify({ ok: true, ...receipt }, null, 2))
    fs.writeFileSync(path.join(evidenceDir, 'receipt.json'), JSON.stringify({ ok: true, ...receipt }, null, 2))
  } catch (error) {
    await shot('failure')
    const dump = { ok: false, error: String(error?.stack || error), ...receipt }
    console.log(JSON.stringify(dump, null, 2))
    fs.writeFileSync(path.join(evidenceDir, 'receipt.json'), JSON.stringify(dump, null, 2))
    process.exitCode = 1
  } finally {
    if (app) await app.close().catch(() => undefined)
    await fsp.rm(dir, { recursive: true, force: true })
  }
})()
