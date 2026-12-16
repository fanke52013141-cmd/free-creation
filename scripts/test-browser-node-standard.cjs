/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { qaOutputPath } = require('./qa-output.cjs')
const { launchQaBrowser } = require('./qa-browser.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
function contrast(first, second) {
  const luminance = color => {
    const channels = color.match(/[\d.]+/g).slice(0,3).map(Number)
    const rgb = color.startsWith('color(srgb') ? channels : channels.map(channel=>channel/255)
    return rgb.map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4).reduce((sum,c,i)=>sum+c*[.2126,.7152,.0722][i],0)
  }
  const a=luminance(first),b=luminance(second)
  return (Math.max(a,b)+.05)/(Math.min(a,b)+.05)
}
;(async () => {
  const output = qaOutputPath(`qa/node-presentation-${Date.now()}`)
  fs.mkdirSync(output, { recursive: true })
  const browser = await launchQaBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 2700, height: 2750 } })
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5196')
    await page.waitForSelector('.tl-canvas')
    const UI = await page.evaluate(async () => (await import('/src/canvas/node-ui-tokens.ts')).NODE_UI)
    const columns = await page.evaluate(async () => Math.max(...Object.values((await import('/src/canvas/palette-categories.ts')).PALETTE_NODE_GROUPS).map(ids => ids.length)))
    await page.setViewportSize({ width: 210 + columns * 355 + 60, height: 2750 })
    // vite 依赖重优化会在两次 evaluate 之间整页重载，重载后的新页面注册表为空；
    // 就绪检查与建形状必须在同一次 evaluate 内完成，失败按脚本级重试等页面稳定。
    let created = false
    for (let attempt = 0; attempt < 6 && !created; attempt++) {
      created = await page.evaluate(async () => {
        const { PALETTE_NODE_GROUPS } = await import('/src/canvas/palette-categories.ts')
        const { getNodeType } = await import('/src/nodes/registry.tsx')
        if (!Object.values(PALETTE_NODE_GROUPS).every((ids) => ids.every((id) => Boolean(getNodeType(id))))) return false
        const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
        editor.deleteShapes([...editor.getCurrentPageShapeIds()])
        Object.values(PALETTE_NODE_GROUPS).forEach((ids,row) => ids.forEach((id,col) => { const spec = getNodeType(id); if (!spec) throw new Error(`面板分组中的节点未注册：${id}`); editor.createShape({ id: `shape:standard-${id}`, type: 'node-card', x: 210 + col * 355, y: 100 + row * 500, props: { nodeType: id, title: spec.label } }) }))
        editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
        editor.selectNone()
        return true
      }).catch(() => false)
      if (!created) await page.waitForTimeout(1500)
    }
    if (!created) {
      const debug = await page.evaluate(async () => {
        const registry = await import('/src/nodes/registry.tsx')
        const canvas = await import('/src/canvas/palette-categories.ts')
        return {
          registered: registry.allNodeTypes().length,
          groups: Object.entries(canvas.PALETTE_NODE_GROUPS).map(([k, v]) => `${k}=${v.length}`).join(','),
          hasCanvas: Boolean(document.querySelector('.tl-canvas')),
          readyState: document.readyState
        }
      }).catch((error) => ({ evaluateError: String(error).slice(0, 200) }))
      process.stderr.write(`诊断：${JSON.stringify(debug)}\n`)
      await page.screenshot({ path: `${output}/boot-debug.png`, timeout: 15000 }).catch(() => {})
    }
    assert.ok(created, '未能为全部分组节点创建形状（页面重载后注册未就绪）')
    await page.waitForTimeout(1200)
    const geometry = await page.locator('.node-card').evaluateAll((cards) => cards.map((card) => {
      const bounds = card.closest('.node-card-wrap').getBoundingClientRect()
      const buttons = [...card.querySelectorAll('.node-standard-action-bar > button')].map((button) => {
        const rect = button.getBoundingClientRect()
        return { label: button.textContent.trim(), width: rect.width, height: rect.height, bottom: bounds.bottom - rect.bottom, disabled: button.disabled }
      })
      const icon = card.querySelector('.node-standard-identity-icon')
      return { type: card.dataset.nodeType, width: bounds.width, height: bounds.height, buttons, descriptions: card.querySelectorAll('.node-standard-description').length, icon: icon && { box: icon.getBoundingClientRect().width, svg: icon.querySelector('svg').getBoundingClientRect().width }, scroll: card.querySelector('.node-standard-scroll').scrollHeight, probe: ['.node-body-content','.node-body-content > *','.node-standard-identity'].map(selector => { const el=card.querySelector(selector); if(!el) return null; const s=getComputedStyle(el); return { selector, offset:el.offsetHeight, scroll:el.scrollHeight, height:s.height, min:s.minHeight, margin:s.margin, padding:s.padding, flex:s.flex } }) }
    }))
    fs.writeFileSync(`${output}/geometry.json`, JSON.stringify(geometry,null,2))
    await page.screenshot({ path: `${output}/all-nodes-dark.png`, timeout: 60000 })
    const expectedCount = await page.evaluate(async () => (await import('/src/nodes/registry.tsx')).allNodeTypes().length)
    console.log(`${expectedCount} 节点尺寸证据：${output}`)
    assert.equal(geometry.length, expectedCount)
    const clipped=await page.locator('.node-standard-identity').evaluateAll(identities=>identities.flatMap(identity=>{
      const scroll=identity.closest('.node-standard-scroll'),card=identity.closest('.node-card')
      const bottom=identity.querySelector('.node-standard-identity-icon').getBoundingClientRect().bottom
      const failures=[]
      for(let parent=identity.parentElement;parent&&parent!==scroll;parent=parent.parentElement) {
        if(['hidden','clip'].includes(getComputedStyle(parent).overflowY)&&bottom>parent.getBoundingClientRect().bottom+1) failures.push({type:card.dataset.nodeType,container:parent.className})
      }
      return failures
    }))
    assert.deepEqual(clipped,[],'身份图标和说明不能被私有容器裁掉')
    for (const node of geometry) {
      assert.ok(node.height >= UI.height.default && (node.type === 'storyboard' || node.height <= UI.height.autoMax), `${node.type} height ${node.height}`)
      if (node.type === 'human-task') {
        assert.deepEqual(node.buttons.map((button) => button.label), ['提交', '进入工作台'])
      } else {
        assert.ok(node.buttons.length <= (['agent','ai-review','storyboard','tts'].includes(node.type) ? 2 : 1), `${node.type} explicit primary actions`)
      }
      for (const button of node.buttons) {
      // v1.5 卡片有 1px 外框：可用正文宽度 = 卡宽 - 2(border) - 24(左右内边距)。
      assert.equal(button.width, node.buttons.length === 1 ? node.width - 24 : (node.width - 24 - 8) / 2, `${node.type} width`)
      assert.equal(button.height, 32, `${node.type} height`)
      assert.ok(Math.abs(button.bottom - 8) < 1.1, `${node.type} inset ${button.bottom}`)
      }
      assert.equal(node.descriptions, 0, `${node.type} no automatic description`)
      if (node.icon) { assert.equal(node.icon.box, UI.identity.iconSize); assert.equal(node.icon.svg, UI.identity.iconSize) }
    }
    const imageAlignment = await page.locator('[data-node-type="image-gen"]').evaluate(card => {
      const prompt = card.querySelector('.gen-prompt').getBoundingClientRect()
      const button = card.querySelector('.node-standard-primary').getBoundingClientRect()
      const rows = [...card.querySelectorAll('.gen-image-model-row, .gen-options-row')].map(row => {
        const controls = [...row.querySelectorAll(':scope > .gen-select-fit, :scope > .gen-select, :scope > .gen-check')].map(el => el.getBoundingClientRect())
        return controls.length ? { left: controls[0].left, right: controls[controls.length - 1].right } : null
      }).filter(Boolean)
      const promptStyle = getComputedStyle(card.querySelector('.gen-prompt'))
      return {prompt: {left: prompt.left, right: prompt.right}, button: {left: button.left, right: button.right}, rows, border: promptStyle.borderColor, shadow: promptStyle.boxShadow}
    })
    assert.equal(imageAlignment.border, 'rgb(37, 43, 54)', '生图输入框使用中性描边 var(--node-edge)')
    assert.equal(imageAlignment.shadow, 'none', '生图输入框无阴影')
    for (const item of [imageAlignment.button, ...imageAlignment.rows]) {
      assert.ok(Math.abs(item.left - imageAlignment.prompt.left) < 1 && Math.abs(item.right - imageAlignment.prompt.right) < 1, '生图输入框、下拉行和按钮左右对齐')
    }
    for (const [type,label] of [['website','配置网址'],['chat','打开对话'],['ai-process','配置处理设置']]) {
      await page.locator(`[data-node-type="${type}"] .node-standard-action-bar`).getByRole('button', { name: label, exact: true }).click()
      await page.waitForTimeout(150)
      const opened = await page.evaluate(async () => (await import('/src/stores/nodePanel.ts')).useNodePanelStore.getState().shapeId)
      assert.equal(opened, `shape:standard-${type}`)
      await page.evaluate(async () => (await import('/src/stores/nodePanel.ts')).useNodePanelStore.getState().close())
    }
    const textCard = page.locator('[data-node-type="text"]')
    await textCard.locator('.node-standard-action-bar button').click()
    await textCard.locator('textarea').fill('输入内容不会丢失')
    await textCard.getByRole('button',{name:'保存文本',exact:true}).click()
    assert.ok(await textCard.textContent().then(text => text.includes('输入内容不会丢失')))
    await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.updateShape({ id:'shape:standard-text', type:'node-card', props:{text:Array.from({length:200},(_,i)=>`第 ${i+1} 行完整文本`).join('\n')} })
    })
    await page.waitForTimeout(350)
    assert.equal(await textCard.evaluate(el=>el.closest('.node-card-wrap').getBoundingClientRect().height),UI.height.autoMax)
    const scrolling = await textCard.locator('.node-standard-scroll').evaluate(el=>{el.scrollTop=el.scrollHeight;return {max:el.scrollHeight-el.clientHeight,top:el.scrollTop}})
    assert.ok(scrolling.max > 1000 && scrolling.top > 1000)
    await textCard.locator('.node-standard-action-bar button').click()
    await textCard.locator('textarea').fill('回落到一行')
    await textCard.locator('textarea').press('Control+Enter')
    await page.waitForTimeout(350)
    assert.equal(await textCard.evaluate(el=>el.closest('.node-card-wrap').getBoundingClientRect().height),UI.height.default)
    const resized = await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const shape = editor.getShape('shape:standard-text')
      const util = editor.getShapeUtil(shape)
      const resize = (scaleY,handle='bottom_right') => util.onResize(shape,{mode:'resize_bounds',newPoint:{x:shape.x,y:shape.y},handle,scaleX:1,scaleY})
      const small=resize(.1),large=resize(10)
      editor.updateShape({id:shape.id,type:'node-card',...large})
      return {small:small.props.h,large:large.props.h,mode:large.meta.nodeHeightMode,group:util.onResize(shape,{mode:'scale_shape'})}
    })
    assert.deepEqual(resized,{small:UI.height.min,large:UI.height.manualMax,mode:'manual',group:undefined})
    await page.waitForTimeout(150)
    assert.equal(await textCard.evaluate(el=>el.closest('.node-card-wrap').getBoundingClientRect().height),UI.height.autoMax)
    await page.locator('[data-node-id="shape:standard-text"]').getByRole('button',{name:'恢复自动高度'}).click()
    await page.waitForTimeout(250)
    assert.equal(await textCard.evaluate(el=>el.closest('.node-card-wrap').getBoundingClientRect().height),UI.height.default)
    const migration = await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.updateShape({id:'shape:standard-text',type:'node-card',props:{h:900},meta:{nodeHeightMode:'manual'}})
    })
    void migration
    await page.waitForTimeout(250)
    const migrated = await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const saved=editor.getShape('shape:standard-text')
      const document=editor.store.getStoreSnapshot('document')
      editor.store.loadStoreSnapshot(document)
      return {height:saved.props.h,original:saved.meta.nodeOriginalHeight,text:editor.getShape(saved.id).props.text,mode:editor.getShape(saved.id).meta.nodeHeightMode}
    })
    assert.deepEqual(migrated,{height:UI.height.manualMax,original:900,text:'回落到一行',mode:'manual'})
    const processCard=page.locator('[data-node-type="ai-process"]')
    const references=processCard.locator('.connected-inputs')
    assert.equal(await references.count(),0,'未连线时不得保留空引用条')
    await page.evaluate(async () => {
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const {createEdge}=await import('/src/canvas/graph.ts')
      if (!createEdge(editor,{shapeId:'shape:standard-text',portId:'out-text'},{shapeId:'shape:standard-ai-process',portId:'in-text'})) throw new Error('AI 处理文本引用创建失败')
      editor.updateShape({id:'shape:standard-ai-process',type:'node-card',meta:{nodeRun:{runId:'qa-saved-result',status:'success',startedAt:1,inputs:{}},nodeResult:JSON.stringify({kind:'text',text:'完整历史结果\n'.repeat(200)+'结束标记'})}})
    })
    // 结果阅读区是节点正文里真正的滚动面（div.ai-process-result-frame，role=textbox）；
    // .node-standard-scroll 只是外层排版容器（内容不会撑破它），因此滚动断言必须落在阅读面上。
    const reading=processCard.getByRole('textbox',{name:'完整处理结果'})
    assert.equal(await reading.textContent(),'完整历史结果\n'.repeat(200)+'结束标记')
    await page.waitForTimeout(350)
    assert.equal(await processCard.evaluate(el=>el.closest('.node-card-wrap').getBoundingClientRect().height),UI.height.autoMax)
    assert.equal(await references.count(),1,'结果与真实输入引用必须同时可见')
    assert.equal(await references.locator('button').count(),1)
    assert.match(await references.locator('button').getAttribute('aria-label'),/回落到一行，来源/)
    assert.equal(await references.evaluate(el=>el.offsetHeight),UI.reference.height,'引用只占一行')
    await reading.click()
    const cameraBefore=await page.evaluate(async()=>{const e=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor;return {...e.getCamera()}})
    const scrollBefore=await reading.evaluate(el=>el.scrollTop)
    await page.mouse.wheel(0,140)
    await page.waitForTimeout(120)
    assert.ok(await reading.evaluate(el=>el.scrollTop)>scrollBefore)
    assert.deepEqual(await page.evaluate(async()=>({...((await import('/src/stores/editor.ts')).useEditorStore.getState().editor.getCamera())})),cameraBefore)
    const beforeDrag=await page.evaluate(async()=>{const e=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor;const s=e.getShape('shape:standard-ai-process');return {x:s.x,y:s.y,camera:{...e.getCamera()}}})
    await reading.evaluate(el=>{el.scrollTop=0})
    await page.waitForTimeout(100)
    assert.equal(await processCard.getByRole('scrollbar').count(),0,'不创建自绘阅读滑块')
    assert.equal(await reading.evaluate(el=>getComputedStyle(el).scrollbarWidth),'none')
    await reading.hover()
    await page.mouse.wheel(0,180)
    await page.waitForTimeout(120)
    assert.ok(await reading.evaluate(el=>el.scrollTop)>0,'隐藏滚动条后仍能滚动')
    assert.deepEqual(await page.evaluate(async()=>{const e=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor;const s=e.getShape('shape:standard-ai-process');return {x:s.x,y:s.y,camera:{...e.getCamera()}}}),beforeDrag)


    await processCard.screenshot({path:`${output}/ai-result-long.png`})
    assert.equal(await processCard.locator('.node-standard-action-bar button').count(),0)
    assert.ok(await reading.evaluate(el=>{el.scrollTop=el.scrollHeight;return el.scrollTop>1000}))
    await page.evaluate(async () => {
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.updateShape({id:'shape:standard-ai-process',type:'node-card',props:{exec:'running'},meta:{nodeRun:{runId:'qa-running',status:'running',startedAt:Date.now(),inputs:{}}}})
    })
    await page.waitForTimeout(100)
    assert.equal(await processCard.getByRole('button',{name:'配置处理设置',exact:true}).isDisabled(),true)
    await page.evaluate(async ()=>{(await import('/src/stores/editor.ts')).useEditorStore.getState().editor.updateShape({id:'shape:standard-ai-process',type:'node-card',props:{exec:'idle'}})})
    await page.evaluate(async () => {
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.updateShape({id:'shape:standard-ai-process',type:'node-card',meta:{nodeRun:{runId:'qa-short',status:'success',startedAt:1,inputs:{}},nodeResult:JSON.stringify({kind:'text',text:'短结果直接显示'})}})
    })
    await page.waitForTimeout(300)
    assert.equal(await processCard.evaluate(el=>el.closest('.node-card-wrap').getBoundingClientRect().height),UI.height.expanded,'引用与短结果保留各自空间')
    assert.equal(await processCard.getByRole('textbox',{name:'完整处理结果'}).textContent(),'短结果直接显示')
    await page.evaluate(async () => {
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const arrows=editor.getBindingsToShape('shape:standard-ai-process','arrow').filter(binding=>binding.props.terminal==='end')
      editor.deleteShapes(arrows.map(binding=>binding.fromId))
    })
    await page.waitForFunction(height=>document.querySelector('[data-node-type="ai-process"]').closest('.node-card-wrap').getBoundingClientRect().height===height,UI.height.default,{timeout:5000})
    assert.equal(await references.count(),0,'移除真实连线后引用条应消失，卡片恢复原高')
    assert.equal(await reading.textContent(),'短结果直接显示')
    await page.evaluate(async () => {
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.updateShape({id:'shape:standard-ai-process',type:'node-card',props:{config:JSON.stringify({mode:'markdown'})},meta:{nodeRun:{runId:'qa-markdown',status:'success',startedAt:1,inputs:{}},nodeResult:JSON.stringify({kind:'markdown',text:'## 标题\n\n**加粗**\n\n- 条目\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n<script>alert(1)</script>'})}})
    })
    await page.waitForTimeout(200)
    assert.equal(await processCard.locator('h2').textContent(),'标题')
    assert.equal(await processCard.locator('strong').textContent(),'加粗')
    assert.equal(await processCard.locator('table').count(),1)
    await processCard.screenshot({path:`${output}/ai-markdown.png`})
    assert.equal(await processCard.locator('script').count(),0)
    await page.evaluate(async () => {
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.updateShape({id:'shape:standard-ai-process',type:'node-card',props:{config:JSON.stringify({mode:'text'})},meta:{nodeRun:{runId:'qa-plain',status:'success',startedAt:1,inputs:{}},nodeResult:JSON.stringify({kind:'text',text:'## 原样\n**保留星号**'})}})
    })
    await page.waitForTimeout(150)
    assert.equal(await processCard.locator('h2').count(),0)
    assert.equal(await processCard.getByRole('textbox',{name:'完整处理结果'}).textContent(),'## 原样\n**保留星号**')
    // All cards must remain inside the viewport at the largest tested zoom.
    await page.setViewportSize({width:Math.ceil((210 + columns * 355 + 60) * 1.5),height:4200})
    for (const theme of ['dark','light']) for (const zoom of [.75,1,1.5]) {
      await page.evaluate(async ({theme,zoom})=>{
        document.querySelectorAll('.canvas-host,.canvas-page').forEach(el=>{el.classList.toggle('canvas-theme-dark',theme==='dark');el.classList.toggle('canvas-theme-light',theme==='light')})
        const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
        editor.setCamera({x:0,y:0,z:zoom},{immediate:true})
      },{theme,zoom})
      await page.waitForTimeout(100)
      const cameraProbe = await page.evaluate(async () => {
        const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
        return { camera: editor.getCamera(), viewport: editor.getViewportPageBounds(), screen: editor.getViewportScreenBounds(), code: editor.getShape('shape:standard-code') && { x: editor.getShape('shape:standard-code').x, y: editor.getShape('shape:standard-code').y } }
      })
      const buttons=await page.locator('.node-standard-action-bar > button').evaluateAll(buttons=>buttons.map(button=>{const b=button.getBoundingClientRect(),c=button.closest('.node-card').getBoundingClientRect(),bar=button.parentElement,barBounds=bar.getBoundingClientRect(),style=getComputedStyle(bar);return {type:button.closest('.node-card').dataset.nodeType,x:c.x,y:c.y,width:b.width,height:b.height,inset:c.bottom-b.bottom,count:bar.children.length,barWidth:barBounds.width,paddingLeft:parseFloat(style.paddingLeft),paddingRight:parseFloat(style.paddingRight),gap:parseFloat(style.gap)}}))
      assert.ok(buttons.length > 0 && buttons.length < expectedCount)
      for (const b of buttons) {const available=(b.barWidth-(b.paddingLeft+b.paddingRight+b.gap*(b.count-1))*zoom)/b.count,expectedWidth=available;assert.ok(Math.abs(b.width-expectedWidth)<1,`${theme}/${zoom}: ${JSON.stringify({button:b,...cameraProbe})}`);assert.ok(Math.abs(b.height-32*zoom)<1);assert.ok(Math.abs(b.inset-8*zoom)<1,`${theme}/${zoom}: ${JSON.stringify(b)}`)}
      const descriptions=await page.locator('.node-standard-description').evaluateAll(els=>els.map(el=>({height:getComputedStyle(el).height,color:getComputedStyle(el).color,background:getComputedStyle(el.closest('.node-card')).backgroundColor})))
      for (const d of descriptions) {assert.equal(d.height,'36px');assert.ok(contrast(d.color,d.background)>=4.5,`${theme} description contrast ${contrast(d.color,d.background)}`)}
    }
    console.log('全部节点几何、主动作、文本增长/回落、手动边界、恢复自动、旧尺寸/快照恢复、深浅主题与三档缩放通过')
  } finally { await browser.close() }
})().catch((error) => { console.error(error); process.exitCode = 1 })
