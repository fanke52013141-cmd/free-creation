/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { launchQaBrowser } = require('./qa-browser.cjs')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')

async function main() {
  const browser = await launchQaBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } })
    await page.goto(process.env.BROWSER_ORIGIN || 'http://127.0.0.1:5202')
    const video = 'data:video/mp4;base64,' + readFileSync(path.join(__dirname, '../test/fixtures/agent-video.mp4')).toString('base64')
    await page.evaluate(async (videoPreviewPath) => {
      const kinds = ['video', 'image', 'audio', 'text']
      const resources = kinds.map((kind, index) => ({
        id: `resource-${index}`, title: `资源 ${kind}`, iconKind: kind, description: index === 0 ? '测试说明' : '',
        formPreset: 'custom', latestRevisionId: 'v1', revisionNumber: 1, componentCount: 1,
        tags: [], collectionIds: [], folderIds: [], updatedAt: 100 - index,
        ...(kind === 'video' ? { videoPreviewPath } : {}),
        ...(kind === 'image' ? { coverPath: 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="orange"/></svg>') } : {})
      }))
      window.api.getLibraryResource = async () => ({ ok: true, data: {
        ...resources[0], selectedTitle: resources[0].title, selectedDescription: resources[0].description, selectedRevisionId: 'v1',
        selectedRevisionNumber: 1, components: [],
        revisions: [{ id: 'v1', revisionNumber: 1, createdAt: 100 }]
      } })
      const categories = [{ id: 'test-category', version: 1, name: '测试分类', description: '', presentation: 'gallery', blueprint: {
        protocolVersion: 1, layout: 'grid', slots: [{ id: 'slot', label: '图片', nodeType: 'image', contractVersion: 3,
          required: false, multiple: false, titleTemplate: '{resource} · {slot}' }]
      } }]
      window.api.listLibraryCategories = async () => ({ ok: true, data: categories })
      window.api.deleteLibraryCategory = async () => {
        categories.pop()
        resources.splice(resources.findIndex((item) => item.id === 'resource-1'), 1)
        return { ok: true, data: { deletedCount: 1, cleanupFailed: 0 } }
      }
      window.api.searchLibrary = async ({ categoryId }) => {
        if (categoryId === 'test-category') {
          await new Promise((resolve) => { window.releaseCategorySearch = resolve })
          return { ok: true, data: { items: resources.filter((item) => item.iconKind === 'image'), nextCursor: null } }
        }
        return { ok: true, data: { items: resources, nextCursor: null } }
      }
      window.api.importLibrary = async () => ({ ok: true, data: { imported: 1 } })
      window.api.deleteLibraryResource = async ({ resourceId }) => {
        const index = resources.findIndex((item) => item.id === resourceId)
        if (index === -1) return { ok: false, error: { code: 'NOT_FOUND', message: '资源不存在' } }
        resources.splice(index, 1)
        return { ok: true, data: true }
      }
      const { useAppStore } = await import('/src/stores/app.ts')
      useAppStore.getState().setHome()
    }, video)
    await page.getByRole('button', { name: '资源库', exact: true }).click()
    await page.getByRole('button', { name: '资源 video', exact: true }).waitFor()
    await page.getByRole('button', { name: '测试分类', exact: true }).click()
    await page.waitForFunction(() => typeof window.releaseCategorySearch === 'function')
    assert.equal(await page.locator('.library-resource-card').count(), 0, '等待新分类查询时隐藏旧分类卡片')
    await page.evaluate(() => window.releaseCategorySearch())
    await page.getByRole('button', { name: '资源 image', exact: true }).waitFor()
    assert.equal(await page.locator('.library-resource-card').count(), 1)
    await page.evaluate(() => { window.releaseCategorySearch = undefined })
    await page.getByRole('button', { name: '导入资产包', exact: true }).click()
    await page.waitForFunction(() => typeof window.releaseCategorySearch === 'function')
    assert.equal(await page.locator('.library-resource-card').count(), 0, '导入后使用当前分类重新查询')
    await page.evaluate(() => window.releaseCategorySearch())
    await page.getByRole('button', { name: '资源 image', exact: true }).waitFor()
    assert.equal(await page.locator('.library-resource-card').count(), 1)
    await page.getByRole('button', { name: '未分类', exact: true }).click()
    await page.getByRole('button', { name: '资源 video', exact: true }).waitFor()
    const search = page.getByRole('textbox', { name: '搜索资源' })
    assert.equal(await search.getAttribute('placeholder'), '搜索当前分类')
    assert.equal(await page.locator('.library-resource-card-title span').count(), 0)
    assert.equal(await page.locator('.library-resource-card-body p').count(), 0)
    for (const kind of ['video', 'image', 'audio', 'text']) {
      const card = page.locator('.library-resource-card').filter({ hasText: `资源 ${kind}` })
      if (kind === 'video') {
        assert.equal(await card.locator('video').count(), 1)
        assert.equal(await card.locator('.asset-play-badge').count(), 1)
      } else if (kind === 'image') {
        assert.equal(await card.locator('.library-resource-cover img').count(), 1)
      } else {
        assert.equal(await card.locator('.library-default-cover').getAttribute('data-icon-kind'), kind)
        assert.equal(await card.locator('.library-default-cover svg').getAttribute('width'), '64')
      }
    }
    assert.equal(await page.getByRole('button', { name: '导入资产包' }).count(), 1)
    assert.equal(await page.locator('.library-default-cover').first().evaluate((icon) =>
      getComputedStyle(icon).backgroundColor), 'rgba(0, 0, 0, 0)')
    await page.getByRole('button', { name: '资源 video', exact: true }).click()
    const detail = page.getByRole('dialog', { name: '资源详情' })
    await detail.getByRole('heading', { name: '资源 video', exact: true }).waitFor()
    await detail.getByText('测试说明', { exact: true }).waitFor()
    assert.equal(await detail.locator('header').getByText('1.0', { exact: true }).count(), 0)
    const revision = detail.getByRole('group', { name: '资源版本历史' })
    assert.equal(await revision.locator('strong').innerText(), '1.0')
    assert.match(await revision.locator('time').innerText(), /^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$/)

    if (process.env.LIBRARY_CARDS_SCREENSHOT) await page.screenshot({ path: process.env.LIBRARY_CARDS_SCREENSHOT })
    const remove = detail.getByRole('button', { name: '删除资源', exact: true })
    const confirmation = page.getByRole('dialog', { name: '删除资源「资源 video」？' })
    await remove.click()
    await confirmation.waitFor()
    await page.keyboard.press('Escape')
    await confirmation.waitFor({ state: 'hidden' })
    assert.equal(await detail.isVisible(), true, 'Escape closes only the confirmation')
    await remove.click()
    const cancel = confirmation.getByRole('button', { name: '取消', exact: true })
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '取消')
    if (process.env.LIBRARY_DELETE_SCREENSHOT)
      await page.screenshot({ path: process.env.LIBRARY_DELETE_SCREENSHOT, animations: 'disabled' })
    await cancel.click()
    await confirmation.waitFor({ state: 'hidden' })
    assert.equal(await detail.isVisible(), true)
    await remove.click()
    await confirmation.getByRole('button', { name: '删除', exact: true }).click()
    await detail.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: '资源 video', exact: true }).waitFor({ state: 'hidden' })
    await page.getByRole('combobox', { name: '编辑分类' }).click()
    await page.getByRole('option', { name: '测试分类' }).click()
    const editor = page.getByRole('dialog', { name: '资源分类编辑器' })
    await editor.waitFor()
    // Radix may restore focus to its trigger asynchronously after the dialog has opened.
    await page.waitForTimeout(180)
    assert.equal(await editor.evaluate((el) => el.contains(document.activeElement)), true)
    const deleteCategory = editor.getByRole('button', { name: '删除分类', exact: true })
    const categoryConfirmation = page.getByRole('dialog', { name: '删除分类「测试分类」？' })
    await deleteCategory.click()
    await categoryConfirmation.getByRole('button', { name: '取消', exact: true }).click()
    await categoryConfirmation.waitFor({ state: 'hidden' })
    assert.equal(await editor.isVisible(), true)
    await deleteCategory.click()
    await categoryConfirmation.getByRole('button', { name: '删除分类', exact: true }).click()
    await editor.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '编辑分类')
    await page.getByRole('button', { name: '测试分类', exact: true }).waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: '资源 image', exact: true }).waitFor({ state: 'hidden' })
    console.log('PASS: resource cards, delete confirmation foreground, Escape/cancel and confirmed deletion')
  } finally {
    await browser.close()
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
