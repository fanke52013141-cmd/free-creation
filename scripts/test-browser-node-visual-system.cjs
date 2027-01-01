/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { launchQaBrowser } = require('./qa-browser.cjs')
const { setSystemSchemeAndAssertDark } = require('./qa-dark-canvas.cjs')
const { qaOutputPath } = require('./qa-output.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

// Real user-style fixed bottom-edge re-hit: a moving wrapper can repeatedly
// enter/leave a stationary pointer. Keep the original visual assertions below
// and measure the actual NodeCard/port hit geometry in the running renderer.
async function assertStationaryHoverGeometry(page,card,label,minimumPorts) {
  await card.waitFor({state:'visible'})
  await page.mouse.move(5,5)
  await page.waitForTimeout(260)
  const baseline=await card.evaluate(el=>{
    const r=el.getBoundingClientRect(),style=getComputedStyle(el)
    return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,selected:el.classList.contains('is-selected'),hovered:el.matches(':hover'),shadow:style.boxShadow,viewport:[innerWidth,innerHeight],ports:[...el.querySelectorAll(':scope > .port-dot')].map(port=>{const b=port.getBoundingClientRect();return {id:port.getAttribute('data-port-id'),x:b.left+b.width/2,y:b.top+b.height/2,relativeX:b.left+b.width/2-r.left,relativeY:b.top+b.height/2-r.top}})}
  })
  assert.equal(baseline.selected,false,`${label}: ordinary unselected NodeCard required`)
  assert.equal(baseline.hovered,false,`${label}: neutral geometry must precede real hover`)
  assert.ok(baseline.ports.length>=minimumPorts,`${label}: real ports must exist`)
  assert.ok(baseline.left>=0&&baseline.top>=0&&baseline.right<=baseline.viewport[0]&&baseline.bottom<=baseline.viewport[1],`${label}: card must be within viewport`)
  const point={x:(baseline.left+baseline.right)/2,y:baseline.bottom-1}
  await page.mouse.move(point.x,point.y)
  let active=true
  const rehit=(async()=>{while(active){await page.mouse.move(point.x,point.y);await new Promise(resolve=>setTimeout(resolve,15))}})()
  let witness
  try {
    witness=await card.evaluate(async(el,base)=>{
      const started=performance.now(),ports=[...el.querySelectorAll(':scope > .port-dot')]
      let frames=0,maxRectDrift=0,maxPortDrift=0,maxRelativePortDrift=0,portHits=0,portProbes=0,hoverFrames=0,hoverSwitches=0,translateFrames=0,shadowChanged=false,previous=null,stable=0,maxStable=0
      while(performance.now()-started<2000){
        await new Promise(resolve=>requestAnimationFrame(resolve))
        if(performance.now()-started>2000)break
        const r=el.getBoundingClientRect(),hover=el.matches(':hover'),style=getComputedStyle(el),geometry={left:r.left,top:r.top,right:r.right,bottom:r.bottom}
        frames++;if(hover)hoverFrames++
        if(previous){if(previous.hover!==hover)hoverSwitches++;const still=['left','top','right','bottom'].every(k=>Math.abs(previous.geometry[k]-geometry[k])<.25);stable=still?stable+1:0;maxStable=Math.max(maxStable,stable)}
        previous={geometry,hover}
        maxRectDrift=Math.max(maxRectDrift,...['left','top','right','bottom'].map(k=>Math.abs(geometry[k]-base[k])))
        if(style.boxShadow!==base.shadow)shadowChanged=true
        if(style.translate!=='none'||el.getAnimations().some(a=>a.transitionProperty==='translate'))translateFrames++
        ports.forEach((port,i)=>{const b=port.getBoundingClientRect(),x=b.left+b.width/2,y=b.top+b.height/2,anchor=base.ports[i]
          if(!anchor||port.getAttribute('data-port-id')!==anchor.id)throw Error('Hover changed visible port identity')
          maxPortDrift=Math.max(maxPortDrift,Math.abs(x-anchor.x),Math.abs(y-anchor.y))
          maxRelativePortDrift=Math.max(maxRelativePortDrift,Math.abs(x-r.left-anchor.relativeX),Math.abs(y-r.top-anchor.relativeY))
          const hit=document.elementFromPoint(x,y);portProbes++;if(hit&&(hit===port||port.contains(hit)))portHits++
        })
      }
      return {frames,maxStable,maxRectDrift,maxPortDrift,maxRelativePortDrift,portHits,portProbes,hoverFrames,hoverSwitches,translateFrames,shadowChanged,spotOpacity:getComputedStyle(el.querySelector('.node-hover-spot')).opacity}
    },baseline)
  } finally {
    active=false
    await rehit
  }
  assert.ok(witness.frames>=5&&witness.maxStable>=4,`${label}: at least four consecutive stable real frames`)
  assert.ok(witness.maxRectDrift<.25,`${label}: hover must not move NodeCard hit geometry; ${JSON.stringify(witness)}`)
  assert.ok(witness.maxPortDrift<.25&&witness.maxRelativePortDrift<.25,`${label}: screen and relative wire anchor geometry must remain fixed`)
  assert.equal(witness.translateFrames,0,`${label}: no independent translation on the hover hit shell`)
  assert.equal(witness.hoverSwitches,0,`${label}: fixed mouse position must not enter/leave repeatedly`)
  assert.equal(witness.hoverFrames,witness.frames,`${label}: actual pointer remains on card`)
  assert.equal(witness.portHits,witness.portProbes,`${label}: both screen-space port hit regions remain usable`)
  assert.equal(witness.shadowChanged,true,`${label}: preserve surface shadow hover effect`)
  assert.equal(witness.spotOpacity,'1',`${label}: preserve real visible pointer-follow spotlight`)
  return witness
}

