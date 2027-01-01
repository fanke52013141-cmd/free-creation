'use strict'
// Real mounted CanvasEditor and FlowGraphPreviewPanel, controlled browser bridge.
// One synthetic pending revision, one trusted click; never confirms a plan or writes a real project.
const assert = require('node:assert/strict')
const { launchQaBrowser } = require('../qa-browser.cjs')
async function observe(page, width, height, withDrawer) {
  await page.setViewportSize({ width, height })
  await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5196')
  await page.locator('.tl-canvas').waitFor()
  if (withDrawer) await page.getByRole('button', { name: '打开流程总览' }).click()
  await page.evaluate(() => {
    const preview = {
      buildId: 'qa-pointer-v2',
      nodeId: 'shape:qa-pointer',
      projectId: 'demo',
      source: 'graph',
      semanticRevision: 'qa',
      state: 'preview',
      planRevision: { revision: 2 },
      nodes: [],
      edges: [],
      graph: { name: '合成预览', nodes: [] }
    }
    window.api.flowStageFeature = async () => ({
      ok: true,
      data: { enabled: window.__previewFeature === true }
    })
    const original = window.api.graphFlowAgent
    const log = (window.__previewPointer = {
      discardCalls: 0,
      confirmCalls: 0,
      clicks: 0,
      pointerDown: 0,
      state: 'preview'
    })
    window.api.graphFlowAgent = async (input) => {
      if (input.projectId !== 'demo') return original(input)
      if (input.action === 'list') return { ok: true, data: [{ ...preview }] }
      if (input.action === 'discard' && input.buildId === preview.buildId) {
        log.discardCalls++
        log.state = preview.state = 'discarded'
        return { ok: true, data: { ...preview } }
      }
      if (input.action === 'authorize' || input.action === 'confirm') log.confirmCalls++
      throw Error('Unexpected operation in controlled pointer test')
    }
    for (const [event, field] of [
      ['pointerdown', 'pointerDown'],
      ['click', 'clicks']
    ]) {
      document.addEventListener(
        event,
        (e) => {
          if (
            e.isTrusted &&
            e.target instanceof Element &&
            e.target.closest('.flow-graph-preview-discard')
          )
            log[field]++
        },
        true
      )
    }
    window.dispatchEvent(new Event('flow-plan-preview-updated'))
  })
  const item = page.locator('.flow-graph-preview-panel-item[data-plan-revision="2"]')
  const btn = item.getByRole('button', { name: '取消', exact: true })
  await btn.waitFor()
  // Confirm remains gated, independent of whether the preview owns the pointer.
  const confirm = item.getByRole('button', { name: '确认落画布', exact: true })
  assert(await confirm.isDisabled())
  await page.evaluate(() => {
    window.__previewFeature = true
    window.dispatchEvent(new Event('focus'))
  })
  await page.waitForFunction(
    () => document.querySelector('.flow-graph-preview-confirm')?.disabled === false
  )
  await page.evaluate(() => {
    window.__previewFeature = false
    window.dispatchEvent(new Event('focus'))
  })
  await page.waitForFunction(
    () => document.querySelector('.flow-graph-preview-confirm')?.disabled === true
  )
  if (withDrawer && width < 1000) {
    const summary = item.locator('summary')
    await summary.click()
    assert.equal(await item.locator('details').getAttribute('open'), '')
    assert.equal(await page.locator('.side-panel').count(), 1)
    await summary.click()
    assert.equal(await item.locator('details').getAttribute('open'), null)
  }
  await btn.click({ timeout: 15000 })
  let failed = false
  try {
    await item.waitFor({ state: 'hidden', timeout: 15000 })
  } catch (e) {
    if (e.name !== 'TimeoutError') throw e
    failed = true
  }
  const observation = await page.evaluate(() => ({
    ...window.__previewPointer,
    drawer: !!document.querySelector('.side-panel'),
    active: document.querySelectorAll('.flow-graph-preview-panel-item').length,
    canvasNodes: document.querySelectorAll('.node-card-wrap').length
  }))
  console.log(JSON.stringify({ width, height, withDrawer, failed, ...observation }))
  assert.deepEqual(
    { failed, ...observation },
    {
      failed: false,
      discardCalls: 1,
      confirmCalls: 0,
      clicks: 1,
      pointerDown: 1,
      state: 'discarded',
      drawer: withDrawer,
      active: 0,
      canvasNodes: 0
    }
  )
  if (withDrawer) {
    const point = await page.evaluate(() => {
      for (const x of [0.42, 0.34, 0.26, 0.18])
        for (const y of [0.55, 0.61, 0.47]) {
          const px = Math.floor(innerWidth * x),
            py = Math.floor(innerHeight * y),
            el = document.elementFromPoint(px, py)
          if (el?.closest('.tl-container') && !el.closest('.side-panel, .flow-graph-preview-panel'))
            return { x: px, y: py }
        }
      return null
    })
    assert(point, 'a real unobstructed canvas target is required')
    await page.mouse.click(point.x, point.y)
    await page.locator('.side-panel').waitFor({ state: 'hidden', timeout: 15000 })
  }
}
;(async () => {
  const url = new URL(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5196')
  assert.equal(url.hostname, '127.0.0.1')
  const browser = await launchQaBrowser()
  try {
    for (const [width, height, withDrawer] of [
      [1366, 768, true],
      [1366, 768, false],
      [960, 640, true],
      [680, 700, true]
    ]) {
      const page = await browser.newPage()
      await page.route('**/*', (r) => {
        const u = new URL(r.request().url())
        return u.protocol === 'data:' || u.protocol === 'blob:' || u.origin === url.origin
          ? r.continue()
          : r.abort()
      })
      try {
        await observe(page, width, height, withDrawer)
      } finally {
        await page.close()
      }
    }
    console.log(
      'PASS: actual CanvasEditor preview owns its pointer gesture with and without the drawer; one discard and no confirmation'
    )
  } finally {
    await browser.close()
  }
})().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
