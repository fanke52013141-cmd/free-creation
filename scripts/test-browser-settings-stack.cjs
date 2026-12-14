/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const assert = require('node:assert/strict')
const { launchQaBrowser } = require('./qa-browser.cjs')

// Run against dev:browser only. Never open a file or touch real credentials.
async function main() {
  const url = process.env.CANVAS_QA_URL || 'http://127.0.0.1:5174'
  const browser = await launchQaBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 650 } })
    await page.route('**/*', (route) => route.request().url().startsWith(url + '/') ? route.continue() : route.abort())
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 120000 })
    await page.locator('.node-palette').waitFor({ timeout: 90000 })
    const button = (name) => page.getByRole('button', { name, exact: true })
    await button('回到主页').click()
    await button('模型设置').click()
    const form = page.locator('#provider-transfer-form')
    for (const trigger of ['导出配置', '导入配置', '导出配置']) {
      await button(trigger).click()
      await form.waitFor()
      await page.waitForFunction(() => document.activeElement?.matches('#provider-transfer-form input[type=password]'))
      const dialog = page.getByRole('dialog').filter({ has: form })
      assert.equal(await dialog.count(), 1)
      const submit = dialog.locator('button[type=submit]')
      await submit.click({ trial: true })
      const close = dialog.getByRole('button', { name: '关闭', exact: true })
      await close.focus()
      await page.keyboard.press('Shift+Tab')
      assert.ok(await submit.evaluate((node) => document.activeElement === node))
      await page.keyboard.press('Tab')
      assert.ok(await close.evaluate((node) => document.activeElement === node))
      await page.keyboard.press('Escape')
      await form.waitFor({ state: 'detached' })
      await button(trigger).waitFor()
      assert.equal(await page.getByRole('dialog').count(), 1)
      assert.ok(await button(trigger).evaluate((node) => document.activeElement === node))
    }
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    console.log('PASS: provider import/export stack, Tab, Escape, and parent focus restoration')
  } finally {
    await browser.close()
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
