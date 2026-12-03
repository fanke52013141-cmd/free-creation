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
      collapseGroup(editor, 'shape:preview-group')
      editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
    })
    const preview = page.locator('.node-combo-preview')
    await preview.waitFor()
    for (const kind of ['video', 'image', 'audio']) {
      await page.waitForFunction((title) => document.querySelector('.node-combo-preview-title strong')?.textContent === title, kind)
      assert.equal(await preview.count(), 1)
      await page.evaluate(async (nodeType) => {
        const { useEditorStore } = await import('/src/stores/editor.ts')
        useEditorStore.getState().editor.deleteShape(`shape:preview-${nodeType}`)
      }, kind)
    }
    await page.waitForFunction(() => document.querySelector('.node-combo-preview-text')?.textContent === '正文预览')
    assert.equal(await page.locator('.node-combo-hint').count(), 0)
    await page.evaluate(async () => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      useEditorStore.getState().editor.updateShape({
        id: 'shape:preview-text', type: 'node-card', props: { nodeType: 'file', title: '其他节点' }
      })
    })
    await page.waitForFunction(() => document.querySelector('.node-combo-preview-title strong')?.textContent === '其他节点')
    await page.getByRole('button', { name: '展开组合', exact: true }).click()
    await preview.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.node-card-wrap[data-node-id="shape:preview-text"].stack-top').count(), 0)
    console.log('PASS: collapsed group preview priority, fallback and expand')
  } finally {
    await browser.close()
  }
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
