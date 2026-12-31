/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { qaOutputPath } = require('./qa-output.cjs')
// Deterministic UI fixture, not a paid supplier acceptance.
const { launchQaBrowser } = require('./qa-browser.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
;(async () => {
  const browser = await launchQaBrowser()
  const out = path.resolve(qaOutputPath('artifacts/chat-image-skill-2026-10-06/browser'))
  fs.mkdirSync(out, { recursive: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5191')
    await page.locator('.node-palette').waitFor()
    await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const store = (await import('/src/stores/gateway.ts')).useGatewayStore
      const provider = { id: 'qa-images', name: '本地测试夹具', specId: 'toapis', baseURL: 'https://example.invalid',
        hasApiKey: true, createdAt: 0, models: [{ id: 'gpt-image-2-vip', modality: 'image', operations: ['image.generate'] }, { id: 'text-fixture', modality: 'text' }] }
      store.setState({ providers: [provider], loaded: true })
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      editor.createShape({ id: 'shape:chat-images', type: 'node-card', x: 340, y: 180, props: { nodeType: 'chat', title: '生图对话', text: JSON.stringify({
        messages: [], modelKey: 'qa-images::text-fixture', autoCompress: false,
        conversations: [{ id: 'fixture', title: '很长很长的历史对话标题用于验证单行省略样式和窄屏幕显示效果', messages: [], createdAt: 1, updatedAt: 1 }], activeConversationId: 'fixture',
        imageSkill: { enabled: true, modelKey: 'qa-images::gpt-image-2-vip', resolution: '1k' }
      }) } })
      editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
      window.__chatImageCalls = []
      window.__chatDownloadCalls = []
      const project = (await import('/src/stores/app.ts')).useAppStore.getState().currentProject
      const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1024
      const context = canvas.getContext('2d'); context.fillStyle = '#2677dd'; context.fillRect(0, 0, 1024, 1024)
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
      const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()))
      window.api.gateway.imageGenerate = async input => {
        window.__chatImageCalls.push(input)
        if (window.__chatImageCalls.length === 1) {
          await new Promise(resolve => { window.__releaseFirstImage = resolve })
        }
        return window.api.importMediaBuffer({ projectId: project.id, data: bytes, mime: 'image/png', name: '本地生图测试.png' })
      }
      window.api.batchExportMedia = async (projectId, ids) => {
        window.__chatDownloadCalls.push({ projectId, ids })
        return { ok: true, data: { exported: ids.length, failed: 0, targetDir: 'fixture-download' } }
      }
    })
    await page.getByRole('button', { name: '打开对话', exact: true }).click()
    const dialog = page.locator('.chat-dialog')
    await page.getByRole('button', { name: '全屏显示' }).click()
    assert.equal(await dialog.evaluate(element => Math.round(element.getBoundingClientRect().width)), 1440)
    await page.getByRole('button', { name: '退出全屏' }).click()
    assert.ok(await dialog.evaluate(element => element.getBoundingClientRect().width) < 1440)
    assert.equal(await page.locator('.chat-dialog-model-dot').count(), 0)
    await page.locator('input[type=file]').setInputFiles({ name: '测试附件.txt', mimeType: 'text/plain', buffer: Buffer.from('附件正文') })
    await dialog.getByRole('button', { name: '预览附件 测试附件.txt' }).hover()
    await dialog.getByText('附件正文').waitFor()
    await page.getByRole('button', { name: '移除 测试附件.txt' }).click()
    await page.getByText('测试附件.txt').waitFor({ state: 'detached' })
    assert.equal(await page.getByText('测试附件.txt').count(), 0)
    await dialog.locator('input[type=file]').setInputFiles(path.resolve('test/fixtures/agent-review-red.mp4'))
    await dialog.getByRole('button', { name: '预览附件 agent-review-red.mp4' }).hover()
    await page.waitForFunction(() => document.querySelector('.chat-file-preview video')?.videoWidth > 0)
    await dialog.getByRole('button', { name: '移除 agent-review-red.mp4' }).click()
    const title = await page.locator('.chat-dialog-session-picker .app-select > span:first-child').evaluate(element => ({
      whiteSpace: getComputedStyle(element).whiteSpace,
      overflow: getComputedStyle(element).overflow,
      textOverflow: getComputedStyle(element).textOverflow,
      truncated: element.scrollWidth > element.clientWidth
    }))
    assert.deepEqual(title, { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', truncated: true })
    const modeTrigger = page.getByRole('combobox', { name: '发送方式', exact: true })
    const triggerBounds = await modeTrigger.boundingBox()
    await modeTrigger.click()
    const modeMenu = page.getByRole('listbox')
    await modeMenu.waitFor()
    const menuBounds = await modeMenu.boundingBox()
    assert.equal(await modeMenu.getAttribute('data-side'), 'top')
    assert.ok(menuBounds.y >= 0 && menuBounds.y + menuBounds.height <= triggerBounds.y, '底部菜单向上展开且完整可见')
    await page.screenshot({ path: path.join(out, 'empty-menu.png') })
    await page.getByRole('option', { name: '生图', exact: true }).click()
    await page.getByRole('textbox', { name: '输入消息' }).fill('画一张蓝色背景')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    const loading = page.locator('.chat-dialog-thinking .generation-loading-card')
    await loading.waitFor()
    assert.equal(await loading.evaluate(element => getComputedStyle(element).backgroundImage), 'none')
    assert.equal(await loading.evaluate(element => getComputedStyle(element).boxShadow), 'none')
    await page.waitForFunction(() => typeof window.__releaseFirstImage === 'function')
    await page.evaluate(() => window.__releaseFirstImage())
    await page.locator('.chat-dialog-image img').waitFor()
    assert.equal(await page.locator('.chat-dialog-avatar').first().evaluate(element => getComputedStyle(element).borderRadius), '8px')
    await page.waitForFunction(() => document.querySelector('.chat-dialog-image img')?.naturalWidth === 1024)
    assert.equal(await page.evaluate(() => window.__chatImageCalls[0].resolution), '1k')
    await page.locator('.chat-dialog-image-open').first().click()
    await page.getByRole('dialog', { name: '图片预览', exact: true }).waitFor()
    await page.screenshot({ path: path.join(out, 'preview.png') })
    await page.keyboard.press('Escape')
    assert.equal(await page.getByRole('dialog', { name: '图片预览', exact: true }).count(), 0)
    assert.equal(await page.locator('.chat-dialog').count(), 1)
    await page.locator('.chat-dialog-image figcaption').getByRole('button', { name: /^下载图片/ }).first().click()
    assert.equal(await page.evaluate(() => window.__chatDownloadCalls.length), 1)
    await page.getByRole('combobox', { name: '生图分辨率', exact: true }).click()
    await page.getByRole('option', { name: '2K', exact: true }).click()
    await page.getByRole('textbox', { name: '输入消息' }).fill('再画一张')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await page.waitForFunction(() => document.querySelectorAll('.chat-dialog-image').length === 2)
    await page.getByRole('textbox', { name: '输入消息' }).fill('下一轮可继续发送')
    await page.waitForFunction(() => !document.querySelector('.chat-dialog-send')?.disabled)
    const geometry = await page.locator('.chat-dialog-composer textarea').boundingBox()
    assert.ok(geometry.width > 300, `Composer input too narrow: ${geometry.width}`)
    assert.equal(await page.locator('.chat-dialog-message-meta > span').count(), 0)
    const toolbar = await page.locator('.chat-dialog-composer').evaluate((composer) =>
      ['[aria-label="添加附件"]', '.chat-dialog-skill-controls', '.chat-dialog-send'].map((selector) => {
        const { top, height } = composer.querySelector(selector).getBoundingClientRect()
        return top + height / 2
      })
    )
    assert.ok(Math.max(...toolbar) - Math.min(...toolbar) < 1, '输入框下方工具在同一中线')
    assert.equal(await page.evaluate(() => window.__chatImageCalls[1].resolution), '2k')
    assert.match(await page.evaluate(() => window.__chatImageCalls[1].prompt), /画一张蓝色背景/)
    await page.screenshot({ path: path.join(out, 'conversation.png') })
    const snapshot = await page.evaluate(async () => (await import('/src/stores/editor.ts')).useEditorStore.getState().editor.store.getStoreSnapshot('document'))
    await page.getByRole('button', { name: '关闭对话', exact: true }).click()
    await page.evaluate(async snapshot => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.store.loadStoreSnapshot(snapshot)
    }, snapshot)
    await page.getByRole('button', { name: '打开对话', exact: true }).click()
    assert.equal(await page.locator('.chat-dialog-image').count(), 2)
    await page.getByRole('button', { name: '对话设置', exact: true }).click()
    await page.getByRole('heading', { name: '对话设置', exact: true }).waitFor()
    await page.screenshot({ path: path.join(out, 'dialog-settings.png') })
    await page.getByLabel('允许对话生成图片').click()
    await page.waitForFunction(() => !document.querySelector('.chat-dialog-image-settings input[type="checkbox"]')?.checked)
    await page.getByRole('button', { name: '对话设置', exact: true }).click()
    assert.equal(await page.getByRole('combobox', { name: '生图分辨率' }).count(), 0)
    await page.evaluate(() => {
      let listener
      window.__chatVisionCalls = []
      window.api.gateway.onEvent = next => { listener = next; return () => { listener = undefined } }
      window.api.gateway.chatStart = async input => {
        window.__chatVisionCalls.push(input)
        setTimeout(() => {
          if (window.__chatVisionCalls.length > 1) {
            listener?.({ kind: 'chat-error', taskId: 'vision-test', error: '模型没有返回可显示的内容，请检查图片输入能力和供应商响应' })
            return
          }
          listener?.({ kind: 'chat-delta', taskId: 'vision-test', text: '这是图片。' })
          listener?.({ kind: 'chat-done', taskId: 'vision-test' })
        }, 100)
        return { ok: true, data: { taskId: 'vision-test' } }
      }
    })
    await page.getByRole('combobox', { name: '发送方式', exact: true }).click()
    await page.getByRole('option', { name: '对话', exact: true }).click()
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')
    await page.locator('input[type=file]').setInputFiles({ name: '图片附件.png', mimeType: 'image/png', buffer: png })
    const draftThumbnail = dialog.getByRole('button', { name: '预览附件 图片附件.png' })
    await draftThumbnail.locator('img').waitFor()
    assert.equal(Math.round((await draftThumbnail.boundingBox()).width), 48)
    await draftThumbnail.hover()
    await dialog.locator('.chat-file-preview img').waitFor()
    await page.getByRole('textbox', { name: '输入消息' }).fill('这是什么？')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await dialog.getByText('这是图片。').waitFor()
    const visionCall = await page.evaluate(() => window.__chatVisionCalls[0])
    assert.equal(visionCall.messages.at(-1).images[0].name, '图片附件.png')
    assert.ok(visionCall.projectId)
    const savedText = await page.evaluate(async () => (await import('/src/stores/editor.ts')).useEditorStore.getState().editor.getShape('shape:chat-images').props.text)
    assert.equal(JSON.parse(savedText).messages.at(-2).images[0].name, '图片附件.png')
    const visionSnapshot = await page.evaluate(async () => (await import('/src/stores/editor.ts')).useEditorStore.getState().editor.store.getStoreSnapshot('document'))
    await page.getByRole('button', { name: '关闭对话', exact: true }).click()
    await page.evaluate(async saved => (await import('/src/stores/editor.ts')).useEditorStore.getState().editor.store.loadStoreSnapshot(saved), visionSnapshot)
    await page.getByRole('button', { name: '打开对话', exact: true }).click()
    await dialog.getByRole('button', { name: '预览附件 图片附件.png' }).waitFor()
    const messageThumbnail = dialog.locator('.chat-sent-files').getByRole('button', { name: '预览附件 图片附件.png' })
    await messageThumbnail.locator('img').waitFor()
    assert.ok((await messageThumbnail.boundingBox()).width >= 72)
    assert.equal(await dialog.getByRole('button', { name: '固定为下游输出' }).count(), 0)
    await page.getByRole('button', { name: '转为悬浮对话窗', exact: true }).click()
    const floating = page.getByRole('dialog', { name: '悬浮对话', exact: true })
    const assertCenteredGrip = async window => {
      await window.locator('.chat-float-grip').waitFor()
      const offset = await window.evaluate(el => {
        const bounds = el.getBoundingClientRect()
        const grip = el.querySelector('.chat-float-grip').getBoundingClientRect()
        return Math.abs(bounds.left + bounds.width / 2 - grip.left - grip.width / 2)
      })
      assert.ok(offset < 1, '拖动手柄必须与悬浮窗水平居中')
    }
    await assertCenteredGrip(floating)
    await floating.locator('.chat-sent-files .chat-file-open').hover()
    await floating.locator('.chat-file-preview img').waitFor()
    const rect = await floating.boundingBox()
    assert.ok(Math.abs(rect.height - (900 - 44 - 8) * 5 / 7) < 1)
    assert.ok(Math.abs(rect.y + rect.height - 892) < 1)
    const actions = floating.locator('.chat-float-actions button')
    assert.deepEqual((await actions.evaluateAll(bs => bs.map(b => b.getAttribute('aria-label')))).slice(0,3), ['新建对话','最大化并打开完整对话工作台','固定在画布右侧'])
    await actions.nth(2).click()
    const docked = await floating.boundingBox()
    assert.ok(Math.abs(docked.x + docked.width - 1440) < 1)
    assert.equal(docked.height, 900 - 44)
    await actions.nth(2).click()
    // Short work areas leave too little room above a chip. A top-layer hover
    // preview must never intercept the floating window's own toolbar.
    await page.setViewportSize({ width: 1440, height: 650 })
    const openImage = floating.locator('.chat-sent-files .chat-file-open').first()
    await openImage.hover()
    await floating.locator('.chat-file-preview img').waitFor()
    const hit = await actions.nth(2).evaluate(button => {
      const { x, y, width, height } = button.getBoundingClientRect()
      const target = document.elementFromPoint(x + width / 2, y + height / 2)
      return button.contains(target)
    })
    assert.equal(hit, true, '预览附件时，短窗口的固定按钮不能被预览层拦截')
    await actions.nth(2).click()
    assert.ok(await floating.evaluate(el => el.classList.contains('is-docked')))
    await actions.nth(2).click()
    await page.setViewportSize({ width: 1440, height: 900 })
    const floatingPreview = floating.getByRole('dialog', { name: '图片预览', exact: true })
    const closePreview = floatingPreview.getByRole('button', { name: '关闭图片预览', exact: true })
    await openImage.click()
    await closePreview.waitFor()
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '关闭图片预览')
    await page.keyboard.press('Tab')
    assert.equal(await floatingPreview.evaluate(el => el.contains(document.activeElement)), true)
    await page.keyboard.press('Shift+Tab')
    assert.equal(await closePreview.evaluate(el => document.activeElement === el), true)
    await page.keyboard.press('Escape')
    await floatingPreview.waitFor({ state: 'hidden' })
    assert.equal(await openImage.evaluate(el => document.activeElement === el), true)
    await openImage.click()
    await closePreview.click()
    await floatingPreview.waitFor({ state: 'hidden' })
    assert.equal(await openImage.evaluate(el => document.activeElement === el), true)
    const west = await floating.locator('.chat-float-resize-w').boundingBox()
    await page.mouse.move(west.x + west.width / 2, west.y + west.height / 2)
    await page.mouse.down()
    await page.mouse.move(west.x + 180, west.y + west.height / 2, { steps: 8 })
    await page.mouse.up()
    assert.ok((await floating.boundingBox()).width <= 322, '验证浮窗最小宽度')
    const reachable = await floating.locator('.chat-float-actions button').evaluateAll(buttons =>
      buttons.every(button => {
        const r = button.getBoundingClientRect(), parent = button.closest('.chat-float').getBoundingClientRect()
        return r.right <= parent.right && r.left >= parent.left &&
          button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
      })
    )
    assert.equal(reachable, true, '缩放至最小宽度后标题栏所有操作必须在窗口内可点')
    await assertCenteredGrip(floating)
    const documents = Array.from({ length: 6 }, (_, i) => ({
      name: '测试附件' + i + '.txt', mimeType: 'text/plain', buffer: Buffer.from('参考正文 ' + i)
    }))
    await floating.locator('input[type="file"]').setInputFiles(documents)
    const last = floating.getByRole('button', { name: '预览附件 测试附件5.txt' })
    await last.hover()
    await floating.getByText('参考正文 5').waitFor()
    const tip = await floating.locator('.chat-file-preview').boundingBox()
    assert.ok(tip.x >= 0 && tip.x + tip.width <= 1440)
    await floating.getByRole('button', { name: '移除 测试附件5.txt', exact: true }).click()
    await last.waitFor({ state: 'detached' })
    assert.equal(await floating.getByRole('textbox', { name: '输入消息', exact: true }).isVisible(), true)
    await actions.nth(1).click()
    await dialog.waitFor()
    await floating.waitFor({ state:'detached' })
    await dialog.getByRole('textbox', { name: '输入消息' }).fill('空回复测试')
    await dialog.getByRole('button', { name: '发送消息', exact: true }).click()
    await dialog.locator('.chat-output-bar[data-alert=true]').filter({ hasText: '模型没有返回' }).waitFor()
    await dialog.getByRole('button', { name: '关闭对话', exact: true }).click()
    await page.evaluate(async () => {
      const panel = (await import('/src/stores/nodePanel.ts')).useNodePanelStore
      panel.getState().open('contract', 'shape:chat-images', 'io')
    })
    await page.locator('#contract-tabpanel-io').getByRole('heading', { name: '技能与 MCP 工具' }).waitFor()
    await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.createShape({
        id: 'shape:second-chat', type: 'node-card', x: 720, y: 145,
        props: { nodeType: 'chat', title: '第二个对话', text: '' }
      })
    })
    const second = page.locator('[data-node-id="shape:second-chat"]')
    const nodeTitle = second.locator('[data-node-interactive="node-title"]')
    await nodeTitle.dblclick()
    await nodeTitle.locator('xpath=self::*[@contenteditable="true"]').waitFor()
    await nodeTitle.fill('已改名的对话')
    await nodeTitle.press('Enter')
    assert.equal(await nodeTitle.textContent(), '已改名的对话')
    await page.evaluate(async () => {
      const panel = (await import('/src/stores/nodePanel.ts')).useNodePanelStore
      panel.getState().close()
    })
    await page.locator('[data-node-id="shape:chat-images"]').getByRole('button', { name: '打开悬浮对话', exact: true }).click()
    await second.getByRole('button', { name: '打开悬浮对话', exact: true }).click()
    const windows = page.getByRole('dialog', {name:'悬浮对话', exact:true})
    await windows.nth(1).waitFor()
    assert.equal(await windows.count(), 2)
    assert.deepEqual(await windows.evaluateAll(items => items.map(el => getComputedStyle(el).width)), ['420px', '420px'])
    const firstTitle = await windows.nth(0).locator('.chat-float-title-text').textContent()
    const secondWindow = windows.nth(1)
    assert.equal(await secondWindow.getByRole('button', {name:'修改对话名称'}).count(), 0)
    await secondWindow.getByRole('button', {name:'切换历史对话'}).click()
    const history = secondWindow.getByRole('dialog', {name:'历史对话'})
    await assertCenteredGrip(secondWindow)
    assert.equal(await history.getByRole('button', {name:'修改对话名称'}).count(), 0)
    await secondWindow.locator('.chat-float-title-text').dblclick()
    await history.waitFor({state:'hidden'})
    await secondWindow.getByRole('textbox', {name:'对话名称'}).fill('分镜讨论')
    await assertCenteredGrip(secondWindow)
    await secondWindow.getByRole('button', {name:'保存对话名称'}).click()
    await secondWindow.locator('.chat-float-title-text').filter({hasText:'分镜讨论'}).waitFor()
    await assertCenteredGrip(secondWindow)
    assert.equal(await windows.nth(0).locator('.chat-float-title-text').textContent(), firstTitle)
    await secondWindow.getByRole('button', {name:'收起对话窗'}).click()
    assert.equal(await windows.count(), 1)
    await second.getByRole('button', { name: '打开悬浮对话', exact: true }).click()
    await windows.nth(1).locator('.chat-float-title-text').filter({hasText:'分镜讨论'}).waitFor()
    const result = { floatingPreviewKeyboard: true, floatingNarrowToolbar: true, bulkAttachmentsReachable: true, passed: true, fixture: true, imageCount: 2, previewEscape: true, downloadDispatch: true, snapshotRestore: true }
    fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(result, null, 2))
    console.log('对话生图1K/2K、上下文、真实PNG展示、预览/Escape、下载参数、附件快照与技能开关通过（本地夹具）')
  } finally { await browser.close() }
})().catch(error => { console.error(error); process.exitCode = 1 })
