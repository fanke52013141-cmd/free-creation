/* eslint-disable @typescript-eslint/no-require-imports */
const assert = require('node:assert/strict')
const { launchQaBrowser } = require('./qa-browser.cjs')

;(async () => {
  const browser = await launchQaBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5196')
    await page.waitForSelector('.tl-canvas')
    await page.evaluate(async () => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      const editor = useEditorStore.getState().editor
      const { collapseGroup } = await import('/src/canvas/stack-collapse.ts')
      editor.createShape({ id: 'shape:preview-group', type: 'group', x: 180, y: 180 })
      for (const [index, nodeType] of ['video', 'image', 'audio', 'processor', 'text'].entries()) {
        editor.createShape({
          id: `shape:preview-${nodeType}`,
          type: 'node-card',
          parentId: 'shape:preview-group',
          x: index * 360,
          y: 0,
          props: { nodeType, title: nodeType, text: nodeType === 'text' ? '正文预览' : '' }
        })
      }
      editor.setCamera({ x: 0, y: 0, z: 0.6 }, { immediate: true })
      window.collapseQaGroup = () => collapseGroup(editor, 'shape:preview-group', '测试资产全名')
      window.zoomQaGroup = (z) => { editor.setCamera({ x: 0, y: 0, z }, { immediate: true }) }
      window.readQaGroup = () => ['video', 'image', 'audio', 'processor', 'text'].map((type) => {
        const shape = editor.getShape('shape:preview-' + type)
        return { id: shape.id, x: shape.x, y: shape.y, index: shape.index, role: shape.meta.stackRole,
          w: shape.props.w, h: shape.props.h, parentId: shape.parentId }
      })
      window.selectQaGroup = () => { editor.select('shape:preview-group') }
      window.focusQaGroup = (focused) => { editor.setFocusedGroup(focused ? 'shape:preview-group' : null) }
      window.restoreStaleQaRole = () => {
        editor.updateShape({ id: 'shape:preview-image', type: 'node-card', meta: { stackRole: 'member' } })
      }
    })
    async function checkHeaderScale(frameSelector, titleSelector, buttonSelector) {
      const frame = page.locator(frameSelector)
      for (const zoom of [0.4, 1, 0.6]) {
        await page.evaluate((z) => window.zoomQaGroup(z), zoom)
        await page.waitForFunction(
          ({ selector, z }) => {
            const frame = document.querySelector(selector)
            return frame && Number(getComputedStyle(frame).getPropertyValue('--group-zoom')) === z
          },
          { selector: frameSelector, z: zoom }
        )
        const fontSize = await frame.locator(titleSelector).evaluate((title) => parseFloat(getComputedStyle(title).fontSize))
        const icon = await frame.locator(buttonSelector + ' svg').boundingBox()
        assert.ok(Math.abs(fontSize - 13 * zoom) < 0.1, '标题随画布缩放')
        assert.ok(icon && Math.abs(icon.width - 16 * zoom) < 0.1, '图标与标题同倍率缩放')
      }
    }
    await checkHeaderScale('.canvas-group-outline', ':scope > span', '.canvas-group-collapse-btn')
    const before = await page.evaluate(() => window.readQaGroup())
    await page.evaluate(() => window.focusQaGroup(true))
    const nativeOutline = page.locator('.canvas-page .tl-group')
    await nativeOutline.waitFor({ state: 'attached' })
    assert.equal(await nativeOutline.isVisible(), false)
    await page.evaluate(() => window.focusQaGroup(false))
    await page.evaluate(() => window.collapseQaGroup())
    await page.locator('.canvas-combo-title').getByText('测试资产全名', { exact: true }).waitFor()
    await checkHeaderScale('.canvas-combo-frame', '.canvas-combo-title', '.canvas-combo-btn:not(.canvas-combo-run)')
    const front = page.locator('.node-card-wrap.stack-top')
    assert.equal(await page.locator('.canvas-combo-frame').evaluate((frame) => getComputedStyle(frame).borderTopWidth), '0px')
    await front.locator('[data-node-type="video"]').waitFor()
    assert.equal(await front.locator('.node-header').isVisible(), true)
    assert.equal(await front.locator('.node-body').isVisible(), true)
    assert.equal(await page.locator('.collapsed-stack-layer').count(), 4)
    const collapsed = await page.evaluate(() => window.readQaGroup())
    const offsets = collapsed.map((shape) => shape.x).sort((a, b) => a - b)
    assert.ok(offsets.slice(2).every((x, i) => Math.abs(x - offsets[i + 1] - (offsets[1] - offsets[0])) < 0.001))
    const expandButton = page.getByRole('button', { name: '展开组合', exact: true })
    assert.equal(await expandButton.locator('svg').getAttribute('width'), '14')
    assert.equal(await expandButton.locator('svg rect').count(), 0)
    await expandButton.click()
    await front.waitFor({ state: 'detached' })
    const layout = (shapes) => shapes.map(({ id, x, y, w, h, index }) => ({ id, x, y, w, h, index }))
    assert.deepEqual(layout(await page.evaluate(() => window.readQaGroup())), layout(before))
    await page.evaluate(() => window.collapseQaGroup())
    await front.waitFor()
    await page.evaluate(() => window.selectQaGroup())
    const comboFrame = page.locator('.canvas-combo-frame')
    const borders = () => comboFrame.evaluate((frame) => [
      getComputedStyle(frame).borderTopStyle,
      getComputedStyle(frame, '::before').borderTopStyle
    ])
    assert.deepEqual(await borders(), ['none', 'dashed'])
    assert.equal(await page.locator('.canvas-selection-underlay').count(), 0)
    await page.getByRole('button', { name: '取消组合', exact: true }).click()
    await front.waitFor({ state: 'detached' })
    assert.ok((await page.evaluate(() => window.readQaGroup())).every((shape) => !shape.role && shape.parentId.startsWith('page:')))
    assert.equal(await page.locator('.collapsed-stack-layer').count(), 0)
    await page.evaluate(() => window.restoreStaleQaRole())
    for (const type of ['video', 'image', 'audio', 'processor', 'text']) {
      await page.locator('[data-node-type="' + type + '"] .node-body').first().waitFor()
    }
    await page.evaluate(async () => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      const { insertLibraryResourceById } = await import('/src/library/insertResource.ts')
      const editor = useEditorStore.getState().editor
      window.api.getLibraryResource = async () => ({ ok: true, data: {
        id: 'qa-resource', formPreset: 'custom', selectedTitle: '资产库原始名称',
        selectedRevisionId: 'qa-revision', selectedRevisionNumber: 1,
        components: ['a', 'b'].map((id) => ({ id, role: id, valueType: 'text', text: id, metadata: {} }))
      } })
      window.api.materializeLibraryResource = async () => ({ ok: true, data: { usageId: 'qa-usage', componentAssets: [] } })
      await insertLibraryResourceById(editor, 'qa-project', 'qa-resource', { x: 500, y: 400 })
    })
    const assetGroup = page.locator('.canvas-group-outline').filter({ hasText: '资产库原始名称' })
    await assetGroup.waitFor()
    const collapseButton = assetGroup.getByRole('button', { name: '折叠组合', exact: true })
    assert.equal(await collapseButton.locator('svg rect').count(), 3)
    await collapseButton.click()
    await page.locator('.canvas-combo-title').getByText('资产库原始名称', { exact: true }).waitFor()
    console.log('PASS: full priority node, evenly spaced stack, asset name, expansion and cancellation')
  } finally {
    await browser.close()
  }
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
