// Real Chromium canvas and controls, with a controllable local gateway receipt.
// No external endpoint, credentials or paid generation. Seed only stored states
// that are otherwise impossible to produce on demand (legacy and frozen Flow).
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { launchQaBrowser } = require('./qa-browser.cjs')
const { qaOutputPath } = require('./qa-output.cjs')

const widths = [[1366, 768], [1024, 650], [800, 560]].filter(([width]) =>
  !process.env.CANVAS_QA_WIDTH || String(width) === process.env.CANVAS_QA_WIDTH
)
const expectFixes = process.env.CANVAS_QA_PROCESS_BASELINE !== '1'
const output = qaOutputPath('qa/pi-process-audit')
const work = { mode: 'text', system: '读上游脚本，按镜头提取动作、景别和时长。', retry: { maxRetries: 0, backoffMs: 1000 } }
const processId = 'shape:audit-process'
const sourceId = 'shape:audit-source'
const source = '清晨，女孩推开面包店的门。镜头从门铃移到柜台，一只橘猫正在打盹。'
const task = '读上游脚本，按镜头提取动作、景别和时长。\n'.repeat(16) + '保留最后一条约束。'
const result = '01 近景｜门被推开，门铃摇晃。\n'.repeat(32) + '末尾：橘猫睁开眼。'

