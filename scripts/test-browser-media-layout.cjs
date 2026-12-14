/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Media-node UI layout regression: real visible controls in a disposable browser project.
// Start the repository's browser QA server; never submit a paid provider request.
const assert = require('node:assert/strict')
const { launchQaBrowser } = require('./qa-browser.cjs')
const ORIGIN = process.env.CANVAS_QA_URL || 'http://127.0.0.1:5194'

async function check9(locator, context) {
  const points = await locator.evaluate((el) => {
    const r = el.getBoundingClientRect()
    return [0.2, 0.5, 0.8].flatMap((x) =>
      [0.2, 0.5, 0.8].map((y) => el.contains(document.elementFromPoint(r.x + r.width*x, r.y + r.height*y))))
  })
  assert.ok(points.every(Boolean), `${context}: ${points.filter(Boolean).length}/9 points hit`)
}
async function shape(page, type, w, h) {
  await page.evaluate(async ({type, w, h}) => {
    const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
    const spec = (await import('/src/nodes/registry.tsx')).getNodeType(type)
    editor.deleteShapes([...editor.getCurrentPageShapeIds()])
    editor.createShape({id: 'shape:media-layout', type: 'node-card', x: 320, y: 220, props: {nodeType: type, title: spec.label, config: spec.initialConfig || '', ...(w ? {w,h} : {})}})
    editor.setCamera({x:0,y:0,z:1},{immediate:true})
    editor.selectNone()
  }, {type, w, h})
  const card = page.locator(`.node-card-wrap:has(.type-${type})`)
  await card.waitFor()
  return card
}
async function settings(page, card) {
  await card.getByRole('button', {name:'打开节点说明',exact:true}).click()
  await page.getByRole('tab',{name:'设置',exact:true}).click()
}
async function main() {
  const browser = await launchQaBrowser()
  const page = await browser.newPage({viewport:{width:1600,height:900}})
  page.setDefaultTimeout(20000)
  try {
    await page.goto(ORIGIN,{waitUntil:'domcontentloaded',timeout:90000})
    const open = page.getByRole('button',{name:'打开项目 浏览器演示项目',exact:true})
    if (await open.count()) await open.click()
    await page.waitForSelector('.tl-canvas',{timeout:90000})
    await page.waitForFunction(async()=> Boolean((await import('/src/nodes/registry.tsx')).getNodeType('timeline')))
    let card = await shape(page,'timeline',560,224)
    const full = card.locator('[data-tl-fullscreen-toggle]')
    assert.equal(await full.evaluate((e)=>getComputedStyle(e).whiteSpace),'nowrap')
    await check9(full,'timeline minimum fullscreen')
    await full.click()
    await page.locator('.tl-surface.is-fullscreen').waitFor()
    await page.getByRole('button',{name:'返回画布',exact:true}).click()
    card = await shape(page,'speech')
    await settings(page,card)
    const ranges=page.locator('.speech-settings .tts-slider-row input[type=range]')
    assert.equal(await ranges.count(),3)
    for (const range of await ranges.all()) {
      await range.scrollIntoViewIfNeeded()
      const rect = await range.boundingBox()
      assert.ok(rect.x>=0 && rect.x+rect.width<=1600.5 && rect.width>=40,JSON.stringify(rect))
      const old=await range.inputValue()
      await range.focus()
      await range.press('ArrowRight')
      assert.notEqual(await range.inputValue(),old)
    }
    card=await shape(page,'voice-design')
    const voice=card.locator('.voice-design-id-input')
    await voice.scrollIntoViewIfNeeded()
    await check9(voice,'voice identifier')
    await voice.fill('test-voice-01')
    assert.equal(await voice.inputValue(),'test-voice-01')
    card=await shape(page,'storyboard')
    await card.getByRole('button',{name:'编辑 JSON',exact:true}).click()
    assert.match(await card.locator('.storyboard-json-hint').innerText(),/Enter 保存 · Esc 取消/)
    await card.locator('.storyboard-json-edit').fill('{"shots":[{"id":"test-1","scene":"测试镜头","duration":3}]}')
    await page.keyboard.press('Control+Enter')
    assert.equal(await card.locator('.storyboard-table tbody tr').count(),1)
    card=await shape(page,'video-clay')
    await settings(page,card)
    const options=page.locator('.node-contract-panel .video-clay-options')
    assert.match(await options.innerText(),/白模效果/)
    assert.match(await options.innerText(),/质量/)
    card=await shape(page,'asr-subtitle')
    await settings(page,card)
    for(const b of await page.locator('.node-contract-panel .asr-segmented button').all()) {
      const x=await b.evaluate(e=>({width:e.clientWidth,scroll:e.scrollWidth}))
      assert.ok(x.width>=x.scroll-1, JSON.stringify(x))
    }
    const chars=page.locator('.node-contract-panel input[type=number]').first()
    await chars.fill('2')
    assert.equal(Number(await chars.inputValue()),6,'ASR word count min clamp')
    await chars.fill('12')
    assert.equal(Number(await chars.inputValue()),12,'ASR accepts valid word count')
    card=await shape(page,'sound-adjust')
    await settings(page,card)
    for(const b of await page.locator('.sound-adjust-mode button').all()) {
      assert.equal(await b.evaluate(e=>getComputedStyle(e).whiteSpace),'nowrap')
    }
    await page.locator('.sound-adjust-mode button').last().click()
    card=await shape(page,'director')
    await card.getByRole('button',{name:'打开 3D 预演台',exact:true}).click()
    await page.setViewportSize({width:1024,height:650})
    const studio=page.locator('.director-studio')
    assert.ok(await studio.locator('.director-project-title').isVisible())
    const title=await studio.locator('.director-project-title').evaluate(e=>({w:e.clientWidth,sw:e.scrollWidth}))
    assert.ok(title.w>=title.sw-1,JSON.stringify(title))
    for(const b of await studio.locator('.director-top-actions button:visible').all()) {
      if(await b.isEnabled()) await check9(b,'director narrow toolbar')
    }
    await studio.locator('button').filter({hasText:/^2D$/}).click()
    console.log('Media layout regression: timeline fullscreen/slider/voice/JSON/clay/ASR/sound/director passed')
  } finally { await browser.close() }
}
main().catch(e=>{console.error(e);process.exitCode=1})
