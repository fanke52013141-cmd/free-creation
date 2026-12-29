/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Browser adapter only. No model submission: the test constructs a local two-node graph
// and drives the same buttons and pointer handlers as the canvas user.
const { launchQaBrowser } = require('./qa-browser.cjs')
const assert = require('node:assert/strict')

const origin = process.env.CANVAS_QA_URL || process.env.BROWSER_ORIGIN || 'http://127.0.0.1:5173'

async function fixture(page, type, image = false) {
  const failure = await page.evaluate(async ({ type, image }) => {
    const { getNodeType } = await import('/src/nodes/registry.tsx')
    const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
    const panel = (await import('/src/stores/nodePanel.ts')).useNodePanelStore.getState()
    panel.close()
    editor.deleteShapes([...editor.getCurrentPageShapeIds()])
    editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
    const spec = getNodeType(type)
    const id = 'shape:qa-' + type
    editor.createShape({ id, type: 'node-card', x: image ? 410 : 342, y: image ? 100 : 172,
      props: { nodeType: type, title: spec.label, w: 340, h: 300, config: spec.initialConfig || '' } })
    if (!image) return null
    const canvas = document.createElement('canvas')
    canvas.width = 928
    canvas.height = 580
    canvas.getContext('2d').fillRect(0, 0, canvas.width, canvas.height)
    const file = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))
    const result = await window.api.importMediaBuffer({
      projectId: 'demo', data: new Uint8Array(await file.arrayBuffer()), name: 'local-ruler.png', mime: 'image/png'
    })
    if (!result.ok) throw new Error('Local image fixture failed')
    const asset = result.data
    const source = 'shape:qa-source-' + type
    editor.createShape({ id: source, type: 'node-card', x: 114, y: 100,
      props: { nodeType: 'image', title: '标尺', mediaId: asset.id, mediaPath: asset.path,
        mediaMime: asset.mime, w: 240, h: 240 } })
    const { tryConnect } = await import('/src/canvas/graph.ts')
    return tryConnect(editor, { shapeId: source, portId: 'out-image', portType: 'image' },
      id, undefined, 'in-image')
  }, { type, image })
  assert.equal(failure, null)
  const card = page.locator('[data-node-id="shape:qa-' + type + '"]')
  await card.waitFor({ state: 'visible' })
  return card
}

const button = (element, name) => element.getByRole('button', { name, exact: true })
const center = (r) => [r.x + r.width / 2, r.y + r.height / 2]
const at = (r, x, y) => [r.x + x * r.width, r.y + y * r.height]
async function drag(page, start, end) {
  await page.mouse.move(...start)
  await page.mouse.down()
  await page.mouse.move(...end, { steps: 8 })
  await page.mouse.up()
}

async function openSettings(page, card) {
  await button(card, '打开节点说明').click()
  await page.getByRole('tab', { name: '设置', exact: true }).click()
}

async function config(page, type) {
  return page.evaluate(async (type) => {
    const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
    return JSON.parse(editor.getShape('shape:qa-' + type).props.config)
  }, type)
}