;(async () => {
  const output = qaOutputPath(`qa/node-visual-v22-${Date.now()}`)
  fs.mkdirSync(output, { recursive: true })
  const browser = await launchQaBrowser()
  const page = await browser.newPage({ viewport: { width: 1500, height: 1160 } })
  const errors = []
  let phase='boot'
  page.on('pageerror', error => errors.push({phase,message:error.message,stack:error.stack}))
  try {
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5196')
    await page.waitForSelector('.tl-canvas')
    await page.waitForFunction(async () => {
      const {getNodeType}=await import('/src/nodes/registry.tsx')
      const {PALETTE_NODE_GROUPS}=await import('/src/canvas/palette-categories.ts')
      return Object.values(PALETTE_NODE_GROUPS).flat().every(type=>getNodeType(type))
    })
    const groups = await page.evaluate(async () => (await import('/src/canvas/palette-categories.ts')).PALETTE_NODE_GROUPS)
    const families = Object.keys(groups)
    // Preserve startup diagnostics separately; this gate measures errors introduced by node scenarios.
    const startupErrors=errors.splice(0)
    const knownStartupMessages = new Set(['The source image cannot be decoded.', 'Failed to fetch'])
    assert.deepEqual(startupErrors.filter(error => !knownStartupMessages.has(error.message)), [])
    const measurements = []
    for (const family of families) {
      phase=family
      await page.evaluate(async family => {
        const { PALETTE_NODE_GROUPS } = await import('/src/canvas/palette-categories.ts')
        const { getNodeType } = await import('/src/nodes/registry.tsx')
        const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
        editor.deleteShapes([...editor.getCurrentPageShapeIds()])
        PALETTE_NODE_GROUPS[family].forEach((type, index) => {
          const spec = getNodeType(type)
          if(!spec) throw new Error(`Unregistered ${type} in ${family}`)
          editor.createShape({ id: `shape:v22-${type}`, type: 'node-card', x: 205 + (index % 3) * 400, y: 110 + Math.floor(index / 3) * 360,
            props: { nodeType: type, title: spec.label, w: spec.defaultSize.w, h: spec.defaultSize.h, config: spec.initialConfig || '' } })
        })
        editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
        editor.selectNone()
      }, family)
      await page.waitForTimeout(400)
      measurements.push(...await page.locator('.node-card-wrap').evaluateAll(nodes => nodes.map(node => {
        const bounds = node.getBoundingClientRect()
        const center = selector => { const r = node.querySelector(selector).getBoundingClientRect(); return (r.top+r.bottom)/2 }
        const ports = [...node.querySelectorAll('.port-core')].map(core => {
          const r=core.getBoundingClientRect()
          return core.closest('.port-dot').classList.contains('in') ? bounds.left-r.right : r.left-bounds.right
        })
        return { type:node.querySelector('.node-card').dataset.nodeType, width:bounds.width, height:bounds.height,
          alignment:[center('.node-seq'),center('.node-icon'),center('.node-title')], ports,
          shadow:getComputedStyle(node.querySelector('.node-card')).boxShadow,
          emptyIcon:node.querySelector('.node-standard-identity-icon svg')?.getBoundingClientRect().width,
          actions:[...node.querySelectorAll('.node-standard-action-bar button')].map(b=>b.textContent.trim()) }
      })))
      await page.screenshot({ path:path.join(output,`${family}-initial.png`), animations:'disabled' })
    }
    assert.deepEqual(measurements.map(({type})=>type).sort(),Object.values(groups).flat().sort())
    for(const row of measurements) {
      assert.ok(Math.max(...row.alignment)-Math.min(...row.alignment)<.6,`${row.type}: header alignment`)
      assert.ok(row.ports.every(distance=>Math.abs(distance-18)<.6),`${row.type}: detached ports ${row.ports}`)
      if(row.emptyIcon)assert.equal(row.emptyIcon,64)
    }
    // A populated image keeps its six original continuation callbacks and moves only file tools.
    phase='image-content'
    await page.evaluate(async () => {
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      const image='data:image/svg+xml,'+encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540"><rect width="960" height="540" fill="#aec3cc"/><path d="M0 290H960V540H0Z" fill="#8da5ad"/><path d="M0 440 960 330V540H0Z" fill="#b5b098"/><path d="M270 160H740V420H270Z" fill="#d7cebc"/><path d="M350 250H680V420H350Z" fill="#526b6c"/><path d="M260 145H760V180H260Z" fill="#e6dece"/></svg>')
      window.__v22Image=image
      const canvas=document.createElement('canvas');canvas.width=960;canvas.height=540
      const context=canvas.getContext('2d')
      for(const [color,x,y,w,h] of [['#aec3cc',0,0,960,540],['#8da5ad',0,290,960,250],['#b5b098',0,440,960,100],['#d7cebc',270,160,470,260],['#526b6c',350,250,330,170],['#e6dece',260,145,500,35]]){context.fillStyle=color;context.fillRect(x,y,w,h)}
      window.__v22Image=canvas.toDataURL('image/png')
      window.__v22FileCalls=[]
      window.api.revealMedia=async id=>{window.__v22FileCalls.push(['locate',id]);return {ok:true,data:true}}
      editor.createShape({id:'shape:v22-asset',type:'node-card',x:290,y:150,props:{nodeType:'image',title:'图片',mediaId:'v22-image',mediaPath:window.__v22Image,mediaMime:'image/png'}})
      editor.setCamera({x:0,y:0,z:1},{immediate:true})
    })
    const asset=page.locator('[data-node-id="shape:v22-asset"]')
    assert.equal(await asset.locator('.media-action-primary button').count(),6)
    assert.equal(await asset.locator('.node-header .media-file-action-btn').count(),1)
    assert.equal(await asset.locator('.port-dot.in').count(),0)
    await asset.getByRole('button',{name:'在资源管理器中定位',exact:true}).click()
    assert.equal(await asset.getByRole('button',{name:'复制文件路径',exact:true}).count(),0)
    assert.deepEqual(await page.evaluate(()=>window.__v22FileCalls),[['locate','v22-image']])
    for (const theme of ['dark', 'light']) {
      await setSystemSchemeAndAssertDark(page, theme)
      for (const button of await asset.locator('.node-header :is(.node-info-btn, .node-run-btn, .media-file-action-btn):not(:disabled)').all()) {
        await button.hover()
        await page.waitForTimeout(250)
        assert.equal(await button.evaluate(node=>getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)', `${theme} 标题图标悬浮无背景`)
      }
      assert.equal(await asset.locator('.node-hover-spot').count(),1,`${theme} 保留节点跟随光`)
      assert.equal(await asset.locator('.node-hover-spot').evaluate(node=>getComputedStyle(node).opacity),'1',`${theme} 悬浮时显示跟随光`)
      assert.notEqual(await asset.evaluate(node=>getComputedStyle(node,'::before').content), '""', `${theme} 不叠加额外伪元素光层`)
    }
    await setSystemSchemeAndAssertDark(page, 'dark')

    await page.evaluate(async () => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      useEditorStore.getState().editor.selectNone()
    })
    await asset.hover()
    assert.ok(!(await asset.evaluate(node => node.classList.contains('is-selected'))))
    assert.equal(await asset.locator('.node-card').evaluate(n=>getComputedStyle(n).transform),'none')
    assert.equal(await asset.locator('.node-card').evaluate(n=>getComputedStyle(n).boxShadow),'none')
    const hoverAssetGeometry=await assertStationaryHoverGeometry(page,asset,'Image asset',1)
    await asset.hover()
    await page.screenshot({path:path.join(output,'image-content.png')})
    await asset.getByRole('button',{name:'创建裁剪节点并连接当前图片',exact:true}).click()
    assert.equal(await page.locator('[data-node-type="image-crop"]').count(),1)
    const realEdge=await page.evaluate(async()=>{
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      return editor.getCurrentPageShapes().some(s=>s.type==='arrow'&&s.meta.fromPort==='out-image'&&s.meta.toPort==='in-image')
    })
    assert.ok(realEdge,'Continuation must create a real declared edge')
    await page.evaluate(async()=>{
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      ;(await import('/src/stores/nodePanel.ts')).useNodePanelStore.getState().close()
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      const {createEdge}=await import('/src/canvas/graph.ts')
      editor.createShape({id:'shape:v22-text-source',type:'node-card',x:-1000,y:0,props:{nodeType:'text',title:'文本来源',text:'完整引用第一行\n保留完整正文末尾'}})
      for(let i=0;i<3;i++)editor.createShape({id:`shape:v22-image-${i}`,type:'node-card',x:-1000,y:350+i*350,props:{nodeType:'image',title:`参考图${i}`,mediaId:`v22-ref-${i}`,mediaPath:window.__v22Image,mediaMime:'image/svg+xml'}})
      editor.createShape({id:'shape:v22-generator',type:'node-card',x:300,y:150,props:{nodeType:'image-gen',title:'生图'}})
      createEdge(editor,{shapeId:'shape:v22-text-source',portId:'out-text'},{shapeId:'shape:v22-generator',portId:'in-text'})
      for(let i=0;i<3;i++)createEdge(editor,{shapeId:`shape:v22-image-${i}`,portId:'out-image'},{shapeId:'shape:v22-generator',portId:'in-images'})
    })
    const gen=page.locator('[data-node-type="image-gen"]')
    await page.waitForTimeout(350)
    await page.evaluate(async()=>{const {useEditorStore}=await import('/src/stores/editor.ts');useEditorStore.getState().editor.selectNone()})
    // Real port dots are siblings of the inner .node-card; measure the wired shape's hit shell.
    const generatorShell=page.locator('.node-card-wrap[data-node-id="shape:v22-generator"]')
    const hoverGeneratorGeometry=await assertStationaryHoverGeometry(page,generatorShell,'Wired generator',2)
    fs.writeFileSync(path.join(output,'hover-geometry.json'),JSON.stringify({asset:hoverAssetGeometry,generator:hoverGeneratorGeometry},null,2))
    assert.equal(await gen.locator('.reference-thumb').count(),3)
    assert.equal(await gen.locator('[data-reference-code="01T"]').count(),1)
    assert.equal(await gen.locator('.connected-input-value').count(),0)
    assert.equal(await gen.locator('.connected-input-item').evaluate(n=>n.offsetWidth),56)
    assert.ok(await gen.locator('.connected-input-item').evaluate(n=>n.querySelector('.reference-source-index').getBoundingClientRect().right<=n.querySelector('svg').getBoundingClientRect().left),'Source number precedes type icon')
    await gen.locator('[data-reference-code="01T"]').hover()
    await page.waitForSelector('.reference-fullview')
    assert.ok((await page.locator('.reference-detail').innerText()).includes('保留完整正文末尾'))
    await page.keyboard.press('Escape')
    await page.mouse.move(100,100)
    await page.screenshot({path:path.join(output,'mixed-references.png')})
    // A successful run keeps the workbench entry on the edit node and its result on an image node.
    const paths=await page.evaluate(async()=>{
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const {createEdge}=await import('/src/canvas/graph.ts')
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      const output=document.createElement('canvas'); output.width=64; output.height=40
      const ctx=output.getContext('2d'); ctx.fillStyle='#6587a2'; ctx.fillRect(0,0,64,40)
      const outputPath=output.toDataURL('image/png')
      editor.createShape({id:'shape:v22-original',type:'node-card',x:-1000,y:0,props:{nodeType:'image',mediaId:'original',mediaPath:window.__v22Image,mediaMime:'image/png'}})
      const results=[1,2,3].map(i=>({mediaId:`p-result-${i}`,mediaPath:outputPath,mime:'image/png',createdAt:i}))
      editor.createShape({id:'shape:v22-edit',type:'node-card',x:300,y:150,props:{nodeType:'image-edit',title:'P图',config:JSON.stringify({instruction:'保留建筑，调整晨光。'})},meta:{nodeRun:{runId:'qa-image-edit',startedAt:1,status:'success',inputs:{}},nodeResult:JSON.stringify({kind:'media-source',version:1,selectedMediaId:'p-result-1',results})}})
      editor.createShape({id:'shape:v22-edit-output',type:'node-card',x:760,y:150,props:{nodeType:'image',title:'P图结果',mediaId:'p-result-1',mediaPath:outputPath,mediaMime:'image/png'}})
      createEdge(editor,{shapeId:'shape:v22-original',portId:'out-image'},{shapeId:'shape:v22-edit',portId:'in-image'})
      return {original:window.__v22Image,result:outputPath}
    })
    const edit=page.locator('[data-node-type="image-edit"]')
    const openWorkbench=edit.getByRole('button',{name:'打开工作台',exact:true})
    await openWorkbench.waitFor()
    assert.notEqual(paths.original,paths.result, 'the fixture must distinguish source and result')
    const source=edit.getByRole('img',{name:'已引用的原图预览',exact:true})
    await source.waitFor()
    assert.equal(await edit.locator('.node-media-wrap').count(),1)
    assert.equal(await edit.locator('.node-media-wrap img').count(),1)
    assert.equal(await source.getAttribute('src'),paths.original)
    assert.equal(await edit.locator('.media-result-tile, .node-media-next-actions').count(),0)
    assert.equal(await edit.locator('img').evaluateAll((images,result)=>images.some(i=>i.src===result),paths.result),false)
    assert.equal(await edit.getByText('保留建筑，调整晨光。',{exact:true}).count(),0)
    const resultPreview=page.locator('[data-node-id="shape:v22-edit-output"] .node-media img').first()
    await resultPreview.waitFor()
    assert.equal(await resultPreview.getAttribute('src'),paths.result)
    await openWorkbench.click()
    const workbench=page.getByRole('dialog',{name:'P图工作台'})
    await workbench.waitFor()
    assert.equal(await workbench.locator('textarea').evaluateAll((fields)=>fields.filter((field)=>field.value==='保留建筑，调整晨光。').length),1)
    await workbench.getByRole('button',{name:'关闭',exact:true}).click()
    await workbench.waitFor({state:'hidden'})
    await page.screenshot({path:path.join(output,'p-edit-workbench-entry.png')})
    fs.writeFileSync(path.join(output,'errors.json'),JSON.stringify(errors,null,2))
    assert.equal(errors.length,0,JSON.stringify(errors.slice(0,2)))
    fs.writeFileSync(path.join(output,'evidence.json'),JSON.stringify({measurements,startupErrors,errors,verified:['palette node initial states','header center alignment','detached ports','image actions and real edge','file callbacks','compact text reference/full detail','P图 workbench entry after success']},null,2))
    phase = 'generation-loading'
    await page.evaluate(async () => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      const { getNodeType } = await import('/src/nodes/registry.tsx')
      const editor = useEditorStore.getState().editor
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      const spec = getNodeType('image-gen')
      editor.createShape({
        id: 'shape:qa-generation', type: 'node-card', x: 400, y: 200,
        props: { nodeType: 'image-gen', title: spec.label, ...spec.defaultSize, exec: 'running' },
        meta: { nodeRun: { runId: 'qa-generation', startedAt: Date.now() - 3600000, status: 'running', inputs: {} } }
      })
    })
    const loadingCard = page.locator('.node-execution-overlay .generation-loading-card')
    await loadingCard.waitFor({ state: 'visible' })
    await loadingCard.locator('[role="progressbar"][aria-valuenow="99"]').waitFor()
    const field = loadingCard.locator('.generation-loading-field')
    // 星辰加载场：Canvas 2D 星尘，星星在 ≤600ms 内全部出现；减少动态效果时静态展示。
    const starCanvas = field.locator('canvas.generation-star-canvas')
    await starCanvas.waitFor({ state: 'visible' })
    await page.waitForFunction(() => {
      const node = document.querySelector('.node-execution-overlay .generation-loading-field')
      const canvas = node?.querySelector('canvas.generation-star-canvas')
      return Boolean(
        node?.getAttribute('data-reveal') === 'done' &&
        Number(node.getAttribute('data-stars')) > 0 &&
        canvas && canvas.width > 0 && canvas.height > 0
      )
    }, null, { timeout: 5000 })
    assert.equal(await field.getAttribute('data-motion'), 'on')
    await page.screenshot({ path: path.join(output, 'image-generation-running.png') })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.waitForFunction(() => {
      const node = document.querySelector('.node-execution-overlay .generation-loading-field')
      return node?.getAttribute('data-motion') === 'off'
    }, null, { timeout: 5000 })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.evaluate(async () => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      useEditorStore.getState().editor.updateShape({
        id: 'shape:qa-generation', type: 'node-card', props: { exec: 'idle' }
      })
    })
    await loadingCard.waitFor({ state: 'detached' })
    const executableTypes = await page.evaluate(async () => {
      const { getNodeType } = await import('/src/nodes/registry.tsx')
      const { PALETTE_NODE_GROUPS } = await import('/src/canvas/palette-categories.ts')
      return Object.values(PALETTE_NODE_GROUPS).flat().filter(type => getNodeType(type)?.executor)
    })
    assert.ok(executableTypes.length > 1)
    for (const type of executableTypes) {
      phase = 'loading:' + type
      await page.evaluate(async type => {
        const { useEditorStore } = await import('/src/stores/editor.ts')
        const { getNodeType } = await import('/src/nodes/registry.tsx')
        const editor = useEditorStore.getState().editor
        const spec = getNodeType(type)
        editor.updateShape({
          id: 'shape:qa-generation', type: 'node-card',
          props: { nodeType: type, title: spec.label, ...spec.defaultSize, config: spec.initialConfig || '', exec: 'running' }
        })
      }, type)
      await loadingCard.waitFor({ state: 'visible' })
      await page.waitForFunction(() => {
        const node = document.querySelector('.node-execution-overlay .generation-loading-field')
        const canvas = node?.querySelector('canvas.generation-star-canvas')
        return Boolean(
          canvas && canvas.width > 0 && canvas.height > 0 && Number(node.getAttribute('data-stars')) > 0
        )
      }, null, { timeout: 5000 })
      await page.evaluate(async () => {
        const { useEditorStore } = await import('/src/stores/editor.ts')
        useEditorStore.getState().editor.updateShape({
          id: 'shape:qa-generation', type: 'node-card', props: { exec: 'idle' }
        })
      })
      await loadingCard.waitFor({ state: 'detached' })
    }
    assert.deepEqual(errors, [])
    console.log('Loading state verified for ' + executableTypes.length + ' executable node types')
    phase = 'image-timing-through-executor'
    const timing = await page.evaluate(async () => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      const { useAppStore } = await import('/src/stores/app.ts')
      const { runNodeManually } = await import('/src/engine/executor.ts')
      const editor = useEditorStore.getState().editor
      const projectId = useAppStore.getState().currentProject.id
      const saved = await window.api.gateway.saveProvider({
        name: 'Timing QA', specId: 'relay', baseURL: 'https://example.com/v1',
        apiKey: 'browser-fixture', models: [{ id: 'qa-image', modality: 'image' }]
      })
      if (!saved.ok) throw new Error(saved.error.message)
      const providers = await window.api.gateway.listProviders()
      if (!providers.ok) throw new Error(providers.error.message)
      const providerKey = saved.data.id
      const modelKey = providerKey + '::qa-image'
      const id = 'shape:qa-generation'
      editor.updateShape({
        id, type: 'node-card',
        props: { nodeType: 'image-gen', exec: 'idle', text: 'QA image', config: JSON.stringify({ providerKey, modelKey, count: 1 }) },
        meta: { nodeRun: null }
      })
      const result = await runNodeManually(editor, projectId, providers.data, id)
      return { result, providerKey, modelKey }
    })
    assert.equal(timing.result.status, 'done', JSON.stringify(timing.result))
    await page.waitForFunction(async ({ providerKey, modelKey }) => {
      const timings = await window.api.workspace.getImageGenerationTimings()
      return timings.ok && timings.data.some(sample =>
        sample.providerKey === providerKey && sample.modelKey === modelKey && sample.durationMs > 0)
    }, timing)
    console.log(`Node visual system passed: ${output}`)
  } finally {await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1})
