/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { qaOutputPath } = require('./qa-output.cjs')
const { launchQaBrowser } = require('./qa-browser.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
;(async () => {
  const out = path.resolve(qaOutputPath('qa/optimization-remaining'))
  fs.mkdirSync(out, { recursive: true })
  const browser = await launchQaBrowser()
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  const checks = []
  try {
    await page.addInitScript(() => {
      const originalAdd = window.addEventListener.bind(window),
        originalRemove = window.removeEventListener.bind(window)
      const active = new Set()
      window.addEventListener = (type, listener, options) => {
        if (type === 'wheel' && (options === true || options?.capture)) active.add(listener)
        return originalAdd(type, listener, options)
      }
      window.removeEventListener = (type, listener, options) => {
        if (type === 'wheel' && (options === true || options?.capture)) active.delete(listener)
        return originalRemove(type, listener, options)
      }
      window.__wheelCaptures = () => active.size
    })
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5191')
    // Cold Vite compilation on Electron-as-Node can outlast the default 30s on this host.
    await page.waitForSelector('.palette-category-item', { timeout: 60000 })
    const input = page.getByRole('textbox', { name: '全局搜索关键词' })
    await input.waitFor()
    await input.fill('生图')
    // Let the template index settle. Even with matching flows, Enter must create
    // the exact tool, not silently expand a template containing that node type.
    await page.locator('.search-results .search-hit[aria-label^="从节点流添加："]').first().waitFor()
    assert.equal(await page.locator('.search-results .search-hit').first().getAttribute('aria-label'), '创建节点：生图')
    await input.press('Enter')
    await page.locator('textarea.gen-prompt').last().waitFor()
    const createdTypes = await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      return editor.getCurrentPageShapes().filter((shape) => shape.type === 'node-card').map((shape) => shape.props.nodeType)
    })
    assert.deepEqual(createdTypes, ['image-gen'])
    checks.push('精确节点名优先于含该节点的多节点模板，Enter 只创建一个节点')
    await input.fill('生图')
    await page.locator('.search-results').waitFor()
    await input.press('Escape')
    assert.equal(await page.locator('.search-results').count(), 0)
    assert.ok(await input.isVisible())
    checks.push('Esc 清除搜索结果，保留输入框')
    const card = page
      .locator('.node-card-wrap')
      .filter({ has: page.locator('.gen-prompt') })
      .last()
    await card.locator('textarea.gen-prompt').fill('分组测试')
    await card.locator('textarea.gen-prompt').press('Tab')
    for (let i = 0; i < 2; i++) {
      await card.locator('.node-run-btn').click()
      await page.waitForTimeout(2500)
    }
    // 产物折叠分组已于 2026-10-05 下线：验收两轮产物均保留且可见，不再要求已删除的 UI。
    const sourceId = await card.getAttribute('data-node-id')
    const artifacts = await page.evaluate(async (sourceId) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      return editor.getCurrentPageShapes()
        .filter((shape) => shape.meta.artifactProducerId === sourceId)
        .map((shape) => ({ id: shape.id, runId: shape.meta.artifactRunId }))
    }, sourceId)
    assert.equal(artifacts.length, 2)
    for (const artifact of artifacts) {
      assert.equal(await page.locator(`[data-node-id="${artifact.id}"]`).count(), 1)
      assert.notEqual(await page.locator(`[data-node-id="${artifact.id}"]`).evaluate((element) => getComputedStyle(element).visibility), 'hidden')
    }
    assert.equal(await page.locator('.artifact-group').count(), 0)
    checks.push('两轮产物均保留和可见；已下线折叠控件不出现')
    await page.screenshot({ path: path.join(out, 'groups.png'), timeout: 60000 })
    await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const sourceId = 'shape:qa-storyboard'
      editor.createShape({
        id: sourceId,
        type: 'node-card',
        x: 0,
        y: 600,
        props: {
          nodeType: 'storyboard',
          title: '分镜',
          text: JSON.stringify({ shots: [{ id: 's1', scene: '森林' }] })
        }
      })
      ;(await import('/src/canvas/storyboard-batch-flow.ts')).createStoryboardBatchFlow(
        editor,
        editor.getShape(sourceId)
      )
      const graph = (await import('/src/canvas/graph.ts')).deriveGraph(editor)
      if (graph.edges.length !== 3) throw new Error('批处理缺少真实连线')
      await new Promise((resolve) => setTimeout(resolve, 100))
      editor.undo()
      const undone = (await import('/src/canvas/graph.ts')).deriveGraph(editor)
      if (undone.edges.length !== 0 || undone.nodes.some((node) => node.type === 'iterate'))
        throw new Error(
          '批处理撤销未覆盖整个组合 ' +
            JSON.stringify({
              edges: undone.edges.length,
              canUndo: editor.canUndo(),
              nodes: undone.nodes.map((n) => n.type)
            })
        )
      editor.redo()
    })
    checks.push('分镜转换三节点、三条真实连线')
    const project = await page.evaluate(
      async () => (await import('/src/stores/app.ts')).useAppStore.getState().currentProject
    )
    // Track only CanvasEditor mount registrations, not tldraw's internal listeners.
    await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const active = new Set()
      for (const [target, names] of [
        [Object.getPrototypeOf(editor.store), ['listen']],
        [
          Object.getPrototypeOf(editor.sideEffects),
          ['registerAfterDeleteHandler', 'registerAfterCreateHandler']
        ]
      ]) {
        for (const name of names) {
          const original = target[name]
          target[name] = function (...args) {
            const owned = new Error().stack?.includes('CanvasEditor')
            const dispose = original.apply(this, args)
            if (!owned) return dispose
            const token = {}
            active.add(token)
            return () => {
              active.delete(token)
              dispose()
            }
          }
        }
      }
      window.__canvasMountListeners = () => active.size
    })
    for (let i = 0; i < 5; i++) {
      await page.evaluate(async () =>
        (await import('/src/stores/app.ts')).useAppStore.getState().setHome()
      )
      await page.getByRole('button', { name: '新建项目', exact: true }).waitFor()
      assert.equal(await page.evaluate(() => window.__wheelCaptures()), 0)
      assert.equal(await page.evaluate(() => window.__canvasMountListeners()), 0)
      assert.equal(
        await page.evaluate(
          async () =>
            (await import('/src/stores/editor.ts')).useEditorStore.getState().editor === null
        ),
        true
      )
      await page.evaluate(
        async (project) =>
          (await import('/src/stores/app.ts')).useAppStore.getState().openProject(project),
        project
      )
      await page.waitForSelector('.palette-category-item')
      // CanvasEditor 挂载监听固定为 9 项（含 backdrop create/delete，nodePageIndex 已改用同步 store.history），卸载时全部归零。
      assert.equal(await page.evaluate(() => window.__canvasMountListeners()), 9)
    }
    checks.push('五次画布卸载无残留 wheel 或九项挂载监听')
    await page.evaluate(async () =>
      (await import('/src/stores/app.ts')).useAppStore.getState().setHome()
    )
    await page.getByRole('button', { name: '新建项目', exact: true }).waitFor()
    // 最近删除/恢复入口已在当前首页下线，沿用现有直接删除契约。
    const p = await page.evaluate(
      async () => (await window.api.createProject({ name: '直接删除测试' })).data
    )
    await page.evaluate(async (id) => window.api.deleteProject(id), p.id)
    const remaining = await page.evaluate(async () => (await window.api.listProjects()).data)
    assert.ok(!remaining.some((item) => item.id === p.id))
    assert.equal(await page.getByRole('button', { name: '最近删除', exact: true }).count(), 0)
    checks.push('首页直接删除契约；已下线最近删除入口不出现')
    await page.screenshot({ path: path.join(out, 'projects.png'), timeout: 60000 })
    fs.writeFileSync(
      path.join(out, 'results.json'),
      JSON.stringify({ passed: true, checks }, null, 2)
    )
  } catch (error) {
    await page.screenshot({ path: path.join(out, 'failure.png'), timeout: 60000 })
    throw error
  } finally {
    await browser.close()
  }
})().catch((error) => {
  process.stderr.write(String(error))
  process.exitCode = 1
})
