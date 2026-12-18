/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Isolated Vite demo only. Real renderer, palette, tldraw edges, AppSelect portals and executor.
// The gateway is intercepted before any paid operation and deliberately returns a known rejection.
const assert = require('node:assert/strict')
const { resolve } = require('node:path')
const { mkdirSync } = require('node:fs')
const { launchQaBrowser } = require('./qa-browser.cjs')
const { qaOutputPath } = require('./qa-output.cjs')
const origin = new URL(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5173')
const out = qaOutputPath('qa/cli-media-nodes')
const image26 = 'vidu-image-3.2_image_2_6_fast'

async function addNode(page, label) {
  const button = page.getByRole('button', { name: '添加' + label + '节点', exact: true })
  for (const group of await page.locator('.palette-category-item').all()) {
    await group.click()
    if (!(await button.isVisible())) continue
    await button.click()
    await page.mouse.move(800, 90)
    return
  }
  throw Error('节点面板未显示：' + label)
}

async function openDemo(page) {
  await page.goto(origin.href)
  await page.waitForSelector('.tl-canvas')
  await page.evaluate(async () => {
    const { useAppStore } = await import('/src/stores/app.ts')
    if (useAppStore.getState().currentProject?.id !== 'demo') throw Error('只允许隔离的演示项目')
  })
}

async function fixture(page) {
  const shared = '/@fs/' + resolve(__dirname, '../src/shared').replaceAll('\\', '/')
  return page.evaluate(async path => {
    const { cliMediaCatalog } = await import(path + '/cli-media-catalog.ts')
    const { useEditorStore } = await import('/src/stores/editor.ts')
    const { useGatewayStore } = await import('/src/stores/gateway.ts')
    const { createEdge } = await import('/src/canvas/graph.ts')
    const providers = ['vidu', 'dreamina'].map(specId => ({
      id: 'qa-' + specId, legacyProviderId: 'old-' + specId, specId,
      name: specId === 'vidu' ? 'Vidu' : '即梦',
      baseURL: '', hasApiKey: false, createdAt: 0, models: cliMediaCatalog(specId + '-cli')
    }))
    const gateway = window.api.gateway
    gateway.listProviders = gateway.listExecutableProviders = async () => ({ ok: true, data: providers })
    const e = useEditorStore.getState().editor
    const calls = []
    for (const name of ['imageGenerate','imageEdit','videoSubmit']) gateway[name] = async (input) => {
      calls.push({ name, input })
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'QA 已截获参数，无外部请求' } }
    }
    await useGatewayStore.getState().load(true)
    const id = type => e.getCurrentPageShapes().find(shape => shape.props.nodeType === type)?.id
    window.__mediaQa = { e, createEdge, calls, id, providers }
    return providers.map(p => ({ name: p.name, images: p.models.filter(m => m.modality === 'image').map(m => m.name),videos: p.models.filter(m => m.modality === 'video').map(m => p.name + ' · ' + m.name) }))
  }, shared)
}

async function arrange(page, width, height) {
  await page.setViewportSize({width, height})
  await page.evaluate(({width,height}) => {
    const {e,id}=window.__mediaQa
    const z=height<700?0.88:1
    const left = ((width - 2 * 340 * z - 54) / 2 + 14) / z
    e.updateShapes(['image-gen','video'].map((t,index)=>({
      id:id(t),type:'node-card',x:left+index*(340+54/z),y:(height<700?68:90)/z
    })))
    e.selectNone()
    e.setCamera({x:0,y:0,z},{immediate:true})
  }, {width,height})
  await page.waitForTimeout(320)
}

async function setConfig(page, type, config, text = '让画面里的落叶随风移动') {
  await page.evaluate(({type, config, text})=>{
    const {e, id} = window.__mediaQa
    e.updateShape({id:id(type),type:'node-card',props:{config:JSON.stringify(config),text}})
  }, {type, config, text})
  await page.waitForTimeout(85)
}