async function audit(browser, width, height) {
  const page = await browser.newPage({ viewport: { width, height } })
  page.on('pageerror', error => { if (!error.message.includes('source image cannot be decoded')) console.log('pageerror', error.message) })
  page.on('console', message => { if (message.type() === 'error') console.log('console error', message.text().slice(0, 280)) })
  page.on('response', response => { if (response.status() >= 400) console.log(response.status(), response.url().slice(0,200)) })
  const at = (name) => output + '/' + width + '-' + name + '.png'
  const snap = async name => { await page.waitForTimeout(120); await page.screenshot({ path: at(name) }) }
  const card = page.locator('[data-node-id="' + processId + '"]')
  const drawer = page.locator('.node-contract-panel')
  const settings = drawer.locator('.ai-process-settings')
  const info = card.getByRole('button', { name: '打开节点说明', exact: true })
  const run = card.getByRole('button', { name: '运行节点', exact: true })
  const choose = async (button, option, strategy) => {
    await button.click()
    if (strategy === 'menu-screenshot') await snap('model-menu')
    await page.getByRole('option', { name: option, exact: true }).click()
  }
  const findings = {}
  const change = async (patch) => page.evaluate(async ({ processId, patch }) => {
    const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
    editor.updateShape({ id: processId, type: 'node-card', ...patch })
  }, { processId, patch })
  const park = async (side = false) => {
    await page.evaluate(async ({ processId, side }) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const shape = editor.getShape(processId)
      const edge = side ? document.querySelector('.node-contract-panel').getBoundingClientRect().left : innerWidth
      editor.setCamera({
        x: Math.max(172, (edge - 340) / 2) - shape.x,
        y: (side ? 25 : 80) - shape.y, z: 1
      }, { immediate: true })
    }, { processId, side })
    await page.waitForTimeout(100)
  }
  const shapeState = () => page.evaluate(async id => {
    const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
    const shape = editor.getShape(id)
    return { result: shape.meta.nodeResult, run: shape.meta.nodeRun, config: JSON.parse(shape.props.config || '{}') }
  }, processId)
  try {
    page.setDefaultTimeout(8500)
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5173', { timeout: 50000 })
    await page.waitForSelector('.tl-canvas', { timeout: 31000 })
    await page.waitForFunction(async () => Boolean((await import('/src/stores/editor.ts')).useEditorStore.getState().editor))
    await page.evaluate(async ({ source, processId, sourceId }) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      const { useGatewayStore } = await import('/src/stores/gateway.ts')
      const providers = [
        { id: 'writer', name: '分镜实验室·Creative Storyboard Editorial Department', hasApiKey: true,
          models: [{ id: 'draft', name: '中文长模型名称：精确分镜与动作节奏拆解模型 Storyboard-Maker-Very-Long-Model-Name', modality: 'text', operations: ['text.generate'] }] },
        { id: 'fallback', name: '本地模型', hasApiKey: true,
          models: [{ id: 'draft', name: '备用写作模型', modality: 'text', operations: ['text.generate'] }] }
      ]
      useGatewayStore.setState({ loaded: true, providers })
      window.processAudit = { calls: [], binding: 'writer', event: null }
      window.api.models.resolveBinding = async () => ({ ok: true, data: { providerId: window.processAudit.binding, modelId: 'draft' } })
      window.api.gateway.onEvent = listener => { window.processAudit.event = listener; return () => { window.processAudit.event = null } }
      window.api.gateway.chatStart = async input => {
        const taskId = 'browser-process-' + (window.processAudit.calls.length + 1)
        window.processAudit.calls.push({ taskId, input })
        return { ok: true, data: { taskId } }
      }
      editor.createShape({ id: sourceId, type: 'node-card', x: 30, y: 30, props: { nodeType: 'text', title: '脚本原稿', text: source } })
      editor.createShape({ id: processId, type: 'node-card', x: 410, y: 35,
        props: { nodeType: 'ai-process', title: 'AI 处理' } })
      editor.selectNone()
    }, { source, processId, sourceId })

    await park()
    await card.getByRole('button', { name: '配置处理设置' }).waitFor()
    await snap('empty')
    assert.equal(await card.locator('.connected-inputs').count(), 0)
    await run.click()
    await page.getByText('补充运行输入', { exact: true }).waitFor()
    await snap('missing-input')
    await page.getByRole('button', { name: '取消运行', exact: true }).click()
    assert.equal(await page.evaluate(() => window.processAudit.calls.length), 0)

    await change({ props: { config: JSON.stringify(work) } })
    await page.evaluate(async ({ processId, sourceId }) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const { createEdge } = await import('/src/canvas/graph.ts')
      if (!createEdge(editor, { shapeId: sourceId, portId: 'out-text' }, { shapeId: processId, portId: 'in-text' }))
        throw Error('fixture connection failed')
    }, { processId, sourceId })
    assert.equal(await card.locator('.connected-inputs').count(), 1)
    await card.locator('.connected-inputs button').click()
    await page.locator('.reference-fullview').getByText(source, { exact: true }).waitFor()
    await snap('reference')
    await page.keyboard.press('Escape')
    await page.locator('.reference-fullview').waitFor({ state: 'hidden' })
    await page.evaluate(async ({ sourceId }) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.updateShape({ id: sourceId, type: 'node-card', props: { text: '' } })
    }, { sourceId })
    await card.locator(':is(.node-status, .node-status-caption)[aria-label*="等待上游结果"]').waitFor()
    assert.ok(await run.isDisabled())
    findings.upstream = await card.innerText()
    if (expectFixes) assert.match(findings.upstream, /等待上游结果/)
    await snap('upstream-wait')
    await page.evaluate(async ({ source, sourceId }) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.updateShape({ id: sourceId, type: 'node-card', props: { text: source } })
    }, { source, sourceId })
    await card.getByRole('button', { name: '配置处理设置' }).click()
    await settings.waitFor()
    await park(true)
    const taskInput = settings.getByRole('textbox', { name: '系统提示词' })
    const model = settings.locator('[id^="ai-process-model-"]')
    const mode = settings.locator('[id^="ai-process-output-"]')
    const schema = settings.locator('[id^="ai-process-schema-"]')
    await model.getByText(/跟随默认/).waitFor()
    await taskInput.fill(task)
    await taskInput.blur()
    await page.waitForFunction(async ({ task, processId }) => {
      const e = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      return JSON.parse(e.getShape(processId).props.config).system === task
    }, { task, processId })
    await snap('long-task')
    findings.taskText = await card.locator('.process-task-preview p').evaluate(el => ({
      fullPixels: el.scrollHeight, visible: el.clientHeight, cursor: getComputedStyle(el).cursor,
      browserTitle: Boolean(el.getAttribute('title'))
    }))
    await choose(model, '本地模型 · 备用写作模型', 'menu-screenshot')
    assert.equal((await shapeState()).config.modelKey, 'fallback::draft')
    await choose(model, '跟随默认模型')
    await choose(mode, 'JSON')
    await schema.click()
    await snap('schema-menu')
    await page.getByRole('option', { name: '分镜（storyboard.shots@1）', exact: true }).click()
    assert.deepEqual((await shapeState()).config.jsonSchema, { id: 'storyboard.shots', version: 1 })
    await settings.locator('summary').click()
    await settings.getByRole('spinbutton', { name: '最大输出' }).fill('1024')
    await settings.getByRole('spinbutton', { name: '自动重试' }).press('Tab')
    assert.equal((await shapeState()).config.maxTokens, 1024)
    await settings.getByRole('spinbutton', { name: '自动重试' }).scrollIntoViewIfNeeded()
    await snap('advanced')
    const measure = async () => settings.evaluate(el => {
      const s = el.closest('.contract-scroll')
      const p = el.closest('.node-contract-panel')
      return {
        panel: p.getBoundingClientRect().toJSON(), scroller: s.getBoundingClientRect().toJSON(),
        contentHeight: s.scrollHeight, horizontalOverflow: s.scrollWidth - s.clientWidth,
        actualChrome: scrollbarsThickness(s),
        texts: [...el.querySelectorAll('.process-notice, .contract-settings-hint')].map(e => [e.textContent, e.offsetHeight])
      }
      function scrollbarsThickness(el) { return el.offsetWidth - el.clientWidth }
    })
    findings.advanced = await measure()
    await drawer.getByRole('tab', { name: '输入输出', exact: true }).click()
    await drawer.locator('.contract-scroll').getByText('输入', { exact: true }).first().waitFor()
    await snap('io')
    await drawer.getByRole('tab', { name: '概览', exact: true }).click()
    await drawer.getByText('当前状态', { exact: true }).waitFor()
    await snap('overview')
    await drawer.getByRole('tab', { name: '运行', exact: true }).click()
    await drawer.getByText('运行操作', { exact: true }).waitFor()
    await snap('run-empty')

    const frozen = {
      ...work, mode: 'json', jsonSchema: { id: 'storyboard.shots', version: 2 },
      featureKey: 'vision.processing', flowJsonModel: { featureKey: 'vision.processing', expectedModelKey: 'fallback::draft', requestBudgetBytes: 8192 }
    }
    await change({ props: { config: JSON.stringify(frozen) } })
    await drawer.getByRole('tab', { name: '设置', exact: true }).click()
    await settings.getByText('绑定已变更，请先恢复指定模型。').waitFor()
    assert.ok(await model.isDisabled() && await mode.isDisabled() && await schema.isDisabled())
    assert.equal(await taskInput.isEditable(), false)
    assert.equal(await settings.locator('.cap-summary').count(), 0)
    findings.pinLabel = await model.textContent()
    if (expectFixes) {
      assert.equal(findings.pinLabel, '备用写作模型')
      await settings.getByText(/^当前绑定：中文长模型名称/).waitFor()
      await settings.getByRole('button', { name: '前往设置', exact: true }).click()
      assert.equal(await page.evaluate(async () => {
        const { useGatewayStore } = await import('/src/stores/gateway.ts')
        return useGatewayStore.getState().settingsOpen
      }), true)
      await page.keyboard.press('Escape')
      await settings.waitFor()
    }
    await snap('flow-locked')
    findings.flow = await measure()

    await change({ props: { config: JSON.stringify(work) } })
    await drawer.getByRole('button', { name: /关闭/ }).first().click()
    await park()
    await run.click()
    await page.waitForFunction(() => window.processAudit.calls.length === 1)
    await info.click()
    await drawer.getByRole('tab', { name: '运行', exact: true }).click()
    findings.crossEntryDisabled = await drawer.getByRole('button', { name: '运行至此节点', exact: true }).isDisabled()
    if (expectFixes) assert.equal(findings.crossEntryDisabled, true)
    await snap('running')
    await drawer.getByRole('tab', { name: '设置', exact: true }).click()
    await settings.getByText('运行期间设置只读。').waitFor()
    assert.ok(await model.isDisabled())
    await snap('running-settings')
    await page.evaluate(() => window.processAudit.event({ kind: 'chat-error', taskId: 'browser-process-1', error: '服务暂时不可用，请稍后重试。' }))
    await page.waitForFunction(async id => {
      const e = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      return e.getShape(id)?.meta.nodeRun?.status === 'failed'
    }, processId)
    await park(true)
    await page.locator('.global-toast').waitFor({ state: 'hidden' })
    await snap('error')
    findings.error = await card.innerText()
    if (expectFixes) {
      assert.match(findings.error, /执行失败/)
      await drawer.getByRole('button', { name: /关闭/ }).first().click()
      await park()
      await card.getByRole('button', { name: '查看运行详情', exact: true }).click()
      assert.equal(await drawer.getByRole('tab', { name: '运行', exact: true }).getAttribute('aria-selected'), 'true')
    } else await drawer.getByRole('tab', { name: '运行', exact: true }).click()
    await drawer.locator('.contract-run-record.failed > summary').click()
    await drawer.locator(".contract-run-error").filter({hasText:"服务暂时不可用"}).waitFor()
    await snap('error-detail')
    await drawer.getByRole('button', { name: /关闭/ }).first().click()
    await park()
    await run.click()
    // Retrying an accepted task with an ambiguous outcome must never silently dispatch.
    const review = page.getByRole('dialog', { name: '核对原任务后再运行' })
    await review.waitFor()
    assert.equal(await page.evaluate(() => window.processAudit.calls.length), 1)
    await review.getByRole('button', { name: '暂不重跑' }).click()
    await review.waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => window.processAudit.calls.length), 1)
    assert.equal((await shapeState()).run.requiresResultCheck, true)
    await run.click()
    await review.getByRole('button', { name: '已核对，重新发起' }).click()
    await page.waitForFunction(() => window.processAudit.calls.length === 2)
    await page.evaluate(text => {
      window.processAudit.event({ kind: 'chat-delta', taskId: 'browser-process-2', text })
      window.processAudit.event({ kind: 'chat-done', taskId: 'browser-process-2' })
    }, result)
    const readout = card.getByRole('textbox', { name: '完整处理结果' })
    await readout.waitFor()
    assert.equal(await readout.textContent(), result)
    assert.equal((await shapeState()).run.status, 'success')
    await snap('result-top')
    await readout.focus()
    await page.keyboard.press('End')
    await readout.hover()
    await page.mouse.wheel(0, 1800)
    await page.waitForTimeout(180)
    findings.result = await readout.evaluate(el => ({ scroll: el.scrollTop, maxScroll: el.scrollHeight - el.clientHeight, horizontal: el.scrollWidth - el.clientWidth }))
    await snap('result-end')
    assert.ok(findings.result.scroll > 0)
    await info.click()
    await drawer.getByRole('tab', { name: '运行', exact: true }).click()
    await drawer.locator('.contract-run-record.success > summary').click()
    await snap('run-success')
    await drawer.getByRole('button', { name: /关闭/ }).first().click()
    await park()
    // Historical light compatibility. Project has no current theme toggle.
    await page.evaluate(() => document.querySelectorAll('.canvas-page.canvas-theme-dark,.canvas-host.canvas-theme-dark')
      .forEach(el => el.classList.replace('canvas-theme-dark', 'canvas-theme-light')))
    await snap('light-result')
    await page.evaluate(() => document.querySelectorAll('.canvas-page.canvas-theme-light,.canvas-host.canvas-theme-light')
      .forEach(el => el.classList.replace('canvas-theme-light', 'canvas-theme-dark')))
    findings.calls = await page.evaluate(() => window.processAudit.calls.map(call => ({
      expectedSource: call.input.messages.some(m => typeof m.content === 'string' && m.content.includes('女孩推开面包店的门')),
      taskId: call.taskId
    })))
    assert.ok(findings.calls.every(call => call.expectedSource))
    return { width, height, ...findings }
  } catch (error) {
    await snap('aborted').catch(() => {})
    throw error
  } finally {
    await page.close()
  }
}

;(async () => {
  fs.mkdirSync(output, { recursive: true })
  const browser = await launchQaBrowser()
  const summary = []
  try {
    for (const [width, height] of widths) {
      const result = await audit(browser, width, height)
      summary.push(result)
      fs.writeFileSync(output + '/metrics.json', JSON.stringify(summary, null, 2))
      console.log('AI process second pass:', width, height, 'full click path verified')
    }
  } finally { await browser.close() }
})().catch(error => { console.error(error); process.exitCode = 1 })