async function verifyImageTools(page) {
  const card = await fixture(page, 'image-edit', true)
  await button(card, '打开工作台').click()
  const desk = page.getByRole('dialog', { name: 'P图工作台' })
  await button(desk, '矩形').click()
  const plane = desk.locator('.image-edit-plane')
  await plane.waitFor({ state: 'visible' })
  const bounds = await plane.boundingBox()
  const region = await desk.locator('.image-edit-preview').boundingBox()
  assert.ok(Math.abs(bounds.width / bounds.height - 928 / 580) < .001)
  assert.ok(bounds.y - region.y > 20, 'fixture must have letterboxing')
  await drag(page, at(bounds, .16, .05), at(bounds, .53, .90))
  const rectangle = desk.locator('.image-edit-rectangle')
  await rectangle.locator(':scope > rect.image-edit-mark').waitFor()
  assert.equal(await rectangle.count(), 1)
  assert.equal(await rectangle.locator(':scope > .image-edit-rect-corner').count(), 4)
  const afterDrag = await plane.boundingBox()
  for (const key of ['x', 'y', 'width', 'height'])
    assert.ok(Math.abs(afterDrag[key] - bounds[key]) < 1, 'image plane moved during drawing: ' + key)
  await drag(page, [bounds.x + 25, region.y + 5], [bounds.x + 155, region.y + 18])
  const { annotations } = await config(page, 'image-edit')
  assert.equal(annotations.length, 1, 'letterbox must not accept a second annotation')
  assert.ok(Math.abs(annotations[0].points[0].y - .05) * bounds.height < 1)
  assert.ok(Math.abs(annotations[0].points[1].y - .9) * bounds.height < 1)
  await desk.locator('.image-edit-model-row .app-select-trigger').first().click()
  await page.getByRole('listbox').waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('listbox').waitFor({ state: 'hidden' })
  assert.ok(await desk.isVisible(), 'first Escape closes only the menu')
  await page.keyboard.press('Escape')
  await desk.waitFor({ state: 'hidden' })

  await page.setViewportSize({ width: 1440, height: 900 })
  const crop = await fixture(page, 'image-crop', true)
  await openSettings(page, crop)
  await button(page, '四角透视').click()
  const preview = page.locator('.crop-preview')
  const overlay = preview.locator('.crop-quad-overlay')
  await overlay.waitFor()
  const box = await overlay.boundingBox()
  assert.ok(Math.abs(box.width / box.height - 928 / 580) < .025)
  assert.equal(await overlay.locator('polygon').getAttribute('points'), '10,10 90,10 90,90 10,90')
  const handle = preview.locator('.crop-handle').first()
  await drag(page, center(await handle.boundingBox()), at(box, .33, .39))
  const first = (await config(page, 'image-crop')).points[0]
  assert.ok(Math.abs(first.x - .33) < .012 && Math.abs(first.y - .39) < .012)
  const inline = crop.locator('.crop-inline-quad')
  const inlineBox = await inline.boundingBox()
  await drag(page, center(await inline.locator('.crop-inline-handle').first().boundingBox()), at(inlineBox, .24, .31))
  const next = await config(page, 'image-crop')
  assert.equal(next.mode, 'quad')
  assert.ok(Math.abs(next.points[0].x - .24) < .012 && Math.abs(next.points[0].y - .31) < .012)
}

async function verifyControls(page) {
  await page.setViewportSize({ width: 1024, height: 650 })
  const split = await fixture(page, 'image-split', true)
  await openSettings(page, split)
  const area = page.locator('.image-split-settings input[aria-label="面积缩放"]')
  await area.click()
  assert.equal(await area.inputValue(), '100')
  assert.equal(await area.evaluate(el => el === document.activeElement), true)
  await button(page.locator('.image-split-settings'), '面积缩放减少').click()
  assert.equal(await area.inputValue(), '99')

  const text = await fixture(page, 'text')
  const lines = Array.from({ length: 38 }, (_, i) => '第' + (i + 1) + '段').join('\n')
  await button(text, '输入文本').click()
  await text.locator('textarea').fill(lines)
  await button(text, '保存文本').click()
  await page.waitForFunction(() => {
    const element = document.querySelector('[data-node-id="shape:qa-text"]')
    return element?.getBoundingClientRect().height > 460
  })
  // No forced clicks: the dock used to cover the lower half of the action.
  await button(text, '编辑文本').click()
  await text.locator('textarea').fill('撤销这段文字')
  await text.locator('textarea').press('Escape')
  assert.equal(await text.locator('.node-text-body').textContent(), lines)

  const code = await fixture(page, 'code')
  await button(code, '添加输出参数').click()
  assert.equal(await code.locator('.code-output-row').count(), 2)
  await code.getByLabel('输出字段 2 名称').fill('renamed')
  await button(code, '添加输出参数').click()
  const saved = await config(page, 'code')
  assert.deepEqual(saved.outputs.map(o => o.portId), ['out-output', 'out-output2', 'out-output3'])
}

;(async () => {
  const browser = await launchQaBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 650 } })
    await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 120_000 })
    await page.locator('.tl-canvas').waitFor({ timeout: 120_000 })
    await verifyImageTools(page)
    await verifyControls(page)
    console.log('PASS: image bounds, crop sync, modal dismissal, steppers, draft cancellation and code ports')
  } finally {
    await browser.close()
  }
})().catch(error => { console.error(error); process.exitCode = 1 })
