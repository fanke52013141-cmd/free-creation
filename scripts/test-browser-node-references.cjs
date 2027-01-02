/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { qaOutputPath } = require('./qa-output.cjs')
const { launchQaBrowser } = require('./qa-browser.cjs')
const { setSystemSchemeAndAssertDark } = require('./qa-dark-canvas.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
;(async () => {
  const browser = await launchQaBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5194')
    await page.evaluate(async () => {
      const { useAppStore } = await import('/src/stores/app.ts')
      if (useAppStore.getState().currentProject) return
      const projects = await window.api.listProjects()
      if (!projects.ok) throw new Error(projects.error.message)
      useAppStore.getState().openProject(projects.data.find(project => project.id === 'demo'))
    })
    await page.waitForSelector('.tl-canvas')
    await page.evaluate(async () => {
      const e = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const { createEdge } = await import('/src/canvas/graph.ts')
      e.deleteShapes([...e.getCurrentPageShapeIds()])
      e.createShape({id:'shape:references',type:'node-card',x:360,y:120,props:{nodeType:'image-gen'}})
      const image='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="800"><rect width="400" height="800" fill="#569677"/></svg>')
      for(let i=0;i<10;i++) {
        e.createShape({id:`shape:reference-${i}`,type:'node-card',x:-900,y:i*350,props:{nodeType:'image',title:`参考图片 ${i+1}`,mediaId:`image${i}`,mediaPath:image,mediaMime:'image/svg+xml'}})
        if(!createEdge(e,{shapeId:`shape:reference-${i}`,portId:'out-image'},{shapeId:'shape:references',portId:'in-images'})) throw new Error('创建真实引用失败')
      }
      e.setCamera({x:0,y:0,z:1},{immediate:true})
    })
    const card=page.locator('[data-node-type="image-gen"]')
    await page.waitForFunction(() => document.querySelector('[data-node-type="image-gen"]')?.closest('.node-card-wrap').getBoundingClientRect().height === 360, null, { timeout: 10000 })
    assert.equal(await card.locator('.reference-thumb').count(),5)
    assert.equal(await card.locator('.reference-more').textContent(),'+5')
    assert.equal(await card.evaluate(el=>el.closest('.node-card-wrap').getBoundingClientRect().height),360)
    assert.equal(await card.locator('.connected-input-list').evaluate(el=>el.offsetHeight),36)
    await card.locator('.reference-more').hover()
    await page.waitForSelector('.reference-fullview')
    assert.equal(await page.locator('.reference-overflow-item').count(),5)
    assert.equal(await page.locator('.reference-fullview').evaluate(el => {
      const { top, bottom } = el.getBoundingClientRect()
      return top >= 8 && bottom <= innerHeight - 8 && el.clientHeight >= el.scrollHeight - 1
    }), true, '上沿的 +5 列表有充足下方空间，应一次展开五项')
    await page.locator('.reference-fullview').hover()
    await page.waitForTimeout(220)
    assert.equal(await page.locator('.reference-fullview').count(),1,'可移入详情')
    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)
    assert.equal(await page.locator('.reference-fullview').count(),0,'Escape 关闭')
    const more = card.locator('.reference-more')
    await more.press('Enter')
    await page.locator('.reference-overflow-item').first().press('Enter')
    const overflowRemove = page.locator('.reference-fullview').getByRole('button', { name: '取消引用' })
    await overflowRemove.waitFor()
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '取消引用')
    await page.keyboard.press('Enter')
    await page.waitForFunction(() => document.querySelector('.reference-more')?.textContent === '+4')
    assert.ok(await page.evaluate(() => window.__canvasEditor.getShape('shape:reference-5')))
    await page.keyboard.press('Control+z')
    await page.waitForFunction(() => document.querySelector('.reference-more')?.textContent === '+5')
    await page.mouse.move(3, 3)
    await more.press('Enter')
    const first = page.locator('.reference-overflow-item').first()
    await first.waitFor({ state: 'visible' })
    // Hold only a zero-delay task scheduled by this keyboard activation. The pointer
    // crosses the old item before the task is released, as it can on a busy renderer.
    const itemBounds = await first.boundingBox()
    assert.ok(itemBounds)
    const release = await first.evaluateHandle(item => {
      const originalSet = window.setTimeout
      const originalClear = window.clearTimeout
      const held = new Map()
      let keyboardClick = false
      const enter = event => {
        if (event.detail === 0 && event.target === item) keyboardClick = true
      }
      const leave = () => { keyboardClick = false }
      item.addEventListener('click', enter, true)
      document.body.addEventListener('click', leave)
      window.setTimeout = (callback, delay, ...args) => {
        if (!keyboardClick || delay !== 0) return originalSet(callback, delay, ...args)
        const id = originalSet(() => {}, 60000)
        held.set(id, () => callback(...args))
        return id
      }
      window.clearTimeout = id => {
        held.delete(id)
        originalClear(id)
      }
      return () => {
        item.removeEventListener('click', enter, true)
        document.body.removeEventListener('click', leave)
        window.setTimeout = originalSet
        window.clearTimeout = originalClear
        for (const [id, run] of held) { originalClear(id); run() }
        held.clear()
      }
    })
    try {
      await first.press('Enter')
      await page.mouse.move(itemBounds.x + itemBounds.width / 2, itemBounds.y + itemBounds.height / 2)
    } finally {
      await release.evaluate(unblock => unblock())
      await release.dispose()
    }
    const removeAction = page.locator('.reference-fullview').getByRole('button', { name: '取消引用' })
    await removeAction.waitFor()
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '取消引用')
    await page.keyboard.press('Escape')
    await page.mouse.move(3, 3)
    const priorFocus = await page.evaluateHandle(() => document.activeElement)
    await more.hover()
    await first.hover()
    await removeAction.waitFor()
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    assert.equal(await priorFocus.evaluate(previous => document.activeElement === previous), true, '仅悬停预览不应抢夺焦点')
    await priorFocus.dispose()
    await page.keyboard.press('Escape')
    await page.evaluate(async()=>{
      const e=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const {createEdge}=await import('/src/canvas/graph.ts')
      e.deleteShapes(Array.from({length:10},(_,i)=>`shape:reference-${i}`))
      e.createShape({id:'shape:long-text',type:'node-card',x:-900,y:0,props:{nodeType:'text',title:'提示词来源',text:'完整引用第一行\n'+('测试长内容\n'.repeat(100))+'完整引用末尾'}})
      createEdge(e,{shapeId:'shape:long-text',portId:'out-text'},{shapeId:'shape:references',portId:'in-text'})
    })
    await page.waitForTimeout(500)
    assert.equal(await card.locator('.connected-input-item').evaluate(el=>el.offsetHeight),36)
    await card.locator('.connected-input-item').hover()
    await page.waitForSelector('.reference-fullview')
    assert.ok((await page.locator('.reference-detail pre').textContent()).endsWith('完整引用末尾'))
    assert.ok(await page.locator('.reference-fullview').evaluate(el=>el.scrollHeight>el.clientHeight),'全文可滚动')
    await page.locator('.reference-copy').focus()
    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)
    assert.equal(await page.locator('.reference-fullview').count(),0,'详情内聚焦后 Escape 关闭')
    for (const zoom of [0.75,1.5,1]) {
      await page.evaluate(async zoom=>void (await import('/src/stores/editor.ts')).useEditorStore.getState().editor.setCamera({x:0,y:0,z:zoom},{immediate:true}),zoom)
      await page.waitForTimeout(100)
      assert.equal(await card.locator('.connected-input-list').evaluate(el=>el.offsetHeight),36)
    }
    await card.locator('.connected-input-item').hover()
    await page.locator('.reference-fullview').getByRole('button', { name: '取消引用' }).click()
    await card.locator('.connected-input-item').waitFor({ state: 'detached' })
    assert.ok(await page.evaluate(() => window.__canvasEditor.getShape('shape:long-text')))
    await page.keyboard.press('Control+z')
    await card.locator('.connected-input-item').waitFor()
    fs.mkdirSync(qaOutputPath('qa/reference-standard'),{recursive:true})
    await page.screenshot({path:qaOutputPath('qa/reference-standard/single-row.png')})
    await page.evaluate(async()=>{const e=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor;e.deleteShape('shape:long-text')})
    await page.waitForFunction(() => !document.querySelector('[data-node-type="image-gen"] .connected-inputs') && document.querySelector('[data-node-type="image-gen"]')?.closest('.node-card-wrap').getBoundingClientRect().height === 300, null, { timeout: 10000 })
    assert.equal(await card.locator('.connected-inputs').count(),0)
    assert.equal(await card.evaluate(el=>el.closest('.node-card-wrap').getBoundingClientRect().height),300)
    for (const sample of [0, false, {}, [], { description: '完整 JSON 字段', voice_id: '普通 JSON 不应当作音色' }]) {
      await page.evaluate(async sample => {
        const e=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
        const {createEdge}=await import('/src/canvas/graph.ts')
        e.deleteShapes([...e.getCurrentPageShapeIds()])
        e.createShape({id:'shape:json-source',type:'node-card',x:-900,y:0,props:{nodeType:'json',text:JSON.stringify(sample)}})
        e.createShape({id:'shape:data-target',type:'node-card',x:360,y:120,props:{nodeType:'processor'}})
        if(!createEdge(e,{shapeId:'shape:json-source',portId:'out-json'},{shapeId:'shape:data-target',portId:'in-value'})) throw new Error('JSON 引用连接失败')
      },sample)
      await page.waitForTimeout(200)
      await page.mouse.move(100, 600)
      await page.locator('.connected-input-item').hover()
      await page.waitForSelector('.reference-fullview')
      assert.equal(await page.locator('.reference-detail pre').textContent(),JSON.stringify(sample,null,2))
      await page.keyboard.press('Escape')
    }
    await page.evaluate(async()=>{
      const e=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const {createEdge}=await import('/src/canvas/graph.ts')
      e.deleteShapes([...e.getCurrentPageShapeIds()])
      e.createShape({id:'shape:voice-source',type:'node-card',x:-900,y:0,props:{nodeType:'voice-design'},meta:{pinnedOutput:JSON.stringify({version:1,outputs:{'out-json':{kind:'json',data:{voice_id:'voice_id_long_example_12345',provider:'minimax'}}}})}})
      e.createShape({id:'shape:speech-target',type:'node-card',x:360,y:120,props:{nodeType:'speech'}})
      if(!createEdge(e,{shapeId:'shape:voice-source',portId:'out-json'},{shapeId:'shape:speech-target',portId:'in-voice'})) throw new Error('音色引用连接失败')
    })
    await page.waitForTimeout(200)
    assert.equal(await page.locator('.connected-input-item').getAttribute('data-reference-code'),'01V')
    await page.locator('.connected-input-item').hover()
    await page.waitForSelector('.reference-fullview')
    assert.equal(await page.getByRole('button',{name:'复制音色 ID'}).count(),1)
    assert.ok((await page.locator('.reference-detail pre').textContent()).includes('minimax'))
    assert.ok((await page.locator('.reference-detail pre').textContent()).includes('voice_id_long_example_12345'))
    await page.keyboard.press('Escape')
    await setSystemSchemeAndAssertDark(page, 'light')
    await page.mouse.move(100,600)
    await page.locator('.connected-input-item').hover()
    await page.waitForSelector('.reference-fullview')
    const theme=await page.evaluate(()=>{
      const anchor=getComputedStyle(document.querySelector('.connected-input-list'))
      const panel=getComputedStyle(document.querySelector('.reference-fullview'))
      const rect=document.querySelector('.reference-fullview').getBoundingClientRect()
      return {background:panel.backgroundColor,expected:anchor.getPropertyValue('--bg').trim(),z:Number(panel.zIndex),modal:Number(getComputedStyle(document.documentElement).getPropertyValue('--z-modal')),inside:rect.left>=8&&rect.top>=8&&rect.right<=innerWidth-8&&rect.bottom<=innerHeight-8}
    })
    assert.ok(theme.inside)
    assert.ok(theme.z<theme.modal)
    assert.ok(!theme.background.startsWith('rgba('),'详情背景不透明')
    await page.screenshot({path:qaOutputPath('qa/reference-standard/voice-os-light-detail.png')})
    await page.keyboard.press('Escape')
    await page.evaluate(async()=>{
      const e=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const {createEdge}=await import('/src/canvas/graph.ts')
      e.deleteShapes([...e.getCurrentPageShapeIds()])
      e.createShape({id:'shape:markdown-source',type:'node-card',x:-900,y:0,props:{nodeType:'chat'},meta:{pinnedOutput:JSON.stringify({version:1,outputs:{'out-markdown':{kind:'markdown',text:'# 引用标题\n\n**加粗内容**\n\n- 列表项\n\n<script>window.referenceUnsafe=true</script>'}}})}})
      e.createShape({id:'shape:markdown-target',type:'node-card',x:360,y:120,props:{nodeType:'processor'}})
      if(!createEdge(e,{shapeId:'shape:markdown-source',portId:'out-markdown'},{shapeId:'shape:markdown-target',portId:'in-value'})) throw new Error('Markdown 引用连接失败')
    })
    await page.mouse.move(100,600)
    await page.locator('.connected-input-item').hover()
    await page.waitForSelector('.reference-markdown h1')
    assert.equal(await page.locator('.reference-markdown strong').textContent(),'加粗内容')
    assert.equal(await page.locator('.reference-markdown li').textContent(),'列表项')
    assert.equal(await page.evaluate(()=>Boolean(window.referenceUnsafe)),false)
    await page.keyboard.press('Escape')
    await page.evaluate(async (motion) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const { createEdge } = await import('/src/canvas/graph.ts')
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      const image = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="800"><rect width="400" height="800" fill="#569677"/></svg>')
      editor.createShape({ id: 'shape:mention-source', type: 'node-card', x: -900, y: 0, props: {
        nodeType: 'image', title: '引用测试图片', mediaId: 'mention-image', mediaPath: image, mediaMime: 'image/svg+xml'
      } })
      editor.createShape({ id: 'shape:mention-image', type: 'node-card', x: 210, y: 395, props: { nodeType: 'image-gen' } })
      editor.createShape({ id: 'shape:mention-video', type: 'node-card', x: 650, y: 395, props: {
        nodeType: 'video', config: JSON.stringify({ modelKey: 'mock-seedance::Seedance-2.0' })
      } })
      editor.createShape({ id: 'shape:mention-motion', type: 'node-card', x: -900, y: 400, props: {
        nodeType: 'video-asset', title: '镜头素材', mediaId: 'mention-video', mediaPath: motion, mediaMime: 'video/mp4'
      } })
      if (!createEdge(editor, { shapeId: 'shape:mention-motion', portId: 'out-video' }, { shapeId: 'shape:mention-video', portId: 'in-reference-video' })) {
        throw new Error('视频艾特测试连线失败')
      }
      for (const id of ['shape:mention-image', 'shape:mention-video']) {
        if (!createEdge(editor, { shapeId: 'shape:mention-source', portId: 'out-image' }, { shapeId: id, portId: 'in-images' })) {
          throw new Error('图片艾特测试连线失败')
        }
      }
      editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
    }, 'data:video/mp4;base64,' + fs.readFileSync('test/fixtures/agent-video.mp4').toString('base64'))
    const video = page.locator('[data-node-type="video"]')
    await card.locator('.reference-thumb').hover()
    const imageDetail = page.locator('.reference-fullview--image')
    await imageDetail.waitFor()
    assert.equal(await imageDetail.evaluate(panel => panel.offsetWidth), 360)
    const previewImage = imageDetail.locator('img.reference-detail-media')
    await previewImage.waitFor()
    await previewImage.evaluate(image => image.decode())
    assert.equal(await previewImage.evaluate(image => image.offsetHeight), 240)
    await page.keyboard.press('Escape')
    for (const [node, token, unresolved] of [[card, '@图片 1', '@图片 10'], [video, '@图1', '@图10']]) {
      const textarea = node.locator('textarea.gen-prompt')
      await textarea.fill('生成一只小猫@引用测试')
      await page.locator('.ref-mention-menu button').first().click()
      const mark = node.locator('.image-mention-mirror mark')
      await mark.waitFor({ state: 'attached' })
      assert.deepEqual(await mark.allTextContents(), [token])
      assert.equal(await textarea.inputValue(), '生成一只小猫' + token + ' ')
      await textarea.fill('生成一只小猫' + token + ' 普通文字 ' + unresolved)
      assert.deepEqual(await mark.allTextContents(), [token], '缺失的图片编号不高亮')
      assert.equal(await mark.evaluate(element => getComputedStyle(element).getPropertyValue('--run-accent').trim()), '#22d3ee')
      await textarea.fill('外部提示词 @图片1 和 @引用测试图片。未知 @不存在')
      assert.deepEqual(await mark.allTextContents(), ['@图片1', '@引用测试图片'])
      await textarea.blur()
      assert.equal(await textarea.inputValue(), '外部提示词 ' + token + ' 和 ' + token + '。未知 @不存在')
    }
    const longPrompt = card.locator('textarea.gen-prompt')
    const longText = '严格基于参考图的人物\n'.repeat(45)
    await longPrompt.fill('参考图的人物\n' + longText)
    await longPrompt.evaluate(textarea => {
      textarea.setSelectionRange(3, 3)
      textarea.scrollTop = 0
    })
    await page.keyboard.insertText('＠')
    const longMenu = page.getByRole('group', { name: '选择参考素材' })
    const candidate = longMenu.getByRole('button').first()
    await candidate.waitFor()
    assert.ok(await candidate.evaluate(el => {
      const r = el.getBoundingClientRect()
      return el.closest('.ref-mention-menu').parentElement === document.body &&
        el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
    }), '长正文中输入全角＠，候选项处于可点击区域')
    await candidate.click()
    assert.ok((await longPrompt.inputValue()).startsWith('参考图@图片 1 的人物'))
    await longPrompt.blur()
    const videoPrompt = video.locator('textarea.gen-prompt')
    await videoPrompt.fill('@镜头')
    const videoCandidate = page.locator('.ref-mention-menu button')
    await videoCandidate.locator('video').waitFor()
    await videoCandidate.locator('.ref-card-play').waitFor()
    await videoCandidate.click()
    assert.equal(await videoPrompt.inputValue(), '@视频1 ')
    assert.equal(await video.locator('.image-mention-mirror mark').textContent(), '@视频1')
    await videoPrompt.fill('镜头描述\n'.repeat(30) + '@图1')
    await videoPrompt.evaluate(textarea => { textarea.scrollTop = textarea.scrollHeight })
    await page.waitForFunction(() => {
      const textarea = document.querySelector('textarea.video-gen-prompt')
      const mirror = textarea?.nextElementSibling
      return textarea?.scrollTop > 0 && mirror?.scrollTop === textarea.scrollTop
    })
    await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.deleteShape('shape:mention-source')
    })
    await page.locator('.image-mention-mirror mark').first().waitFor({ state: 'detached' })
    assert.equal(await page.locator('.image-mention-mirror mark').count(), 0, '断线后取消高亮')
    assert.ok((await card.locator('textarea.gen-prompt').inputValue()).includes('@图片 1'))
    assert.ok((await video.locator('textarea.gen-prompt').inputValue()).includes('@图1'))
    const motionReference = video.locator('.reference-thumb[data-reference-code$="V"]')
    await motionReference.hover()
    await page.locator('.reference-fullview').getByRole('button', { name: '取消引用' }).click()
    await motionReference.waitFor({ state: 'detached' })
    assert.ok(await page.evaluate(() => window.__canvasEditor.getShape('shape:mention-motion')))
    const title = page.locator('.node-card-wrap:has([data-node-type="image-gen"]) .node-title')
    const originalName = await title.textContent()
    await title.dblclick()
    await page.waitForFunction(() => document.activeElement?.matches('.node-title[contenteditable="true"]'))
    const copiedName = await title.evaluate(element => {
      const clipboardData = new DataTransfer()
      element.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }))
      return { text: clipboardData.getData('text/plain'), types: [...clipboardData.types] }
    })
    assert.deepEqual(copiedName, { text: originalName, types: ['text/plain'] })
    await page.evaluate(async (audio) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const { createEdge } = await import('/src/canvas/graph.ts')
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      editor.createShape({ id: 'shape:reference-audio', type: 'node-card', x: -900, y: 0, props: {
        nodeType: 'audio', title: '音频来源', mediaId: 'reference-audio', mediaPath: audio, mediaMime: 'audio/wav'
      } })
      editor.createShape({ id: 'shape:reference-sound', type: 'node-card', x: 360, y: 120, props: { nodeType: 'sound-adjust' } })
      if (!createEdge(editor, { shapeId: 'shape:reference-audio', portId: 'out-audio' }, { shapeId: 'shape:reference-sound', portId: 'in-audio' })) {
        throw new Error('音频引用连接失败')
      }
      editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
    }, 'data:audio/wav;base64,' + fs.readFileSync('test/fixtures/agent-audio.wav').toString('base64'))
    const audioReference = page.locator('[data-node-type="sound-adjust"] .connected-input-item')
    await audioReference.focus()
    const audioDetail = page.locator('.reference-fullview audio')
    await audioDetail.waitFor()
    assert.deepEqual(await audioDetail.evaluate(audio => ({ controls: audio.controls, paused: audio.paused })), { controls: true, paused: true })
    await page.keyboard.press('Escape')
    await audioDetail.waitFor({ state: 'detached' })
    const remove = page.getByRole('button', { name: '取消引用', exact: true })
    await audioReference.blur()
    await audioReference.focus()
    await remove.waitFor()
    await page.keyboard.press('Tab')
    assert.equal(await remove.evaluate(button => document.activeElement === button), true)
    await page.keyboard.press('Enter')
    await audioReference.waitFor({ state: 'detached' })
    assert.ok(await page.evaluate(() => window.__canvasEditor.getShape('shape:reference-audio')))
    await page.keyboard.press('Control+z')
    await audioReference.waitFor()

    await page.evaluate(async () => {
      const editor = window.__canvasEditor
      editor.updateShape({ id: 'shape:reference-sound', type: 'node-card', isLocked: true })
    })
    await audioReference.hover()
    await audioDetail.waitFor()
    assert.equal(await remove.count(), 0, '锁定节点仍可查看详情，取消引用不可用')
    await page.keyboard.press('Escape')

    await page.evaluate(async (timelineUrl) => {
      const editor = window.__canvasEditor
      const { createEdge } = await import('/src/canvas/graph.ts')
      const { addClip, addReferences, createEmptyTimeline, serializeTimeline } = await import(timelineUrl)
      const image = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="gray"/></svg>')
      const original = { kind: 'image', mediaId: 'removal-image', mediaPath: image, name: '同一个来源' }
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      editor.createShape({ id: 'shape:removal-source', type: 'node-card', x: -500, y: 0, props: {
        nodeType: 'image', title: original.name, mediaId: original.mediaId, mediaPath: image, mediaMime: 'image/svg+xml'
      } })
      editor.createShape({ id: 'shape:removal-gen', type: 'node-card', x: 350, y: 170, props: { nodeType: 'image-gen' } })
      editor.createShape({ id: 'shape:removal-edit', type: 'node-card', x: 740, y: 170, props: { nodeType: 'image-edit' } })
      for (const [target, port] of [['gen', 'in-images'], ['edit', 'in-image']]) {
        assertEdge(createEdge(editor, { shapeId: 'shape:removal-source', portId: 'out-image' }, { shapeId: `shape:removal-${target}`, portId: port }))
      }
      const empty = createEmptyTimeline()
      const withRef = addReferences(empty, [original])
      if (!withRef.ok) throw new Error('轨道素材测试数据有误')
      const withClip = addClip(withRef.data, { ...original, trackId: empty.tracks[0].id, startMs: 0, sourceDurationMs: 2000 })
      if (!withClip.ok) throw new Error('轨道片段测试数据有误')
      editor.createShape({ id: 'shape:removal-timeline', type: 'node-card', x: 150, y: 525,
        props: { nodeType: 'timeline', text: serializeTimeline(withClip.data) } })
      assertEdge(createEdge(editor, { shapeId: 'shape:removal-source', portId: 'out-image' }, { shapeId: 'shape:removal-timeline', portId: 'in-image' }))
      editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
      function assertEdge(connected) { if (!connected) throw new Error('取消引用测试连线失败') }
    }, '/@fs/' + path.resolve('src/shared/timeline.ts').replaceAll('\\', '/'))
    await page.locator('[data-node-id="shape:removal-gen"] .reference-thumb').hover()
    await page.locator('.reference-fullview').getByRole('button', { name: '取消引用' }).click()
    await page.locator('[data-node-id="shape:removal-gen"] .connected-inputs').waitFor({ state: 'detached' })
    const editSource = page.locator('[data-node-id="shape:removal-edit"] .image-edit-source')
    await editSource.hover()
    await editSource.getByRole('button', { name: '取消引用' }).click()
    await editSource.waitFor({ state: 'detached' })
    const strip = page.locator('[data-node-id="shape:removal-timeline"] .tl-ref-item')
    await strip.hover()
    await strip.getByRole('button', { name: '取消引用' }).click()
    await strip.waitFor({ state: 'detached' })
    assert.deepEqual(await page.evaluate(async () => {
      const editor = window.__canvasEditor
      const { readConnectedNodeInputs } = await import('/src/canvas/graph.ts')
      const data = JSON.parse(editor.getShape('shape:removal-timeline').props.text)
      return { source: Boolean(editor.getShape('shape:removal-source')), references: data.references,
        clips: data.clips.length, edges: readConnectedNodeInputs(editor, 'shape:removal-timeline').length }
    }), { source: true, references: [], clips: 1, edges: 0 })
    await page.keyboard.press('Control+z')
    await strip.waitFor()
    const timelineCard = page.locator('[data-node-id="shape:removal-timeline"]')
    await timelineCard.getByRole('button', { name: '全屏编辑' }).click()
    const binReference = page.locator('.tl-modal .tl-bin-reference')
    await binReference.hover()
    await binReference.getByRole('button', { name: '取消引用' }).click()
    await binReference.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => JSON.parse(window.__canvasEditor.getShape('shape:removal-timeline').props.text).clips.length), 1)
    await page.keyboard.press('Escape')
    await binReference.waitFor({ state: 'detached' })
    await page.locator('.tl-modal').waitFor({ state: 'hidden' })

    await page.evaluate(async () => {
      const editor = window.__canvasEditor
      const { createEdge } = await import('/src/canvas/graph.ts')
      for (const [i, type] of ['image-crop', 'image-split'].entries()) {
        const id = `shape:removal-${type}`
        editor.createShape({ id, type: 'node-card', x: 350 + i * 380, y: 170, props: { nodeType: type } })
        if (!createEdge(editor, { shapeId: 'shape:removal-source', portId: 'out-image' }, { shapeId: id, portId: 'in-image' })) {
          throw new Error('原图测试连线失败')
        }
      }
    })
    for (const type of ['image-crop', 'image-split']) {
      const preview = page.locator(`[data-node-id="shape:removal-${type}"] .reference-source-surface`)
      await preview.hover()
      await preview.getByRole('button', { name: '取消引用' }).click()
      await preview.waitFor({ state: 'detached' })
    }
    console.log('取消图片、文本、视频、音频和折叠项引用，保留源素材，支持撤销，轨道上的片段保留')
    console.log('音频引用复用单排和公共播放器，详情无自动播放')
    console.log('引用单排、多项折叠、真实连线、悬浮全文、移入、键盘关闭、缩放、高度回落、JSON 空值及音色 Schema 通过')
    console.log('图片悬浮 3/4 尺寸、生图与生视频引用高亮、断线清除高亮通过')
  } finally { await browser.close() }
})().catch(error=>{console.error(error);process.exitCode=1})
