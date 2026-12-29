/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Real React + tldraw, deterministic in-memory library IPC. No provider calls or filesystem imports.
const assert = require('node:assert/strict')
const { mkdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { launchQaBrowser } = require('./qa-browser.cjs')
const { qaOutputPath } = require('./qa-output.cjs')

async function main() {
  const url = new URL(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5194')
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('QA_LOOPBACK_ONLY')
  const browser = await launchQaBrowser()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const output = qaOutputPath('qa/library-pagination')
  mkdirSync(output, { recursive: true })
  const errors = []
  const external = []
  page.setDefaultTimeout(18000)
  page.on('pageerror', (error) => errors.push(error.name))
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push('console') })
  await page.route('**/*', (route) => {
    const u = new URL(route.request().url())
    if (u.origin === url.origin || ['data:', 'blob:'].includes(u.protocol)) return route.continue()
    external.push(u.hostname)
    return route.abort()
  })
  const shot = (name) => page.screenshot({ path: join(output, name + '.png') })
  const button = (name) => page.getByRole('button', { name, exact: true })
  try {
    await page.goto(url.href)
    await page.locator('.tl-canvas').first().waitFor()
    await page.locator('.node-palette').waitFor()
    await page.evaluate(() => {
      const records = Array.from({ length: 63 }, (_, n) => ({
        id: 'resource-' + n, title: n ? '资源 ' + n : '配方示例', description: '', iconKind: 'text',
        formPreset: 'custom', latestRevisionId: 'v1', revisionNumber: 1, componentCount: 1,
        tags: [], collectionIds: [], folderIds: [], updatedAt: 100 - n
      }))
      const recipe = {
        ...records[0], selectedTitle: records[0].title, selectedDescription: '', selectedRevisionId: 'v1',
        selectedRevisionNumber: 1, revisions: [{ id: 'v1', revisionNumber: 1, createdAt: 100 }],
        components: [{ id: 'recipe', valueType: 'recipe', order: 0, role: '配方',
          text: '{{subject}} 在树荫下，{{mood}}。', metadata: { variables: ['subject', 'mood'] } }]
      }
      const ok = data => ({ ok: true, data })
      window.__libraryPages = { requests: {}, materializations: 0 }
      const test = window.__libraryPages
      window.api.listLibraryCategories = async () => ok([])
      window.api.searchLibrary = async ({ cursor, query = '', limit }) => {
        if (query === 'failed-picker') {
          await new Promise(resolve => { test.releasePicker = resolve })
          return { ok: false, error: { code: 'READ_FAILED', message: '模拟查询失败' } }
        }
        if (!cursor) return ok({ items: records.slice(0, limit), nextCursor: 'next' })
        const count = test.requests[query] = (test.requests[query] || 0) + 1
        // Keep a broken implementation bounded, even for an immediately resolved Promise.
        if (count > 3) return ok({ items: [], nextCursor: null })
        if (query === 'slow') {
          await new Promise(resolve => { test.release = resolve })
          return ok({ items: [{ ...records[1], id: 'stale-row', title: '过期内容' }], nextCursor: null })
        }
        if (query === 'retry' && count === 1) {
          return { ok: false, error: { code: 'READ_FAILED', message: '模拟查询失败' } }
        }
        if (!query) await new Promise(resolve => setTimeout(resolve, 100))
        const overlap = query === 'overlap'
        return ok({ items: records.slice(overlap ? limit - 1 : limit), nextCursor: overlap ? cursor : null })
      }
      window.api.getLibraryResource = async () => test.failDetail
        ? { ok: false, error: { code: 'READ_FAILED', message: '测试详情不可用' } }
        : ok(recipe)
      window.api.previewLibraryFiles = async () => ok({ missingComponentIds: [] })
      window.api.materializeLibraryResource = async () => {
        test.materializations++
        return ok({ usageId: 'usage', assets: [], componentAssets: [], textComponents: recipe.components })
      }
      window.api.discardLibraryMaterialization = async () => ok(true)
    })

    // Existing request-store callers must still work. Cancel without materializing anything.
    await page.evaluate(async () => {
      const store = (await import('/src/library/insertRequestStore.ts')).useResourceInsertRequest
      store.getState().set({ projectId: 'demo', resourceId: 'resource-0', revisionId: 'v1', componentIds: ['recipe'] })
    })
    const dialog = page.getByRole('dialog', { name: '加入资源节点' })
    await dialog.locator('input').first().fill('临时草稿')
    await dialog.getByRole('button', { name: '取消' }).click()
    await dialog.waitFor({ state: 'hidden' })

    await button('打开资产管理').click()
    await page.locator('.assets-panel').getByRole('button', { name: '资源库' }).click()
    const picker = page.locator('.library-picker')
    const card = picker.locator('.asset-card').first()
    const query = picker.getByPlaceholder('搜索资源库')
    await card.waitFor()
    await card.hover()
    await card.getByRole('button', { name: '删除资源' }).click()
    await page.getByRole('dialog', { name: /删除资源/ }).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog', { name: /删除资源/ }).waitFor({ state: 'hidden' })
    assert.equal(await card.isVisible(), true, 'Esc should preserve the picker')
    await query.fill('failed-picker')
    await page.waitForFunction(() => typeof window.__libraryPages.releasePicker === 'function')
    assert.equal(await card.count(), 0)
    await page.evaluate(() => window.__libraryPages.releasePicker())
    const failure = picker.getByRole('alert')
    await failure.waitFor()
    const inputBox = await query.boundingBox()
    const errorBox = await failure.boundingBox()
    const gap = errorBox.y - inputBox.y - inputBox.height
    assert.ok(gap >= 0 && gap < 32, 'query error should appear below the search, not at the bottom')
    assert.equal(await card.count(), 0, 'a failed query must not expose actions on stale cards')
    await query.fill('')
    await card.waitFor()
    const box = await card.boundingBox()
    await page.mouse.move(box.x + 15, box.y + 20)
    await page.mouse.down()
    await page.mouse.move(box.x + 40, box.y + 40, { steps: 5 })
    await page.mouse.up()
    assert.equal(await dialog.isVisible(), false, 'a drag inside the card must not add anything')
    await card.click()
    await dialog.locator('input').first().waitFor()
    assert.equal(await dialog.locator('input').first().inputValue(), '', 'reset cancelled recipe drafts')
    assert.equal(await page.evaluate(() => window.__libraryPages.materializations), 0)
    assert.equal(await button('加入画布').isDisabled(), true)
    await dialog.locator('input').first().fill('树蛙')
    await dialog.locator('input').last().fill('活泼')
    await shot('insert-recipe')
    await button('加入画布').click()
    await button('确认加入').click()
    await dialog.waitFor({ state: 'hidden' })
    const inserted = await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      return editor.getCurrentPageShapes().filter(s => s.meta.librarySource).map(s => s.props.text)
    })
    assert.deepEqual(inserted, ['树蛙 在树荫下，活泼。'])
    assert.equal(await page.evaluate(() => window.__libraryPages.materializations), 1)
    await button('回到主页').click()
    await button('资源库').click()
    await page.evaluate(() => { window.__libraryPages.failDetail = true })
    await button('配方示例').click()
    const drawer = page.getByRole('dialog', { name: '资源详情' })
    await drawer.getByRole('alert').waitFor()
    await page.evaluate(() => { window.__libraryPages.failDetail = false })
    await drawer.getByRole('button', { name: '重试' }).click()
    await drawer.locator('.library-detail-actions').waitFor()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Control+k')
    assert.equal(await drawer.evaluate(el => el.contains(document.activeElement)), true)
    await page.getByPlaceholder('填写 subject').fill('树蛙')
    await page.getByPlaceholder('填写 mood').fill('活泼')
    const preview = page.locator('.library-recipe-preview > pre')
    assert.equal(await preview.textContent(), inserted[0])
    await page.getByPlaceholder('填写 mood').fill('安静')
    assert.equal(await preview.textContent(), '树蛙 在树荫下，安静。')
    await shot('detail-recipe')
    await button('关闭详情').click()

    const cards = page.locator('.library-resource-card')
    const list = page.locator('.library-resource-browser')
    const requests = () => page.evaluate(() => window.__libraryPages.requests)
    const bottom = async () => {
      await list.hover()
      await page.mouse.wheel(0, 12000)
    }
    const change = async (query) => {
      const search = button('搜索资源')
      if (await search.getAttribute('aria-expanded') === 'false') await search.click()
      const input = page.getByRole('textbox', { name: '搜索资源', exact: true })
      await input.fill(query)
      assert.equal(await input.inputValue(), query)
      await cards.nth(47).waitFor({ state: 'attached' })
    }
    const verifyPage = async (query, count) => {
      await cards.nth(62).waitFor({ state: 'attached' })
      await page.waitForTimeout(300)
      const ids = await cards.evaluateAll(es => es.map(e => e.title))
      assert.equal(ids.length, 63)
      assert.equal(new Set(ids).size, 63)
      assert.equal((await requests())[query], count)
    }

    await button('批量管理').click()
    await button('全选已加载').click()
    await bottom()
    await verifyPage('', 1)
    assert.equal(await page.locator('.library-batch-status').innerText(), '已选 48 项')
    await button('全选').click()
    assert.equal(await page.locator('.library-batch-status').innerText(), '已选 63 项')
    await bottom()
    await shot('pagination-end')

    await change('overlap')
    await bottom()
    await verifyPage('overlap', 1)
    await change('retry')
    await bottom()
    await page.getByText('资源库读取失败：模拟查询失败').waitFor()
    await page.waitForTimeout(300)
    assert.equal((await requests()).retry, 1, 'failed requests must not spin')
    assert.equal(await cards.count(), 48)
    await list.hover()
    await page.mouse.wheel(0, -110)
    await verifyPage('retry', 2)
    await change('slow')
    await bottom()
    await page.waitForFunction(() => typeof window.__libraryPages.release === 'function')
    await change('fresh')
    await bottom()
    await verifyPage('fresh', 1)
    await page.evaluate(() => window.__libraryPages.release())
    await verifyPage('fresh', 1)
    assert.equal(await button('过期内容').count(), 0)
    assert.equal((await requests()).slow, 1)
    assert.deepEqual(errors, [])
    assert.deepEqual(external, [])
    writeFileSync(join(output, 'results.json'), JSON.stringify({
      state: 'passed', finalCount: 63, initialSelection: 48, requests: await requests(), errors, external,
      checks: ['discarded draft', 'picker failure isolation, Esc and drag', 'picker recipe insert and real node', 'drawer retry and keyboard ownership', 'recipe variables preview and re-edit', 'one request per page',
        'overlap and repeated cursor', 'manual retry', 'filter change while query pending', 'selection by unique ID'],
      scope: 'browser React/tldraw, local in-memory API; no desktop IPC or provider calls'
    }, null, 2))
    process.stdout.write('Library: recipe insertion, preview, unique pagination, recovery and selection passed.\n')
  } finally { await browser.close() }
}
main().catch(error => { process.stderr.write(error.stack + '\n'); process.exitCode = 1 })
