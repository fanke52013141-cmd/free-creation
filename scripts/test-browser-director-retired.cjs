/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Verify the real user entry point after enabling the entire video category.
const assert = require('node:assert/strict')
const { launchQaBrowser } = require('./qa-browser.cjs')
const ORIGIN = process.env.CANVAS_QA_URL || 'http://127.0.0.1:5194'
async function main() {
  const browser = await launchQaBrowser()
  const page = await browser.newPage({ viewport: { width: 1707, height: 900 } })
  page.setDefaultTimeout(15_000)
  try {
    await page.goto(ORIGIN)

    const openDemo = page.getByRole('button', { name: '打开项目 浏览器演示项目', exact: true })
    if (await openDemo.count()) await openDemo.click()
    await page.waitForSelector('.tl-canvas')

    // 每个工作台直接提供完整节点集，视频节点无需通过项目菜单启用。
    await page.getByRole('button', { name: '展开视频创作节点', exact: true }).click()
    await page.getByRole('button', {name: /添加.*视频截取.*节点/}).first().waitFor()
    assert.equal(await page.getByRole('button', {name: /添加.*(?:3D 预演台|导演台).*节点/}).count(), 0)
    assert.equal(await page.locator('.director-studio').count(), 0)
    console.log('PASS: director cannot be created from the enabled video palette.')
  } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
