/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const assert = require('node:assert/strict')
const { launchQaBrowser } = require('./qa-browser.cjs')

// UI-B01–B15. Real renderer, local browser demo only; no supplier calls or desktop writes.
async function main() {
  const origin = new URL(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5295')
  assert.ok(['127.0.0.1', 'localhost'].includes(origin.hostname))
  const browser = await launchQaBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.route('https://**/*', (route) => route.abort())
    await page.goto(origin.href, { waitUntil: 'domcontentloaded', timeout: 120000 })
    await page.locator('.node-palette').waitFor()
    const button = (name) => page.getByRole('button', { name, exact: true })
    const click = (name) => button(name).click()
    const hit = (control) =>
      control.evaluate((el) => {
        const box = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      })
    const sizes = [[1440, 900], [1366, 768], [1024, 650]]
    const select = async (nodes) => {
      await page.evaluate(async (nodes) => {
        const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
        editor.deleteShapes([...editor.getCurrentPageShapeIds()])
        const shapes = nodes.map((type, i) => ({
          id: 'shape:reach-' + i,
          type: 'node-card',
          x: 218 + i * 371,
          y: 123,
          props: { nodeType: type, title: type, text: type === 'text' ? '示例' : '' }
        }))
        editor.createShapes(shapes)
        editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
        if (shapes.length > 1) editor.select(...shapes.map((shape) => shape.id))
      }, nodes)
    }

    // A stage rail must not own a single point of the visible close icon.
    await select(['agent'])
    await button('切换编排虚线').waitFor()
    const original = await button('切换编排虚线').getAttribute('aria-pressed')
    assert.match(await page.locator('.search-input').getAttribute('placeholder'), /节点/)
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height })
      let runPanelWidth
      for (const name of ['打开资产管理', '打开节点流', '打开历史记录', '打开运行中心', '打开待你处理收件箱', '打开流程总览']) {
        await click(name)
        const close = button('关闭面板')
        await close.waitFor()
        const panelWidth = (await page.locator('.canvas-host > .side-panel').boundingBox()).width
        if (name === '打开运行中心') runPanelWidth = panelWidth
        if (name === '打开待你处理收件箱' || name === '打开流程总览') {
          assert.ok(Math.abs(panelWidth - runPanelWidth) < 1, name + ': side panel width mismatch')
        }
        assert.ok(await hit(close), name + ': close control intercepted')
        assert.ok(await hit(button('聚焦搜索输入框')), name + ': search occluded')
        assert.ok(await hit(page.locator('.search-input')), name + ': search text area occluded')
        assert.ok(await page.locator('.palette-utility button').evaluateAll((buttons) => buttons.every((b) => {
          const r = b.getBoundingClientRect()
          return b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
        })), name + ': toolbar occluded')
        if (name === '打开运行中心') {
          assert.ok((await page.getByLabel('搜索运行记录').boundingBox()).width > 120)
          assert.ok((await page.locator('.side-panel-title').boundingBox()).height <= 24)
        }
        if (name === '打开节点流') {
          // An empty project still ships with official flows. Check both that populated
          // default view and the genuine personal/search empty states at each viewport.
          const panel = page.locator('.workflow-panel')
          const filters = panel.getByRole('group', { name: '节点流来源' })
          const official = panel.getByRole('region', { name: '官方节点流模板' })
          const master = official.getByRole('button', { name: '插入 人物标准设定', exact: true })
          const status = panel.getByRole('status')
          assert.equal(await filters.getByRole('button', { name: '我的' }).getAttribute('aria-pressed'), 'true')
          await status.filter({ hasText: '右键画布节点，选择“保存节点”即可复用。' }).waitFor()
          assert.equal(await official.count(), 0)
          await filters.getByRole('button', { name: '官方' }).click()
          await master.waitFor()
          const row = official.locator('.flow-row').filter({ hasText: '人物标准设定' })
          assert.equal(await row.innerText(), '人物标准设定')
          assert.deepEqual(await row.locator('.flow-action').evaluateAll(actions => actions.map(el => el.title)),
            ['删除', '复制', '编辑', '铺开画布', '编辑内部节点'])
          assert.ok(await row.evaluate(el => el.scrollWidth <= el.clientWidth))
          const search = panel.getByRole('textbox', { name: '搜索节点流' })
          await search.fill('__qa_no_flow_matches__')
          await status.filter({ hasText: '没有匹配的节点流。' }).waitFor()
          assert.equal(await official.count(), 0)
          await search.fill('')
          await master.waitFor()
        } else if (name !== '打开流程总览') {
          await page.locator('.side-panel-empty').waitFor()
        }
        await close.click()
        assert.equal(await button('切换编排虚线').getAttribute('aria-pressed'), original)
      }
    }
    await select(['text', 'text'])
    await click('创建背景板')
    const title = page.getByLabel('背景板名称')
    await title.fill('长标题与工具栏不应重叠'.repeat(8))
    await title.press('Enter')
    const remove = button('删除背景板')
    assert.equal(await remove.getAttribute('data-tool'), 'delete-backdrop')
    assert.ok(await remove.evaluate(el => Boolean(el.closest('.multiselect-toolbar'))))
    const checkBackdropControls = async () => {
      const nameBox = await title.boundingBox()
      const delBox = await remove.boundingBox()
      assert.ok(nameBox.x + nameBox.width <= delBox.x || delBox.x + delBox.width <= nameBox.x
        || nameBox.y + nameBox.height <= delBox.y || delBox.y + delBox.height <= nameBox.y,
        'long title and floating delete control must not overlap: ' + JSON.stringify({nameBox,delBox}))
      assert.ok(await hit(remove), 'floating delete control intercepted')
      assert.ok(await hit(title), 'long backdrop title intercepted')
    }
    await checkBackdropControls()
    for (const camera of [{x:0,y:140,z:1}, {x:0,y:0,z:.8}, {x:0,y:0,z:1}]) {
      await page.evaluate(async camera => {
        const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
        editor.setCamera(camera, {immediate:true})
      },camera)
      // tldraw deliberately swallows input during camera motion. Assert real hit targets
      // only after the editor renders its documented idle state (not after a fixed delay).
      await page.locator('.tl-hit-test-blocker.tl-hit-test-blocker__hidden').waitFor({ state: 'attached' })
      await checkBackdropControls()
      if (camera.y === 140)
        assert.equal(await remove.evaluate(el => el.closest('.multiselect-toolbar').style.translate),'',
          'a non-overlapping board must keep the original toolbar position')
    }
    await title.click()
    assert.equal(await title.count(), 1)
    assert.ok(await title.evaluate((el) => document.activeElement === el))
    await remove.click()
    assert.equal(await title.count(), 0)
    assert.equal(await page.locator('.node-card-wrap').count(), 2)

    await click('打开历史记录')
    const history = page.locator('.history-panel')
    await history.getByText('点击“保存版本”，即可保留当前画布。', { exact: true }).waitFor()
    await click('保存版本')
    await page.getByText('浏览器演示不支持保存版本，请在桌面端操作。', { exact: true }).waitFor()
    assert.equal(await history.locator('.history-card').count(), 0, 'unsupported save created a version')
    assert.equal(await page.getByText(/^已保存版本/).count(), 0)

    // Independently exercise the real list/render path with a read-only fixture.
    // Do not mock a successful capture or imply this browser can persist versions.
    const fixtureDate = '2026-01-15T12:34:56.000Z'
    const fixtureLabel = '浏览器历史显示夹具'
    await page.evaluate(async ({ label, timestamp }) => {
      const { useAppStore } = await import('/src/stores/app.ts')
      const { useHistorySnapshots } = await import('/src/stores/history-snapshots.ts')
      const projectId = useAppStore.getState().currentProject?.id
      if (!projectId) throw new Error('history fixture needs an active project')
      const workspace = window.api.workspace
      const realList = workspace.listSnapshots
      workspace.listSnapshots = async (id) => id === projectId
        ? { ok: true, data: [{ id: 'qa-history-display', label, timestamp, nodeCount: 2, snapshot: null }] }
        : realList(id)
      try {
        await useHistorySnapshots.getState().load(projectId, { force: true })
      } finally {
        workspace.listSnapshots = realList
      }
    }, { label: fixtureLabel, timestamp: Date.parse(fixtureDate) })
    const card = history.locator('.history-card').filter({ hasText: fixtureLabel })
    const time = card.locator('time.history-card-meta')
    await time.waitFor()
    assert.equal(await time.getAttribute('datetime'), fixtureDate)
    assert.match(await time.innerText(), /\d{4}-\d{2}-\d{2}/)
    process.stdout.write('PASS: browser rejects history save with desktop guidance; read-only history has a visible semantic time label\n')
    await click('关闭面板')
    await select([])
    // Every canvas starts with the complete current node set. This must hold
    // without visiting a project-level node visibility dialog.
    const activeLabels = await page.evaluate(async () =>
      (await import('/src/nodes/registry.tsx')).allNodeTypes().map((node) => node.label).sort()
    )
    assert.ok(activeLabels.includes('分镜板'), 'expected active node registry')
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height })
      await page.mouse.click(width - 45, height - 98, { button: 'right' })
      const menu = page.locator('.node-menu')
      const categories = menu.locator('.node-menu-category-item')
      await categories.first().waitFor()
      const reachableLabels = []
      for (const category of await categories.all()) {
        await category.hover()
        await category.locator('xpath=self::*[contains(@class,"active")]').waitFor()
        const buttons = await menu.locator('.node-menu-submenu .node-menu-item').all()
        for (const item of buttons) assert.ok(await hit(item), await item.innerText())
        reachableLabels.push(...await menu.locator('.node-menu-submenu .node-menu-label').allTextContents())
      }
      assert.deepEqual(reachableLabels.sort(), activeLabels, '右键菜单须覆盖每个已选节点且不重复')
      assert.ok(await hit(menu.getByLabel('后续版本开放')))
      await categories.filter({ hasText: '视频创作' }).hover()
      await menu.locator('.node-menu-submenu .node-menu-item').first().click()
      await page.locator('.node-card-wrap').first().waitFor()
      await select([])
    }

    // 24 local fake queue entries exercise overflow; the task actions never reach a provider.
    await page.evaluate(async () => {
      const { useResourceQueue } = await import('/src/engine/resource-queue.ts')
      const projectId = (await import('/src/stores/app.ts')).useAppStore.getState().currentProject.id
      useResourceQueue.setState({
        tasks: Array.from({ length: 24 }, (_, i) => ({
          id: 'queue-' + i, projectId, resource: 'local', label: '本地任务 ' + i,
          status: i < 2 ? 'running' : 'queued', cancel: () => {}
        }))
      })
    })
    const trigger = page.locator('.resource-queue-summary')
    await trigger.click()
    const list = page.locator('.resource-queue-list')
    await list.waitFor()
    await page.locator('.app-tooltip').filter({ hasText: '任务队列' }).waitFor({ state: 'hidden' })
    await list.hover()
    await page.mouse.wheel(0, 2000)
    await page.waitForFunction(() => {
      const el = document.querySelector('.resource-queue-list')
      return el.scrollTop > 0 && Math.abs(el.scrollTop + el.clientHeight - el.scrollHeight) <= 1
    })
    assert.ok(await hit(list.locator('button').last()))
    assert.ok(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight))
    await page.keyboard.press('Escape')
    await list.waitFor({ state: 'hidden' })
    await trigger.click()
    await list.waitFor()
    await page.mouse.click(300, 420)
    await list.waitFor({ state: 'hidden' })
    // New projects use the shared full tool set even when a legacy remembered selection exists.
    await page.evaluate(() => {
      localStorage.setItem('canvas-studio.last-create-profile', JSON.stringify({
        schemaVersion: 1, presetId: 'custom', visibleNodeTypeIds: ['text']
      }))
      const create = window.api.createProject
      window.api.createProject = (input) => {
        window.__qaCreatedProfile = input.workspaceProfile
        return create(input)
      }
    })
    await page.evaluate(async () => {
      (await import('/src/stores/app.ts')).useAppStore.getState().setHome()
    })
    await click('新建项目')
    const createDialog = page.getByRole('dialog', { name: '新建项目' })
    await createDialog.waitFor()
    assert.equal(await createDialog.getByRole('checkbox').count(), 0)
    assert.equal(await createDialog.getByRole('button', { name: /高级/ }).count(), 0)
    const submitButton = createDialog.getByRole('button', { name: '创建项目' })
    assert.ok(await submitButton.evaluate((el) => {
      const button = el.getBoundingClientRect()
      const icon = el.querySelector('svg').getBoundingClientRect()
      return Math.abs(button.top + button.height / 2 - icon.top - icon.height / 2) < 1
    }))
    await createDialog.getByLabel('项目名称').fill('全部工具验收')
    await submitButton.click()
    await createDialog.waitFor({ state: 'detached' })
    const { actual, expected } = await page.evaluate(async () => ({
      actual: window.__qaCreatedProfile,
      expected: (await import('/src/nodes/registry.tsx')).allNodeTypes().map((node) => node.type).sort()
    }))
    assert.equal(actual.presetId, 'all')
    assert.deepEqual([...actual.visibleNodeTypeIds].sort(), expected)
    assert.deepEqual(errors, [])
    process.stdout.write('PASS: panel and menu hit targets, full node set, title editing, snapshot and local queue reachability\n')
  } finally {
    await browser.close()
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