async function readConfig(page,type) {
  return page.evaluate(type=>{
    const {e,id}=window.__mediaQa
    return JSON.parse(e.getShape(id(type)).props.config || '{}')
  },type)
}

// Keep the real port declaration, cardinality, upstream projection and order. Only the
// assets are fixtures; no paid provider ever reads or receives these local placeholders.
async function media(page,type, kinds) {
  await page.evaluate(({type,kinds})=>{
    const {e,id,createEdge}=window.__mediaQa
    const prefix='shape:qa-'+type+'-'
    e.deleteShapes([...e.getCurrentPageShapeIds()].filter(key=>key.startsWith(prefix)))
    const image=index=>{
      const surface=document.createElement('canvas')
      surface.width=320
      surface.height=240
      const context=surface.getContext('2d')
      context.fillStyle=index%2===0?'#34867d':'#665a9e'
      context.fillRect(0,0,320,240)
      context.fillStyle='#fbd595'
      context.beginPath()
      context.arc(index%2===0?85:235,120,58,0,Math.PI*2)
      context.fill()
      return surface.toDataURL('image/png')
    }
    for(const [index,kind] of kinds.entries()){
      const asset=kind==='waiting'?'image':kind
      const nodeType=asset==='video'?'video-asset':asset
      const source=prefix+index
      const props={nodeType,title:asset+' '+(index+1)}
      if(kind!=='waiting')Object.assign(props,{mediaId:'qa-'+kind+'-'+index,mediaPath:asset==='image'?image(index):'data:'+asset+'/'+(asset==='video'?'mp4':'wav')+';base64,AAAA',mediaMime:asset==='image'?'image/png':asset==='audio'?'audio/wav':'video/mp4'})
      e.createShape({id:source,type:'node-card',x:-750,y:index*340,props})
      const ok=createEdge(e,{shapeId:source,portId:'out-'+asset},
        {shapeId:id(type),portId:type==='image-edit'?'in-image':asset==='image'?'in-images':'in-reference-'+asset})
      if(!ok)throw Error('连线失败：'+asset+' '+index)
    }
    e.selectNone()
  },{type,kinds})
  await page.waitForTimeout(200)
}

