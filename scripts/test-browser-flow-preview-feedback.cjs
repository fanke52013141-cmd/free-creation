/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// A recoverable transport failure is not a stale proposal. Neither case may write to the canvas.
const { launchQaBrowser } = require('./qa-browser.cjs')
const assert = require('node:assert/strict')
;(async () => {
  const browser = await launchQaBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } })
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5196')
    await page.locator('.tl-canvas').waitFor()
    await page.evaluate(async () => {
      const project = (await import('/src/stores/app.ts')).useAppStore.getState().currentProject
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const shapeIds = () => [...editor.getCurrentPageShapeIds()].sort()
      window.qaProposal = { attempts: 0, cancels: 0, before: shapeIds(), shapeIds }
      const preview = {
        previewKind: 'patch', name: '审查提案', buildId: 'patch:qa-flow-09', nodeId: 'qa-flow-09',
        projectId: project.id, semanticRevision: 'r-0', state: 'preview', autoLayout: false,
        summary: { nodeCreated: 1, nodeUpdated: 0, nodeDeleted: 0, edgeCreated: 0, edgeDeleted: 0 },
        nodes: [], edges: [], ops: []
      }
      window.api.graphFlowAgent = async (request) => {
        if (request.action === 'list') return { ok: true, data: window.qaProposal.cancels ? [] : [preview] }
        if (request.action === 'prepare-patch') {
          const stale = ++window.qaProposal.attempts > 1
          return { ok: false, error: stale ? { code: 'FLOW_GRAPH_PATCH_PREVIEW_STALE', message: '预览已过期' }
            : { code: 'TEMPORARY_ERROR', message: '暂时无法读取' } }
        }
        if (request.action === 'discard') {
          window.qaProposal.cancels++
          return { ok: true, data: null }
        }
        throw Error('unexpected write: ' + request.action)
      }
    })
    const panel = page.locator('.flow-graph-preview-panel-item').filter({ hasText: '审查提案' })
    const confirm = panel.getByRole('button', { name: '确认落画布' })
    await confirm.click()
    await panel.getByText('暂时无法读取').waitFor()
    assert.equal(await confirm.isEnabled(), true)
    await confirm.click()
    await panel.getByText('此提案已失效。请取消后让发起方重新提交。').waitFor()
    const expired = panel.getByRole('button', { name: '提案已失效' })
    assert.equal(await expired.isDisabled(), true)
    assert.equal(await confirm.count(), 0)
    await panel.getByRole('button', { name: '取消' }).click()
    await panel.waitFor({ state: 'detached' })
    const result = await page.evaluate(() => ({
      attempts: window.qaProposal.attempts, cancels: window.qaProposal.cancels,
      changed: JSON.stringify(window.qaProposal.shapeIds()) !== JSON.stringify(window.qaProposal.before)
    }))
    assert.deepEqual(result, { attempts: 2, cancels: 1, changed: false })
    console.log('PASS: retry transient, retire stale, discard, zero graph changes')
  } finally {
    await browser.close()
  }
})().catch((error) => { console.error(error); process.exitCode = 1 })
