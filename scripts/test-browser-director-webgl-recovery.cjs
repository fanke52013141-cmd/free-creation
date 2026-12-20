const assert = require('node:assert/strict')
const { launchQaBrowser } = require('./qa-browser.cjs')

// Requires working WebGL2, optionally the matching Chromium SwiftShader distribution.
async function main() {
  const browser = await launchQaBrowser({
    ...(process.env.CANVAS_QA_CHROMIUM ? { executablePath: process.env.CANVAS_QA_CHROMIUM } : {}),
    ...(process.env.CANVAS_QA_SWIFTSHADER === '1'
      ? { args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] }
      : {})
  })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:4195')
    await page.locator('.tl-canvas').waitFor()
    await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      editor.createShape({id:'shape:qa-director',type:'node-card',x:230,y:105,props:{nodeType:'director'}})
      editor.setCamera({x:0,y:0,z:1},{immediate:true})
    })
    await page.getByRole('button',{name:'打开 3D 预演台',exact:true}).click()
    const badge = page.locator('.director-3d-badge')
    const canvas = page.locator('.director-3d-viewport canvas')
    const status = page.locator('.director-space-status')
    const lost = page.getByText('3D 视口连接中断',{exact:true})
    await badge.waitFor()
    assert.equal(await status.isVisible(), true)
    const attributes = await canvas.evaluate(el => {
      const gl = el.getContext('webgl2')
      if (!gl || !gl.drawingBufferWidth || !gl.drawingBufferHeight) throw Error('3D renderer not ready')
      const extension = gl.getExtension('WEBGL_lose_context')
      if (!extension) throw Error('WEBGL_lose_context not supported')
      window.qaLose = extension
      return gl.getContextAttributes()
    })
    assert.equal(attributes.alpha, true)
    assert.equal(attributes.powerPreference, 'high-performance')
    await page.evaluate(() => window.qaLose.loseContext())
    await lost.waitFor()
    assert.equal(await badge.count(),0)
    assert.equal(await status.isVisible(),false)
    await page.evaluate(() => window.qaLose.restoreContext())
    await badge.waitFor()
    await lost.waitFor({state:'detached'})
    assert.equal(await canvas.evaluate(el => el.getContext('webgl2').isContextLost()),false)
    assert.equal(await status.isVisible(),true)
    assert.deepEqual(errors,[])
    console.log('PASS: WebGL2 normal rendering, context loss and restoration', attributes)
  } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
