const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { launchQaBrowser } = require('./qa-browser.cjs')
const origin = process.env.CANVAS_QA_URL || 'http://127.0.0.1:4195'

async function main() {
  const browser = await launchQaBrowser()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const output = process.env.PERIPHERAL_EVIDENCE
  const shot = async (name) => {
    if (output) {
      fs.mkdirSync(output, { recursive: true })
      await page.screenshot({ path: path.join(output, name + '.png') })
    }
  }
  // Seed documents, not UI: user actions below still traverse actual React/tldraw controls.
  async function node(type, props = {}) {
    await page.evaluate(async ({type, props}) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      editor.createShape({ id: 'shape:qa-' + type, type: 'node-card', x: 230, y: 105, props: { nodeType: type, ...props } })
      editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
    }, { type, props })
  }
  try {
    await page.goto(origin)
    await page.locator('.tl-canvas').waitFor()
    await page.evaluate(async () => {
      const labels = [
        '一段穿越古今的秋风｜制作与分镜归档（第 12 稿，导演确认）','桂花气泡水上新｜品牌短片 2026 冬季版',
        '山间咖啡店｜人物与产品场景测试','AI 动画样片｜脚本与节奏测试',
        '圣诞直播切片｜分镜与素材核对','独立短片｜片尾字幕排版测试',
        '纪实微故事｜清晨延时终稿','运动相机广告｜对比样片与产出'
      ]
      for (const label of labels) {
        await window.api.createProject({name:label})
        // Browser fixture IDs are clock-based; each project must have a distinct ID.
        await new Promise(done => setTimeout(done, 5))
      }
    })
    await page.getByRole('button', {name:'回到主页', exact:true}).click()
    await page.locator('.project-home-card').nth(8).waitFor()
    await shot('home-populated')
    const card = page.locator('.project-home-card').first()
    const b = await card.boundingBox()
    assert.ok(b.height >= 112 && b.height <= 128)
    const name = '镜头'.repeat(42)
    await card.hover()
    await card.getByRole('button', {name:/重命名项目/}).click()
    await card.getByRole('textbox').fill(name)
    await card.getByRole('textbox').press('Enter')
    await card.getByRole('button', {name:'打开项目 ' + name, exact:true}).waitFor()
    const title = await card.locator('.project-home-name').boundingBox()
    const date = await card.locator('.project-home-time').boundingBox()
    assert.ok(title.height >= 32 && title.y + title.height <= date.y)
    await shot('home')
    await card.getByRole('button', {name:'打开项目 ' + name, exact:true}).click()
    await page.locator('.tl-canvas').waitFor()
    console.log('H01 card', b.height, 'long title', title.height)
    const payload = JSON.stringify({ shots: [1,2].map(i => ({ id: 's' + i, scene: '场景' + i, dialogue: '好', duration: '3s', camera: '中景', sound: '环境音' })) })
    for (const width of [1280,1440,1920]) {
      await page.setViewportSize({width, height:900})
      await node('storyboard')
      await page.getByRole('button', {name:'编辑 JSON', exact:true}).click()
      await page.locator('.storyboard-json-edit').fill(payload)
      await page.locator('.storyboard-json-edit').press('Control+Enter')
      const edit = page.getByRole('button', {name:'编辑 JSON', exact:true})
      const down = page.getByRole('button', {name:'下移镜头 1', exact:true})
      await down.waitFor()
      const x = await down.boundingBox()
      const y = await edit.boundingBox()
      assert.ok(x.x > 0 && x.x + x.width <= width && y.x + y.width <= width, JSON.stringify({width, down:x, edit:y}))
      await down.click()
      assert.equal(await page.locator('.storyboard-table tbody tr').first().getAttribute('data-shot-id'), 's2')
      if (width === 1440) await shot('board')
      await edit.click()
      assert.ok((await page.locator('.storyboard-json-edit').inputValue()).includes('环境音'))
      await page.locator('.storyboard-json-edit').press('Escape')
      console.log('PER-01 viewport', width, 'edit', y.x, 'row action', x.x)
    }
    await page.setViewportSize({width:1280, height:720})
    await node('timeline')
    await page.locator('[data-tl-fullscreen-toggle]').click()
    const modal = page.locator('.tl-modal')
    await modal.getByText('暂无预览内容', {exact:true}).waitFor()
    for (const [w,h] of [[1280,720],[1440,900]]) {
      await page.setViewportSize({width:w,height:h})
      const row = modal.locator('.tl-row-header').first()
      const mute = row.locator('button').first()
      const del = row.locator('button').last()
      const mb = await mute.boundingBox(), db = await del.boundingBox()
      assert.ok(mb.width >= 24 && mb.height >= 24 && db.width >= 24 && db.height >= 24 && db.x - mb.x - mb.width >= 8)
      await mute.focus()
      await page.keyboard.press('Tab')
      assert.ok(await del.evaluate(e => document.activeElement === e))
      const count = await modal.locator('.tl-row-header').count()
      await mute.click()
      assert.equal(await modal.locator('.tl-row-header').count(), count)
      console.log('PER-02',w, mb.width,db.width,'gap',db.x-mb.x-mb.width)
    }
    await modal.getByRole('tab',{name:'字幕',exact:true}).click()
    await modal.getByTitle('在当前播放头位置添加一条字幕').click()
    await page.waitForFunction(() => document.querySelector('.tl-sub-panel') && !document.querySelector('.tl-preview-empty'))
    await shot('timeline-subtitle')
    // Use genuine media bytes in a controlled project snapshot for current, mixed, and gap states.
    const populate = async (kind) => page.evaluate(async (mode) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const id = 'shape:qa-timeline'
      const data = JSON.parse(editor.getShape(id).props.text)
      const subtitle = data.clips.find(item => item.kind === 'subtitle') || window.qaSubtitle
      window.qaSubtitle = subtitle
      const imageCanvas = document.createElement('canvas')
      imageCanvas.width = imageCanvas.height = 16
      imageCanvas.getContext('2d').fillRect(0, 0, 16, 16)
      const image = {id:'qa-image',trackId:data.tracks[1].id,kind:'image',mediaId:'offline',mediaPath:imageCanvas.toDataURL(),name:'样张',startMs:mode==='gap'?5000:0,durationMs:3000,inMs:0,sourceDurationMs:0,volume:1}
      data.clips = mode === 'mixed' ? [image, subtitle] : [image]
      editor.updateShape({id,type:'node-card',props:{text:JSON.stringify(data)}})
    },kind)
    for(const mode of ['image','mixed','gap']) {
      await populate(mode)
      if(mode==='gap') await modal.getByText('播放头处暂无画面',{exact:true}).waitFor()
      else {
        await page.waitForFunction(() => document.querySelector('.tl-preview-frame img')?.naturalWidth === 16)
        assert.equal(await modal.locator('.tl-preview-empty').count(),0)
      }
    }
    console.log('PER-04 empty, subtitle only, image only, mixed, playhead gap')

    await modal.getByRole('button',{name:'返回画布',exact:true}).click()
    await node('director')
    // Force the known no-WebGL condition for this entry only; 2D, input and composition are real.
    await page.evaluate(() => {
      const orig = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function(type, ...args) { return type === 'webgl2' ? null : orig.call(this, type, ...args) }
    })
    await page.getByRole('button',{name:'打开 3D 预演台',exact:true}).click()
    const studio = page.locator('.director-studio')
    await studio.getByText('3D 视口无法启动',{exact:true}).waitFor()
    assert.equal(await studio.locator('.director-3d-loading, .director-3d-badge, .director-3d-hint').count(),0)
    assert.equal(await studio.locator('.director-space-status').isVisible(), false)
    await studio.getByRole('button',{name:'重试',exact:true}).click()
    await studio.getByText('3D 视口无法启动',{exact:true}).waitFor()
    await shot('webgl')
    await studio.getByRole('button',{name:'2D',exact:true}).click()
    assert.equal(await studio.locator('.director-3d-error').count(),0)
    await page.setViewportSize({width:1280,height:720})
    for (let n=2;n<=10;n++) {
      await studio.getByRole('button',{name:'新增镜头',exact:true}).click()
      if (n!==2 && n!==10) continue
      await studio.getByLabel('镜头名称', {exact:true}).fill('摇镜长镜头名称'.repeat(10))
      const actions = studio.locator('.director-shot-actions button')
      const a = await actions.first().boundingBox()
      const z = await actions.last().boundingBox()
      assert.ok(a.height >= 24 && z.height >= 24)
      assert.ok(+((await actions.first().evaluate(e => getComputedStyle(e).fontSize)).replace('px','')) >= 11)
      await actions.first().click()
      assert.equal(await studio.locator('.director-shot-row').count(),n)
      if(n===10) {
        const panel = studio.locator('.director-left-panel')
        assert.ok(await panel.evaluate(e => e.scrollHeight > e.clientHeight))
        await shot('director')
      }
    }
    assert.deepEqual(errors,[])
    console.log('PER-03 two and ten shots; PER-05 fallback + retry + 2D; no page errors.')
  } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
