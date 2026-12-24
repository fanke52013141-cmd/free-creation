/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// 浏览器实测：只替换本地 IPC 返回值，不写授权、项目文件或供应商数据。
const assert = require('node:assert/strict')
const { launchQaBrowser } = require('./qa-browser.cjs')

async function main() {
  const origin = new URL(process.env.CANVAS_QA_URL || process.env.BROWSER_ORIGIN || 'http://127.0.0.1:5194')
  if (!['localhost', '127.0.0.1'].includes(origin.hostname)) throw new Error('QA_LOOPBACK_ONLY')
  const browser = await launchQaBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin === origin.origin || ['data:', 'blob:'].includes(url.protocol)) return route.continue()
      return route.abort()
    })
    const button = name => page.getByRole('button', { name, exact: true })
    const combo = name => page.getByRole('combobox', { name, exact: true })
    const option = name => page.getByRole('option', { name, exact: true })
    await page.goto(origin.href)
    await page.locator('.tl-canvas').first().waitFor()
    await page.evaluate(async () => {
      const ok = data => ({ ok: true, data })
      const fail = message => ({ ok: false, error: { code: 'TEST', message } })
      const state = window.__uiLibraries = {
        more: 0, added: 0, exported: 0, imported: 0, categoryError: true, stale: false
      }
      const assets = ['image', 'file'].map((kind, i) => ({
        id: 'fixture-' + i, name: '镜头 ' + i, kind, createdAt: Date.now(), sizeBytes: 4,
        path: i ? 'data:text/plain,test' : document.createElement('canvas').toDataURL(),
        mime: i ? 'text/plain' : 'image/png'
      }))
      window.api.listMedia = async () => state.stale ? fail('读失败') : ok(assets)
      await (await import('/src/stores/media.ts')).useMediaStore.getState().load('demo')
      const items = Array.from({ length: 123 }, (_, i) => ({
        id: 'id-' + i, title: '资源 ' + i, description: '', iconKind: 'text', formPreset: 'custom',
        latestRevisionId: 'v1', revisionNumber: 1, componentCount: 1,
        tags: [], collectionIds: [], folderIds: [], updatedAt: 1000 - i
      }))
      window.api.searchLibrary = async ({ query, limit, cursor }) => {
        const matches = query ? items.filter(item => item.title.includes(query)) : items
        const start = Number(cursor || 0)
        if (start && ++state.more === 1) return fail('下一页失败')
        // 相邻页故意重复一条，检验资源 ID 去重。
        return ok({
          items: matches.slice(Math.max(start - 1, 0), start + limit),
          nextCursor: matches.length > start + limit ? String(start + limit) : null
        })
      }
      window.api.getLibraryResource = async () => {
        state.added++
        return fail('模拟读取失败')
      }
      window.api.listLibraryCategories = async () => state.categoryError ? fail('分类失败') : ok([{
        id: 'script', version: state.revised ? 2 : 1, name: state.revised ? '脚本分类 v2' : '脚本分类',
        description: '', presentation: 'list',
        blueprint: { protocolVersion: 1, layout: 'row', slots: [{
          id: 'body', label: '正文', nodeType: 'text', required: true, multiple: false,
          titleTemplate: '{slot} {index}', contractVersion: 3
        }] }
      }])
      window.api.createLibraryResource = async input => {
        state.draft = input.components.map(({ text, fileName, metadata }) => [text ?? fileName, metadata.librarySlotId ?? null])
        return fail('模拟保存冲突')
      }
      window.api.importLibrary = async () => {
        state.imported++
        await new Promise(resolve => { state.finish = resolve })
        return ok({ imported: 2 })
      }
      window.api.exportLibrary = async () => {
        state.exported++
        await new Promise(resolve => { state.finish = resolve })
        return { ok: false, error: { code: 'CANCELLED', message: '' } }
      }
      window.api.listProjects = async () => { throw new Error('断开连接') }
    })

    await button('打开资产管理').click()
    const cards = page.locator('.assets-panel .asset-card')
    await cards.first().waitFor()
    const image = cards.filter({ has: page.locator('img') })
    assert.equal(await image.locator('img').getAttribute('draggable'), 'false')
    await button('批量操作').click()
    await image.getByRole('button', { name: '选择素材' }).click()
    assert.equal(await button('导出所选').isEnabled(), true)
    await page.locator('.asset-filter-tab').filter({ hasText: '文件' }).click()
    assert.equal(await button('导出所选').isDisabled(), true)
    assert.equal(await button('删除所选').isDisabled(), true)
    await page.evaluate(async () => {
      window.__uiLibraries.stale = true
      await (await import('/src/stores/media.ts')).useMediaStore.getState().refresh('demo')
    })
    await page.locator('.assets-panel [role=alert]').waitFor()
    assert.equal(await cards.count(), 0)
    assert.equal(await button('批量导出').isDisabled(), true)
    await page.evaluate(() => { window.__uiLibraries.stale = false })
    await button('重试').click()
    await cards.first().waitFor()
    await page.locator('.assets-panel').getByRole('button', { name: '资源库' }).click()
    const picker = page.locator('.library-picker')
    const grid = picker.locator('.assets-grid')
    await picker.locator('.asset-card').first().waitFor()
    await picker.getByPlaceholder('搜索资源库').click()
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), '加入资源「资源 0」')
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), '删除资源')
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => window.__uiLibraries.added === 1)
    await grid.evaluate(element => { element.scrollTop = element.scrollHeight })
    await picker.getByRole('alert').waitFor()
    assert.equal(await cards.count(), 100)
    await button('重试').click()
    await cards.nth(122).waitFor({ state: 'attached' })
    assert.equal(await cards.count(), 123)
    assert.match(await cards.last().innerText(), /资源 122/)
    await button('关闭面板').click()
    await button('回到主页').click()
    await button('重新加载').waitFor()
    await page.evaluate(() => { window.api.listProjects = async () => ({ ok: true, data: [] }) })
    await button('重新加载').click()
    await button('重新加载').waitFor({ state: 'hidden' })
    await button('资源库').click()
    await button('重试分类').waitFor()
    await page.getByLabel('搜索资源', { exact: true }).fill('资源 12')
    await page.evaluate(() => { window.__uiLibraries.categoryError = false })
    await button('重试分类').click()
    await button('脚本分类').waitFor()
    assert.equal(await page.getByLabel('搜索资源', { exact: true }).inputValue(), '资源 12')
    for (const name of ['导入资产包', '导出资产包']) {
      await button(name).click()
      assert.equal(await button('导入资产包').isDisabled(), true)
      assert.equal(await button('导出资产包').isDisabled(), true)
      await page.evaluate(() => {
        document.querySelector('[aria-label="导入资产包"]').click()
        document.querySelector('[aria-label="导出资产包"]').click()
        window.__uiLibraries.finish()
      })
      await page.waitForFunction(() => !document.querySelector('[aria-label="导入资产包"]').disabled)
    }
    assert.deepEqual(await page.evaluate(() => [window.__uiLibraries.imported, window.__uiLibraries.exported]), [1, 1])
    await button('新建分类').click()
    await button('保存分类').click()
    await page.getByText('请填写分类名称', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), '分类名称')
    await page.getByLabel('分类名称', { exact: true }).fill('演示')
    assert.equal(await page.getByText('请填写分类名称', { exact: true }).count(), 0)
    await page.keyboard.press('Escape')
    await page.getByRole('dialog', { name: '放弃未保存的修改？' }).getByRole('button', { name: '放弃修改' }).click()
    await button('导入资产包').click()
    await button('新建资源').click()
    await page.getByLabel('资源名称', { exact: true }).fill('草稿')
    await button('添加文本').click()
    await page.locator('.library-component-text').fill('原文')
    await page.locator('.library-component-add-actions input[type=file]').setInputFiles({
      name: '镜头.txt', mimeType: 'text/plain', buffer: Buffer.from('画面')
    })
    await combo('资源分类').click()
    await option('脚本分类').click()
    assert.equal(await page.locator('.library-category-unmapped [role=combobox]').isDisabled(), true)
    await page.evaluate(() => {
      window.__uiLibraries.revised = true
      window.__uiLibraries.finish()
    })
    await page.getByText(/原分类已更新或移除/).waitFor()
    assert.equal(await button('保存资源').isDisabled(), true)
    assert.equal(await page.evaluate(() => window.__uiLibraries.draft), undefined)
    await combo('资源分类').click()
    await option('脚本分类 v2').click()
    assert.equal(await button('保存资源').isEnabled(), true)
    await combo('资源分类').click()
    await option('不选分类，保存为自由组合').click()
    assert.equal(await page.locator('.library-component-edit').count(), 2)
    await button('保存资源').click()
    const alert = page.locator('.modal-shell-footer').getByRole('alert')
    await alert.waitFor()
    assert.equal(await alert.innerText(), '模拟保存冲突')
    const bounds = await alert.boundingBox()
    assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= page.viewportSize().height)
    assert.deepEqual(await page.evaluate(() => window.__uiLibraries.draft), [['原文', null], ['镜头.txt', null]])
    assert.deepEqual(errors, [])
    console.log('PASS: project error recovery, visible-only asset actions, picker paging, draft retention and transfer locks')
  } finally {
    await browser.close()
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
