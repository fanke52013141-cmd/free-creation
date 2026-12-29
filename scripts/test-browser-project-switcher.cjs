/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Standalone UI regression. Browser demo only: synthetic projects, fresh browser, loopback network.
const assert = require('node:assert/strict')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { launchQaBrowser } = require('./qa-browser.cjs')

async function main() {
  const { createServer } = await import(pathToFileURL(require.resolve('vite')).href)
  const server = await createServer({
    configFile: path.resolve(__dirname, '../vite.browser.config.ts'),
    server: { host: '127.0.0.1', port: 0, strictPort: true },
    logLevel: 'error'
  })
  let browser
  try {
    await server.listen()
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`
    browser = await launchQaBrowser(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {})
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url())
      return url.origin === origin || ['data:', 'blob:'].includes(url.protocol)
        ? route.continue() : route.abort()
    })
    await page.goto(origin)
    await page.waitForFunction(() => Boolean(window.__canvasEditor))
    const projectId = await page.evaluate(async () =>
      (await window.api.createProject({ name: 'QA switch target' })).data.id
    )

    const trigger = page.locator('button.palette-item').filter({ hasText: '项目' }).first()
    const current = page.locator('.project-switcher-list [aria-current="page"]')
    const target = page.getByRole('button', { name: 'QA switch target', exact: true })
    await trigger.hover()
    await current.waitFor()
    assert.equal(await current.count(), 1)
    assert.notEqual(await current.textContent(), 'QA switch target')
    assert.equal(await target.getAttribute('aria-current'), null)
    const geometry = await current.evaluate((element) => ({
      markerWidth: getComputedStyle(element, '::before').width,
      contentPadding: getComputedStyle(element).paddingInlineStart
    }))
    assert.deepEqual(geometry, { markerWidth: '6px', contentPadding: '24px' })

    const resting = await target.evaluate((row) => getComputedStyle(row).backgroundColor)
    await target.hover()
    assert.notEqual(await target.evaluate((row) => getComputedStyle(row).backgroundColor), resting)
    await page.keyboard.press('Tab')
    await target.focus()
    assert.equal(await target.evaluate((row) =>
      row.matches(':focus-visible') && getComputedStyle(row).outlineStyle === 'solid'), true)

    await target.click()
    await page.waitForFunction(async (id) =>
      (await import('/src/stores/app.ts')).useAppStore.getState().currentProject?.id === id, projectId)
    await trigger.hover()
    await page.waitForFunction(() =>
      document.querySelector('.project-switcher-list [aria-current="page"]')?.textContent === 'QA switch target')
    assert.equal(await current.count(), 1)
    console.log('PASS: current marker, hover, keyboard focus, actual switch and new current project')
  } finally {
    try { await browser?.close() } finally { await server.close() }
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