async function main(){
  assert.ok(['127.0.0.1','localhost'].includes(origin.hostname))
  mkdirSync(out,{recursive:true})
  const browser=await launchQaBrowser()
  const page=await browser.newPage({viewport:{width:1440,height:900}})
  page.setDefaultTimeout(9000)
  const errors=[]
  const external=[]
  page.on('pageerror',err=>errors.push(err.message.slice(0,150)))
  await page.route('**/*',route=>{
    const url=new URL(route.request().url())
    if(['http:','https:'].includes(url.protocol)&&url.origin!==origin.origin) {
      external.push(url.hostname)
      return route.abort()
    }
    return route.continue()
  })
  const card=t=>page.locator('[data-node-type="'+t+'"]')
  const image=card('image-gen'),video=card('video')
  const field=(scope,label)=>scope.locator('.app-select-trigger[aria-label="'+label+'"]')
  const menu=page.locator('.app-select-content')
  const issue=scope=>scope.locator('.generation-input-note[data-issue]')
  const go=scope=>scope.locator('.node-standard-primary')
  let clicks=0
  async function values(scope,label) {
    const trigger=field(scope,label)
    await trigger.click(); clicks++
    await menu.waitFor()
    const result=await menu.getByRole('option').allTextContents()
    await page.keyboard.press('Escape')
    await menu.waitFor({ state:'detached' })
    assert.ok(await trigger.evaluate(node=>document.activeElement===node),'Esc 焦点：'+label)
    return result
  }
  async function choose(scope,label,value){
    const trigger=field(scope,label)
    await trigger.click(); clicks++
    await menu.getByRole('option',{ name:value,exact:true }).click()
    await menu.waitFor({ state:'detached' })
    clicks++
  }
  async function openDuration(scope) {
    await scope.getByRole('button', {name:'设置视频时长'}).click()
    const slider = page.getByRole('slider', {name:'视频时长'})
    await slider.waitFor()
    return slider
  }
  async function closeDuration(slider) {
    await page.keyboard.press('Escape')
    await slider.waitFor({state:'hidden'})
  }
  async function shot(name){
    await page.mouse.move(122,84)
    await page.waitForTimeout(200)
    await page.screenshot({path:resolve(out,name+'.png')})
  }
  async function isBlocked(scope, explanation){
    await issue(scope).first().waitFor()
    assert.match(await issue(scope).first().innerText(), explanation)
    assert.ok(await go(scope).isDisabled())
  }
  try {
    await openDemo(page)
    const providers=await fixture(page)
    assert.deepEqual(providers.map(p=>p.images.length),[8,9])
    await addNode(page,'生图')
    await addNode(page,'视频生成')
    // Qianwen's duration marks indicate a continuous range, rather than preset choices.
    await page.evaluate(async ()=>{
      const {useGatewayStore}=await import('/src/stores/gateway.ts')
      const {providers}=window.__mediaQa
      useGatewayStore.setState({providers:[...providers,{
        id:'qa-qianwen',specId:'qianwen-web',name:'千问创作（网页额度）',baseURL:'',
        hasApiKey:false,createdAt:0,models:[{id:'seedance25',name:'Seedance 2.5',modality:'video'}]
      }]})
    })
    await media(page,'video',[])
    await setConfig(page,'video',{modelKey:'qa-qianwen::seedance25',mode:'text',params:{duration:5}})
    await arrange(page,1440,900)
    assert.equal(await page.getByRole('slider',{name:'视频时长'}).count(),0)
    await shot('06a-video-duration-collapsed')
    const durationSlider=await openDuration(video)
    assert.equal(await durationSlider.inputValue(),'5')
    assert.deepEqual(await page.locator('.video-duration-ticks > span').allTextContents(),['4s','10s','20s','30s'])
    const popup=await page.locator('.video-duration-slider').boundingBox()
    const nodeBounds=await video.boundingBox()
    assert.ok(popup && nodeBounds)
    assert.ok(Math.abs(popup.x + popup.width / 2 - nodeBounds.x - nodeBounds.width / 2) < 2,'时长浮层相对节点居中')
    const bounds=await durationSlider.boundingBox()
    assert.ok(bounds)
    await page.mouse.move(bounds.x+6+(bounds.width-12)/26,bounds.y+bounds.height/2)
    await page.mouse.down()
    await page.mouse.move(bounds.x+bounds.width-6,bounds.y+bounds.height/2,{steps:12})
    await page.mouse.up()
    assert.equal((await readConfig(page,'video')).params.duration,30)
    await durationSlider.focus()
    await page.keyboard.press('ArrowLeft')
    assert.equal((await readConfig(page,'video')).params.duration,29)
    await shot('06-qianwen-duration-slider')
    await closeDuration(durationSlider)
    await page.evaluate(async ()=>{
      const {useGatewayStore}=await import('/src/stores/gateway.ts')
      useGatewayStore.setState({providers:window.__mediaQa.providers})
    })
    await setConfig(page,'video',{modelKey:'qa-vidu::3.0',mode:'reference',params:{duration:5}})
    const fixedDuration=await openDuration(video)
    assert.ok(await fixedDuration.isDisabled())
    assert.equal(await fixedDuration.getAttribute('aria-valuetext'),'5 秒')
    await closeDuration(fixedDuration)
    await arrange(page,1440,900)
    const original={providerKey:'old-vidu',modelKey:'old-vidu::'+image26,aspectRatio:'3:2',resolution:'4k',count:1}
    await setConfig(page,'image-gen',original)
    await setConfig(page,'video',{modelKey:'qa-vidu::happywan',mode:'reference',params:{}})
    assert.equal(await field(image,'图片画幅').innerText(),'3:2')
    assert.deepEqual(await readConfig(page,'image-gen'),original)
    assert.deepEqual(await values(video,'生成模式'),['多参考','首尾帧'])
    assert.deepEqual(await values(image,'图片格式'),['PNG','GIF'])
    assert.deepEqual(await values(image,'选择分辨率'),['1080p','2k','4k'])
    assert.ok((await values(image,'图片画幅')).includes('自动'))
    assert.deepEqual(await values(image,'图片模型'),providers[0].images.map(n=>'Vidu · '+n))
    await choose(image,'图片格式','GIF')
    assert.equal(await field(image,'图片画幅').count(),0)
    assert.equal(await field(image,'选择分辨率').count(),0)
    const presetValues=await values(image,'图片 GIF 规格')
    assert.deepEqual(presetValues, ['896×896 · 9 帧','640×640 · 16 帧'])
    await choose(image,'图片 GIF 规格',presetValues[1])
    const gif=await readConfig(page,'image-gen')
    assert.deepEqual([gif.resolution,gif.aspectRatio,gif.outputFormat,gif.gifPreset], ['1k','1:1','gif','640x640_16'])
    await isBlocked(video,/参考素材/)
    await media(page,'video',['audio'])
    assert.ok(await go(video).isEnabled(),'HappyWan 允许纯音频')
    assert.match(await video.innerText(),/默认有声/)
    assert.equal(await video.locator('.video-output-settings input[type=checkbox]').count(),0)
    assert.match(await video.innerText(),/图片 0\/50.*视频 0\/10.*音频 1\/10/)
    const happyDuration=await openDuration(video)
    assert.equal(await happyDuration.getAttribute('min'),'2')
    assert.equal(await happyDuration.getAttribute('max'),'45')
    await happyDuration.press('End')
    assert.equal((await readConfig(page,'video')).params.duration,45)
    await closeDuration(happyDuration)
    await shot('01-gif-happywan')
    await choose(image,'图片格式','PNG')
    const png=await readConfig(page,'image-gen')
    assert.deepEqual([png.resolution,png.aspectRatio,png.gifPreset],['4k','3:2',undefined])
    await choose(image,'选择供应商','即梦')
    assert.equal(await field(image,'图片格式').count(),0)
    assert.deepEqual(await values(image,'图片模型'),providers[1].images.map(n=>'即梦 · '+n))
    await choose(image,'图片模型','即梦 · 即梦 5.0Pro')
    assert.deepEqual(await values(image,'选择分辨率'),['1.5k','2k','4k'])
    await choose(image,'选择分辨率','1.5k')
    await choose(image,'图片画幅','2:3')
    await choose(image,'图片模型','即梦 · 即梦 3.0')
    assert.deepEqual(await values(image,'选择分辨率'),['1k','2k'])
    assert.equal((await readConfig(page,'image-gen')).aspectRatio,'2:3')
    await media(page,'image-gen',['image'])
    await isBlocked(image,/只支持文生图/)
    await choose(image,'图片模型','即梦 · 即梦 4.7')
    assert.ok(await go(image).isEnabled())
    await media(page,'image-gen',Array(11).fill('image'))
    await isBlocked(image,/最多支持 10 张.*11 张/)
    await image.locator('textarea').fill('@')
    await page.locator('.ref-mention-menu').waitFor()
    assert.equal(await page.locator('.ref-mention-menu .ref-card').count(),11,'超限仍保留全部引用')
    await page.keyboard.press('Escape')
    await image.locator('textarea').fill('紫色的晚霞')
    await image.locator('textarea').blur()
    await media(page,'image-gen',['waiting'])
    await isBlocked(image,/未就绪/)
    await media(page,'image-gen',['image','image'])
    const refLabels=await values(video,'视频模型')
    assert.ok(refLabels.includes('Vidu · HappyWan'))
    assert.ok(!refLabels.includes('即梦 · Seedance 1.0fast'))
    await choose(video,'视频模型','即梦 · Seedance 2.0')
    await isBlocked(video,/图片或.*视频|音频/)
    await choose(video,'视频模型','即梦 · Seedance 2.5')
    assert.ok(await go(video).isEnabled(),'即梦 2.5 可纯音频')
    await choose(video,'生成模式','首尾帧')
    await isBlocked(video,/混用|首帧/)
    const frameLabels=await values(video,'视频模型')
    assert.ok(!frameLabels.includes('Vidu · HappyWan')&&!frameLabels.includes('Vidu · Seedance 2.5'))
    assert.ok(frameLabels.includes('即梦 · Seedance 1.0fast'))
    const allVideoModels=providers.flatMap(p=>p.videos)
    assert.equal(allVideoModels.length,17)
    assert.deepEqual(new Set([...refLabels,...frameLabels]),new Set(allVideoModels))
    await media(page,'video',['image'])
    assert.ok(await go(video).isEnabled(),'明确使用一张首帧')
    const tail=video.getByRole('checkbox',{name:'使用尾帧',exact:true})
    assert.ok(!(await tail.isChecked()))
    await tail.click()
    await isBlocked(video,/2 张/)
    assert.equal((await readConfig(page,'video')).mode,'first-last-frame')
    await media(page,'video',['image','image'])
    assert.ok(await go(video).isEnabled(),'双帧')
    assert.equal(await field(video,'视频画幅').count(),0)
    await shot('02-dreamina-frames')
    await tail.click()
    await isBlocked(video,/多张|尾帧/)
    await tail.click()
    await media(page,'video',['image','image','audio'])
    await isBlocked(video,/混用/)
    await media(page,'video',['image'])
    await isBlocked(video,/2 张/)
    await choose(video,'视频模型','即梦 · Seedance 1.0fast')
    assert.match(await video.innerText(),/只支持首帧/)
    assert.equal(await tail.count(),0)
    assert.deepEqual(await values(video,'视频分辨率'),['720p'])
    const dreaminaDuration=await openDuration(video)
    assert.equal(await dreaminaDuration.getAttribute('min'),'5')
    assert.equal(await dreaminaDuration.getAttribute('max'),'10')
    await closeDuration(dreaminaDuration)
    await choose(video,'视频模型','即梦 · Seedance 2.0 VIP')
    assert.deepEqual(await values(video,'视频分辨率'),['720p','1080p','4k'])
    await choose(video,'视频画幅','9:16')
    await choose(video,'视频分辨率','4k')
    await choose(video,'生成模式','多参考')
    await choose(video,'视频模型','Vidu · Seedance 2.0')
    const automaticDuration=await openDuration(video)
    await automaticDuration.press('Home')
    assert.equal(await automaticDuration.getAttribute('aria-valuetext'),'自动')
    assert.equal((await readConfig(page,'video')).params.duration,-1)
    await closeDuration(automaticDuration)
    await choose(video,'视频模型','Vidu · HappyWan')
    await choose(video,'生成模式','首尾帧')
    await isBlocked(video,/重新选择/)
    assert.equal((await readConfig(page,'video')).modelKey,'qa-vidu::happywan')
    await choose(video,'视频模型','Vidu · Vidu Q4')
    assert.match(await video.innerText(),/只支持首帧/)
    await choose(video,'生成模式','多参考')
    await choose(video,'视频模型','即梦 · Seedance 2.0')
    await media(page,'video',[...Array(9).fill('image'),'video','audio','audio','audio'])
    await isBlocked(video,/最多 12 个/)
    await shot('03-input-limits')
    await media(page,'video',['image','video','audio'])
    assert.ok(await go(video).isEnabled())
    for(const [width,height] of [[1440,900],[1366,768],[1024,650]]){
      await arrange(page,width,height)
      const failures=await page.evaluate(()=>{
        const problems=[]
        for (const root of document.querySelectorAll('[data-node-type="image-gen"],[data-node-type="video"]')){
          const refs=root.querySelector('.connected-input-list')
          if(!refs||refs.offsetHeight!==36)problems.push('reference row')
          for(const button of root.querySelectorAll('.app-select-trigger,.node-standard-primary')){
            const {left,top,bottom,right,width,height}=button.getBoundingClientRect()
            const label=button.getAttribute('aria-label')||button.textContent
            const arrow=button.querySelector('.app-select-chevron')?.getBoundingClientRect()
            if(arrow&&arrow.x<left+width/2)problems.push(label+': arrow')
            for(const [x,y] of [[left+width/2,top+height/2],[left+6,top+6],[right-6,bottom-6]]) {
              if(!button.contains(document.elementFromPoint(x,y)))problems.push(label+': hit')
            }
          }
        }
        return problems
      })
      assert.deepEqual(failures,[],'真实点击几何 '+width)
      await values(video,'生成模式')
      await values(image,'图片模型')
      await shot('04-'+width)
    }
    const saved=await readConfig(page,'video')
    await page.waitForFunction(expected => (window.sessionStorage.getItem('canvas-studio.browser-demo.snapshot.v1') || '').includes(expected),saved.modelKey)
    await page.reload()
    await page.waitForSelector('.tl-canvas')
    await fixture(page)
    await field(video,'视频模型').waitFor()
    assert.deepEqual(await readConfig(page,'video'),saved,'保存重开')
    await arrange(page,1366,768)
    await media(page,'video',['image','image'])
    await choose(video,'生成模式','首尾帧')
    assert.ok(await go(video).isEnabled())
    await go(video).click()
    await page.waitForFunction(()=>window.__mediaQa.calls.some(c=>c.name==='videoSubmit'))
    const call=await page.evaluate(()=>window.__mediaQa.calls.find(c=>c.name==='videoSubmit').input)
    assert.deepEqual([call.mode,call.firstFrameMediaId,call.lastFrameMediaId],['first-last-frame','qa-image-0','qa-image-1'])
    await go(image).click()
    await page.waitForFunction(()=>window.__mediaQa.calls.some(c=>c.name==='imageGenerate'))
    const imageCall=await page.evaluate(()=>window.__mediaQa.calls.find(c=>c.name==='imageGenerate').input)
    assert.equal(imageCall.modelId,'4.7')
    assert.equal(imageCall.aspectRatio,'2:3')
    assert.deepEqual(imageCall.referenceMediaIds,['qa-image-0','qa-image-1'])
    assert.equal(await page.evaluate(()=>window.__mediaQa.calls.length),2)
    // Malformed existing settings stay visible and blocked until an explicit correction.
    const previousImage={providerKey:'old-vidu',modelKey:'old-vidu::'+image26,count:1,background:'transparent'}
    await setConfig(page,'image-gen',previousImage)
    await isBlocked(image,/透明背景/)
    assert.deepEqual(await readConfig(page,'image-gen'),previousImage)
    await image.getByRole('button',{name:'按当前模型调整'}).click()
    assert.ok(await go(image).isEnabled())
    assert.equal((await readConfig(page,'image-gen')).background,undefined)
    await choose(image,'图片格式','GIF')
    const previousVideo={modelKey:'old-vidu::happywan',mode:'reference',params:{duration:80}}
    await setConfig(page,'video',previousVideo)
    await isBlocked(video,/时长/)
    assert.deepEqual(await readConfig(page,'video'),previousVideo)
    await video.getByRole('button',{name:'按当前模型调整'}).click()
    assert.ok(await go(video).isEnabled())
    await media(page,'video',['audio'])
    const submitDuration=await openDuration(video)
    await submitDuration.press('End')
    await closeDuration(submitDuration)
    await go(video).click()
    await page.waitForFunction(()=>window.__mediaQa.calls.length===3)
    const happyCall=await page.evaluate(()=>window.__mediaQa.calls.at(-1).input)
    assert.deepEqual([happyCall.modelId,happyCall.mode,happyCall.params.duration,happyCall.referenceAudioMediaIds],['happywan','reference',45,['qa-audio-0']])
    assert.equal(happyCall.params.generateAudio,undefined)
    await go(image).click()
    await page.waitForFunction(()=>window.__mediaQa.calls.length===4)
    const gifCall=await page.evaluate(()=>window.__mediaQa.calls.at(-1).input)
    assert.deepEqual([gifCall.modelId,gifCall.outputFormat,gifCall.gifPreset,gifCall.aspectRatio,gifCall.resolution],[image26,'gif','896x896_9','1:1','1k'])
    assert.deepEqual(gifCall.referenceMediaIds,['qa-image-0','qa-image-1'])
    await page.evaluate(async ()=>{
      const {providers}=window.__mediaQa
      const {useGatewayStore}=await import('/src/stores/gateway.ts')
      useGatewayStore.setState({providers:providers.map(p=>({...p,models:p.models.map(m=>m.modality==='image'?{...m,operations:['image.generate']}:m)}))})
    })
    await isBlocked(image,/image.edit/)
    assert.equal(await page.evaluate(()=>window.__mediaQa.calls.length),4)
    await page.evaluate(async ()=>{
      const {useGatewayStore}=await import('/src/stores/gateway.ts')
      useGatewayStore.setState({providers:window.__mediaQa.providers})
      const {e}=window.__mediaQa
      e.deleteShapes([...e.getCurrentPageShapeIds()])
    })
    // Use the actual P图 workbench. Its controls share the generation format component.
    await addNode(page,'P图')
    await setConfig(page,'image-edit',{modelKey:'qa-vidu::'+image26,size:'auto',aspectRatio:'3:2',resolution:'4k',instruction:'把圆形移至中央'})
    await media(page,'image-edit',['image'])
    const edit=card('image-edit')
    await edit.getByRole('button',{name:'打开工作台'}).click()
    const desk=page.getByRole('dialog',{name:'P图工作台'})
    await desk.waitFor()
    assert.deepEqual(await values(desk,'P图格式'),['PNG','GIF'])
    await choose(desk,'P图格式','GIF')
    assert.equal(await field(desk,'选择画幅比例').count(),0)
    assert.equal(await field(desk,'选择分辨率').count(),0)
    await choose(desk,'P图 GIF 规格','640×640 · 16 帧')
    assert.equal((await readConfig(page,'image-edit')).gifPreset,'640x640_16')
    const title=desk.locator('.image-edit-model-row .app-select-trigger').first()
    assert.ok(await title.isVisible())
    assert.equal(await desk.locator('.image-edit-model-row').evaluate(el=>el.scrollWidth<=el.clientWidth),true)
    await shot('05-image-edit-gif')
    await choose(desk,'P图格式','PNG')
    const restored=await readConfig(page,'image-edit')
    assert.deepEqual([restored.aspectRatio,restored.resolution,restored.gifPreset],['3:2','4k',undefined])
    await title.click()
    assert.equal(await menu.getByRole('option',{name:'即梦 · 即梦 3.0',exact:true}).count(),0)
    await menu.getByRole('option',{name:'即梦 · 即梦 5.0Pro',exact:true}).click()
    assert.deepEqual(await values(desk,'选择分辨率'),['1.5k','2k','4k'])
    assert.equal(await field(desk,'P图格式').count(),0)
    await choose(desk,'选择分辨率','1.5k')
    assert.equal((await readConfig(page,'image-edit')).resolution,'1.5k')
    await page.keyboard.press('Escape')
    await desk.waitFor({state:'hidden'})
    assert.equal(await page.evaluate(()=>window.__mediaQa.calls.length),4)
    assert.deepEqual(errors,[])
    console.log(JSON.stringify({result:'passed',imageModels:17,referenceModels:refLabels.length,frameModels:frameLabels.length,clicks,viewports:3,mockSubmits:4,imageEdit:true,externalBlocked:external.length}))
  }catch(error){
    await page.screenshot({path:resolve(out,'failure.png')}).catch(()=>undefined)
    console.log('node snapshots',await page.locator('[data-node-type="image-gen"],[data-node-type="video"]').allInnerTexts().catch(()=>[]))
    console.log('diagnostics',errors)
    throw error
  }finally{
    await browser.close()
  }
}
main().catch(error=>{console.error(error); process.exitCode=1})
