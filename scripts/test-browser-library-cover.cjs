/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { launchQaBrowser } = require('./qa-browser.cjs')
const assert = require('node:assert/strict')

;(async () => {
  const browser = await launchQaBrowser({ ignoreDefaultArgs: ['--hide-scrollbars'] })
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 })
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5196')
    await page.waitForFunction(() => Boolean(window.api))
    await page.evaluate(async () => {
      const svgs = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="160"><rect width="90" height="160" fill="white"/><rect x="20" y="25" width="50" height="110" fill="red"/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="160"><rect x="20" y="25" width="50" height="110" fill="red"/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="90"><rect width="300" height="90" fill="blue"/></svg>'
      ]
      const resources = svgs.map((svg, index) => ({
        id: `r${index}`, title: ['白底竖图', '透明竖图', '宽图'][index], iconKind: 'image',
        coverPath: 'data:image/svg+xml,' + encodeURIComponent(svg), formPreset: 'custom',
        latestRevisionId: 'v2', revisionNumber: 2, componentCount: 1,
        tags: [], collectionIds: [], folderIds: [], updatedAt: 100
      }))
      window.__coverRequests = []
      window.api.listLibraryCategories = async () => ({ ok: true, data:
        ['电影参考', '平面海报', '手绘风格库'].map((name, i) => ({ id: 'cat' + i, name })) })
      window.api.searchLibrary = async () => ({ ok: true, data: { items: resources, nextCursor: null } })
      window.api.getLibraryResource = async ({ resourceId, revisionId }) => {
        window.__coverRequests.push(revisionId || 'latest')
        const resource = resources.find((item) => item.id === resourceId)
        return { ok: true, data: { ...resource, selectedTitle: resource.title,
          selectedRevisionId: revisionId || 'v2', selectedRevisionNumber: revisionId === 'v1' ? 1 : 2,
          components: [], revisions: [{ id: 'v2', revisionNumber: 2, createdAt: 100 }, { id: 'v1', revisionNumber: 1, createdAt: 90 }] } }
      }
    })
    await page.getByRole('button', { name: '打开资产管理', exact: true }).click()
    await page.locator('.assets-panel').getByRole('button', { name: '资源库', exact: true }).click()
    const pixels = async (element, points) => {
      const shot = (await element.screenshot()).toString('base64')
      return page.evaluate(async ({ shot, points }) => {
        const image = new Image()
        image.src = 'data:image/png;base64,' + shot
        await image.decode()
        const canvas = document.createElement('canvas')
        canvas.width = image.width; canvas.height = image.height
        const ctx = canvas.getContext('2d')
        ctx.drawImage(image, 0, 0)
        return points.map(([x, y]) => Array.from(ctx.getImageData(Math.floor(x * image.width), Math.floor(y * image.height), 1, 1).data).slice(0, 3))
      }, { shot, points })
    }
    const compact = page.locator('.library-card-cover-compact').first()
    await compact.locator('img').waitFor()
    await compact.locator('img').evaluate((img) => img.decode())
    const compactGeometry = await compact.evaluate((el) => {
      const box = el.getBoundingClientRect()
      const img = el.querySelector('img').getBoundingClientRect()
      return { boxWidth: box.width, boxHeight: box.height, imgWidth: img.width, imgHeight: img.height }
    })
    assert.ok(Math.abs(compactGeometry.boxWidth / compactGeometry.boxHeight - 16 / 9) < 0.02, `侧栏封面保持 16:9: ${JSON.stringify(compactGeometry)}`)
    assert.ok(Math.abs(compactGeometry.imgWidth / compactGeometry.imgHeight - 9 / 16) < 0.01, '侧栏完整显示竖图')
    assert.ok(Math.abs(compactGeometry.imgHeight - compactGeometry.boxHeight) < 1, '竖图适应封面高度')
    // White margins and transparent-image checkerboard remain part of the
    // compact picker contract. Sample *inside* the rendered source separately.
    for (let i = 0; i < 2; i++) {
      const thumb = page.locator('.library-card-cover-compact').nth(i)
      await thumb.locator('img').evaluate(img => img.decode())
      const points = await thumb.evaluate(el => {
        const box = el.getBoundingClientRect(), img = el.querySelector('img').getBoundingClientRect()
        return [[3 / box.width, 0.5], [(img.left - box.left + 3) / box.width, (img.top - box.top + 3) / box.height],
          [(img.left - box.left + 11) / box.width, (img.top - box.top + 3) / box.height]]
      })
      const [side, a, b] = await pixels(thumb, points)
      assert.deepEqual(side, [255, 255, 255], '侧栏竖图两侧留白为白色')
      if (i === 0) assert.deepEqual(a, b, '不透明白底不出现棋盘纹')
      else assert.notDeepEqual(a, b, '只有透明像素露出棋盘纹')
    }
    await page.evaluate(async () => { (await import('/src/stores/app.ts')).useAppStore.getState().setHome() })
    await page.getByRole('button', { name: '资源库', exact: true }).click()
    const covers = page.locator('.library-resource-cover')
    await covers.first().locator('img').waitFor()
    await page.locator('.library-resource-cover img').evaluateAll(async (images) => Promise.all(images.map((image) => image.decode())))
    // The mixed gallery is an art wall (40749597): portraits span two grid rows;
    // the sidebar stays 16:9. object-fit paints inside the <img> box, so test
    // actual pixels rather than using that box as a proxy for the painted image.
    for (let i = 0; i < 3; i++) {
      const cover = covers.nth(i)
      const layout = await cover.evaluate((el) => {
        const image = el.querySelector('img')
        const ambient = el.querySelector('.library-cover-ambient')
        const shell = el.closest('.library-resource-card-shell')
        const imgBox = image.getBoundingClientRect(), box = el.getBoundingClientRect()
        return {
          ratio: image.naturalWidth / image.naturalHeight, shape: el.dataset.mediaShape,
          fit: getComputedStyle(image).objectFit, position: getComputedStyle(image).objectPosition,
          span: getComputedStyle(shell).gridRowStart, frame: [box.width, box.height],
          bounds: [Math.abs(imgBox.width - box.width), Math.abs(imgBox.height - box.height)],
          sameSource: ambient.style.backgroundImage.includes(image.getAttribute('src')),
          blur: getComputedStyle(ambient).filter
        }
      })
      assert.equal(layout.shape, i < 2 ? 'portrait' : 'landscape')
      assert.equal(layout.span, i < 2 ? 'span 2' : 'span 1')
      assert.ok(Math.abs(layout.ratio - (i < 2 ? 9 / 16 : 300 / 90)) < 0.01)
      assert.equal(layout.fit, 'contain')
      assert.equal(layout.position, '50% 50%')
      assert.ok(layout.bounds.every(n => n < 1), JSON.stringify(layout))
      assert.equal(layout.sameSource, true, '留边必须取同一张图')
      assert.match(layout.blur, /blur\([1-9]/)
      const [center, matte] = await pixels(cover, [[0.5, 0.5], i < 2 ? [0.02, 0.5] : [0.5, 0.02]])
      assert.deepEqual(center, i < 2 ? [255, 0, 0] : [0, 0, 255], '原始封面中心像素不能被氛围滤镜染色')
      assert.ok(Math.max(...matte) < 180, '留边使用较暗氛围底，不是纯白填充：' + matte)
    }
    // Use the real category controls; a narrow original is contained in the
    // movie/poster frames, while the separate square gallery uses square tiles.
    for (const [name, mode, ratio] of [['电影参考', 'still', 16/9], ['平面海报', 'poster', 3/4], ['手绘风格库', 'swatch', 1]]) {
      await page.getByRole('button', { name, exact: true }).click()
      const cover = page.locator('.library-resource-grid.layout-' + mode + ' .library-resource-cover').first()
      await cover.locator('img').evaluate(img => img.decode())
      const box = await cover.boundingBox()
      assert.ok(Math.abs(box.width / box.height - ratio) < 0.01, name + ' 分类画框：' + JSON.stringify(box))
    }
    await page.getByRole('button', { name: '全部', exact: true }).click()
    await page.getByRole('button', { name: '白底竖图', exact: true }).click()
    const detail = page.getByRole('dialog', { name: '资源详情' })
    await detail.getByRole('group', { name: '资源版本历史' }).waitFor()
    assert.equal(await detail.getByText('比较两个版本').count(), 0)
    assert.equal(await detail.locator('.library-version-entry').count(), 2)
    assert.deepEqual(await page.evaluate(() => window.__coverRequests), ['v2'])
    await detail.locator('.library-version-entry').nth(1).click()
    await page.waitForFunction(() => document.querySelector('.library-version-entry.selected strong')?.textContent === '1.0')
    assert.deepEqual(await page.evaluate(() => window.__coverRequests), ['v2', 'v1'])
    await detail.getByRole('button', { name: '关闭详情', exact: true }).click()
    await page.evaluate(() => {
      window.__exportedIds = []
      window.__deletedIds = []
      window.api.exportLibrary = async ({ resourceIds }) => {
        window.__exportedIds = resourceIds
        return { ok: true, data: { path: 'fixture' } }
      }
      const search = window.api.searchLibrary
      window.api.searchLibrary = async (input) => {
        const result = await search(input)
        result.data.items = result.data.items.filter((item) => !window.__deletedIds.includes(item.id))
        return result
      }
      window.api.deleteLibraryResource = async ({ resourceId }) => {
        if (resourceId === 'r1') return { ok: false, error: { code: 'DELETE_FAILED', message: 'fixture' } }
        window.__deletedIds.push(resourceId)
        return { ok: true, data: true }
      }
    })
    await page.getByRole('button', { name: '批量管理', exact: true }).click()
    await page.getByRole('button', { name: '白底竖图', exact: true }).click()
    await page.getByRole('button', { name: '宽图', exact: true }).click({ modifiers: ['Shift'] })
    assert.equal(await page.locator('.library-resource-card[aria-pressed=true]').count(), 3)
    await page.getByRole('button', { name: '取消全选', exact: true }).click()
    assert.equal(await page.locator('.library-resource-card[aria-pressed=true]').count(), 0)
    await page.getByRole('button', { name: '全选', exact: true }).click()
    await page.getByRole('button', { name: '批量导出', exact: true }).click()
    assert.deepEqual(await page.evaluate(() => window.__exportedIds), ['r0', 'r1', 'r2'])
    await page.getByRole('button', { name: '批量删除', exact: true }).click()
    await page.getByRole('button', { name: '取消', exact: true }).click()
    assert.deepEqual(await page.evaluate(() => window.__deletedIds), [])
    await page.getByRole('button', { name: '批量删除', exact: true }).click()
    await page.getByRole('button', { name: '删除所选', exact: true }).click()
    await page.getByText('已删除 2 项，1 项删除失败').waitFor()
    assert.equal(await page.getByRole('button', { name: '透明竖图', exact: true }).getAttribute('aria-pressed'), 'true')
    await page.evaluate(() => {
      const search = window.api.searchLibrary
      window.api.searchLibrary = async (input) => {
        const result = await search(input)
        const fixture = result.data.items[0]
        result.data.items = Array.from({ length: 30 }, (_, i) => ({ ...fixture, id: `scroll-${i}` }))
        return result
      }
    })
    await page.getByRole('button', { name: '搜索资源', exact: true }).click()
    await page.getByRole('textbox', { name: '搜索资源', exact: true }).fill('长列表')
    await page.locator('.library-resource-card').nth(29).waitFor({ state: 'attached' })
    const grid = page.locator('.library-resource-browser')
    const scrollbar = await grid.evaluate((element) => ({
      gutter: element.offsetWidth - element.clientWidth,
      overflow: element.scrollHeight > element.clientHeight,
      hidden: getComputedStyle(element, '::-webkit-scrollbar').display === 'none'
    }))
    assert.ok(scrollbar.overflow && scrollbar.gutter === 0 && scrollbar.hidden, JSON.stringify(scrollbar))
    await grid.hover()
    await page.mouse.wheel(0, 650)
    await page.waitForFunction(() => document.querySelector('.library-resource-browser').scrollTop > 0)
    // Focus a real card, not an artificial tab stop. End/Home must navigate
    // the resource list even though the native scrollbar is not painted.
    await grid.locator('.library-resource-card').first().focus()
    await page.keyboard.press('End')
    await page.waitForFunction(() => { const el = document.querySelector('.library-resource-browser'); return el.scrollTop + el.clientHeight >= el.scrollHeight - 1 })
    await page.keyboard.press('Home')
    await page.waitForFunction(() => document.querySelector('.library-resource-browser').scrollTop <= 1)
    console.log('PASS library covers, version history, batch selection/export/delete and scrollbar')
  } finally { await browser.close() }
})().catch((error) => { console.error(error); process.exitCode = 1 })
