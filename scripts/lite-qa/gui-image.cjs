'use strict'
// Native GUI test, using only a disposable loopback for model generation.
// No window.api writes, generation calls, editor injection or real provider
// requests. The exact relay settings test never invokes a probe/generation.
const assert=require('node:assert/strict')
const http=require('node:http')
const fs=require('node:fs')
const path=require('node:path')
const {assetPath,hash,pngSize}=require('./native-utils.cjs')
const {until}=require('./gateway.cjs')
const modelId='gpt-image-2.6'
const providerName='Lite GUI image fixture'
const exactName='Lite GUI exact relay fixture'
const exactURL='https://api.999555999.com/v1'
const prompt='A red circle on an empty white background. Local GUI acceptance fixture.'
const validationPrompt='A single blue dot on a white background.'
const fake='not-a-credential-local-fixture'
const png=fs.readFileSync(path.join(__dirname,'../../qa-fixtures/media/images/I-P.png'))
const relayModels=['gpt-image-2','gpt-image-2.5','gpt-image-2.5-flare','gpt-image-2.5-sunburst','gpt-image-2.6']
// Actual output ratios, not the two API request dimensions. A crop intention
// must round-trip through node persistence, without ever clicking the paid action.
const exactRatioCases=[
  {ratio:'1:1',size:'1024x1024',label:'1:1（原生）'},
  {ratio:'16:9',size:'1536x1024',label:'16:9（生成后裁剪）',crop:'16:9'},
  {ratio:'9:16',size:'1024x1024',label:'9:16（生成后裁剪）',crop:'9:16'},
  {ratio:'4:3',size:'1536x1024',label:'4:3（原生）'},
  {ratio:'3:4',size:'1024x1024',label:'3:4（生成后裁剪）',crop:'3:4'},
  {ratio:'21:9',size:'1536x1024',label:'21:9（生成后裁剪）',crop:'21:9'}
]
const exactRatioLabels=exactRatioCases.map(r=>r.label).sort()
function verifyExactRatioTrigger(text,item){
  const label=String(text).trim()
  const valid=item.crop?[item.label,item.ratio+' · 裁剪',item.ratio+'·裁剪']:[item.label,item.ratio]
  assert.ok(valid.includes(label),'exact relay ratio trigger must reflect choice and distinguish local crops: '+item.ratio)
}
function checkExactRelayRatioOnDisk(root,id,item,expectedModelId='gpt-image-2.5'){
  const file=JSON.parse(fs.readFileSync(path.join(root,'projects',id,'project.json'),'utf8'))
  assert.equal(file.meta.id,id)
  const shapes=Object.values(file.tldrawSnapshot?.store??{}).filter(r=>r.typeName==='shape'&&r.type==='node-card')
  const nodes=shapes.filter(s=>s.props.nodeType==='image-gen')
  assert.equal(nodes.length,1)
  assert.equal(shapes.filter(s=>s.props.nodeType==='image').length,0,'exact endpoint inspection must never generate an image')
  const stored=JSON.parse(nodes[0].props.config)
  assert.ok(typeof stored.modelKey==='string'&&stored.modelKey.endsWith('::'+expectedModelId),'exact relay model identity lost on save')
  assert.ok(typeof stored.providerKey==='string'&&stored.providerKey.trim(),'exact relay provider identity lost on save')
  assert.equal(stored.providerKey,stored.modelKey.slice(0,-('::'+expectedModelId).length),'exact relay model/provider identities disagree on save')
  assert.equal(stored.aspectRatio,item.ratio)
  assert.equal(stored.size,item.size)
  if(item.crop)assert.equal(stored.localCropAspectRatio,item.crop,'missing explicit local crop intent')
  else assert.equal(Object.hasOwn(stored,'localCropAspectRatio'),false,'old local crop intent survived selecting a native ratio')
  for(const field of ['resolution','background','seed','outputFormat','gifPreset'])
    assert.equal(Object.hasOwn(stored,field),false,'unsupported exact relay parameter retained: '+field)
  return {ratio:item.ratio,requestedSize:item.size,localCrop:item.crop??null}
}


async function startGuiImageFixture(){
  const counts={discovery:0,validation:0,generation:0,unexpected:0,badAuth:0,invalidWire:0}
  const srv=http.createServer((req,res)=>{
    const send=(code,data)=>res.writeHead(code,{'content-type':'application/json'}).end(JSON.stringify(data))
    if(req.headers.authorization!=='Bearer '+fake){counts.badAuth++;return send(401,{error:{message:'local fixture authentication failed'}})}
    if(req.method==='GET'&&req.url==='/v1/models'){
      counts.discovery++
      return send(200,{object:'list',data:[{id:modelId,object:'model'}]})
    }
    if(req.method!=='POST'||req.url!=='/v1/images/generations'){
      counts.unexpected++
      return send(422,{error:{message:'image-only fixture rejects other routes'}})
    }
    const chunks=[];let length=0
    req.on('data',chunk=>{length+=chunk.length;if(length>65536){counts.invalidWire++;req.destroy();return}chunks.push(chunk)})
    req.on('end',()=>{
      try{
        const body=JSON.parse(Buffer.concat(chunks).toString('utf8'))
        assert.equal(body.model,modelId);assert.equal(body.n,1)
        assert.ok(!body.image&&!body.mask&&!body.reference_images,'only text-to-image is expected')
        if(body.prompt===validationPrompt){
          assert.deepEqual(body,{model:modelId,prompt:validationPrompt,n:1})
          counts.validation++
        }else{
          assert.equal(body.prompt,prompt);assert.equal(body.size,'1024x1024')
          assert.equal(counts.validation,1,'formal generation must follow a successful local validation')
          counts.generation++
        }
        send(200,{created:1,data:[{b64_json:png.toString('base64')}]})
      }catch{counts.invalidWire++;send(422,{error:{message:'unexpected image generation payload'}})}
    })
  })
  await new Promise((resolve,reject)=>{srv.once('error',reject);srv.listen(0,'127.0.0.1',resolve)})
  return {baseURL:'http://127.0.0.1:'+srv.address().port+'/v1',state:()=>({...counts}),
    close:async()=>new Promise(resolve=>{srv.close(resolve);srv.closeAllConnections()})}
}
function assertWire(fixture){
  const s=fixture.state()
  assert.deepEqual(s,{discovery:1,validation:1,generation:1,unexpected:0,badAuth:0,invalidWire:0},'GUI must use exactly one validation and one formal authenticated image request, no text/other route')
  return s
}
function trigger(scope,label){return scope.locator('.app-select-trigger[aria-label="'+label+'"]')}
async function pick(page,scope,label,choice,beforeChoose){
  // AppSelect is Radix's body-portal listbox, not a native select.
  await trigger(scope,label).click()
  const menu=page.locator('.app-select-content')
  await menu.waitFor()
  const choices=await menu.getByRole('option',{disabled:false}).allTextContents()
  assert.ok(choices.includes(choice),'requested GUI option absent: '+label)
  if(beforeChoose)await beforeChoose(choices,menu)
  await menu.getByRole('option',{name:choice,exact:true}).click()
  await menu.waitFor({state:'detached'})
  return choices
}
async function settings(page){
  await page.getByRole('button',{name:'模型设置',exact:true}).click()
  const modal=page.getByRole('dialog',{name:'模型供应商',exact:true})
  await modal.waitFor()
  return modal
}
function providerButton(modal,name){
  return modal.locator('.gw-provider-list').getByRole('button',{name:new RegExp('^'+name+'(?: |$)')})
}
async function newProvider(modal,name,baseURL){
  await modal.getByRole('button',{name:'新建',exact:true}).click()
  await modal.getByRole('button',{name:/^OpenAI 兼容端点（/u}).click()
  await modal.getByLabel('名称',{exact:true}).fill(name)
  await modal.getByLabel('Base URL',{exact:true}).fill(baseURL)
}
async function closeSettings(page,modal){
  await page.keyboard.press('Escape')
  await modal.waitFor({state:'hidden'})
}
async function assertSavedProvider(page,modal,name,baseURL,exact,expectedModelId=modelId){
  const provider=providerButton(modal,name)
  await provider.waitFor()
  await provider.click()
  assert.equal(await modal.getByLabel('Base URL',{exact:true}).inputValue(),baseURL)
  const legacy=trigger(modal,'模型类别（第 1 行）')
  if(await legacy.count()){
    assert.equal(await modal.locator('.gw-model-row').count(),1)
    assert.equal(await legacy.innerText(),'图片')
    if(exact){
      assert.ok(await legacy.isDisabled())
      assert.equal(await trigger(modal,'模型 ID（第 1 行）').innerText(),expectedModelId)
    }else{
      assert.equal(await modal.getByLabel('模型 ID（第 1 行）',{exact:true}).inputValue(),modelId)
    }
  }else{
    // Verified migrated connections use the integrated catalog editor.
    const row=modal.locator('.gw-provider-model,.gw-model-card')
    await row.first().waitFor()
    assert.equal(await row.count(),1)
    const text=await row.innerText()
    assert.ok(text.includes(expectedModelId)&&text.includes('图片模型')&&!text.includes('文本模型'),'catalog readback lost image-only category')
  }
  assert.equal(await modal.getByLabel('API Key',{exact:true}).inputValue(),'','stored key must not be echoed into editing input')
}
async function configureExactRelayViaGui(page,evidence,home,extent,dataRoot){
  // No external request is intentionally issued. Legacy/canonical save paths
  // are local DB + secure storage. Detect unexpected renderer requests too.
  let rendererRequests=0
  const observe=req=>{try{if(new URL(req.url()).hostname==='api.999555999.com')rendererRequests++}catch{}}
  page.on('request',observe)
  try{
    let modal=await settings(page)
    await newProvider(modal,exactName,exactURL)
    const model=trigger(modal,'模型 ID（第 1 行）')
    await model.waitFor()
    assert.equal(await model.innerText(),modelId,'exact image relay must default to 2.6')
    const exactModelId='gpt-image-2.5'
    const choices=await pick(page,modal,'模型 ID（第 1 行）',exactModelId,async (items,menu)=>{
      assert.deepEqual(await menu.getByRole('option',{disabled:true}).allTextContents(),['选择文生图模型'],'only the placeholder may be disabled')
      assert.deepEqual(items.slice().sort(),relayModels.slice().sort(),'exact relay must offer only its five image models')
      await evidence('04-exact-relay-model-list') // before entering any dummy token
    })
    const category=trigger(modal,'模型类别（第 1 行）')
    assert.equal(await category.innerText(),'图片');assert.ok(await category.isDisabled())
    assert.equal(await modal.getByRole('button',{name:'测试并拉取模型',exact:true}).count(),0)
    await modal.getByLabel('API Key',{exact:true}).fill(fake)
    await modal.getByRole('button',{name:'保存',exact:true}).click()
    await providerButton(modal,exactName).waitFor()
    await closeSettings(page,modal)
    modal=await settings(page)
    await assertSavedProvider(page,modal,exactName,exactURL,true,exactModelId)
    assert.equal(await modal.getByRole('button',{name:'测试并拉取模型',exact:true}).count(),0)
    // Exercise exact-endpoint legacy model selection in the actual packaged
    // canvas, without invoking the paid route (even with a dummy key).
    await closeSettings(page,modal)
    await page.getByRole('button',{name:'新建项目',exact:true}).click()
    const projectName='QA exact relay UI only'
    await page.getByPlaceholder('给这个项目起个名字').fill(projectName)
    await page.getByRole('button',{name:'创建项目',exact:true}).click()
    const projectId=await extent()
    const palette=page.getByRole('button',{name:'展开图片创作节点',exact:true})
    await palette.focus()
    if(await palette.getAttribute('aria-expanded')!=='true')await palette.click()
    await page.getByRole('button',{name:'添加生图节点',exact:true}).press('Enter')
    const card=generator(page)
    await card.waitFor()
    // Only one connection/model exists in this fresh profile. It is the
    // visible implicit default, and selecting the same Radix item may not
    // fire onChange. The subsequent explicit ratio edit must pin the model
    // itself, without relying on a supplier/model switch or a paid click.
    assert.equal(await trigger(card,'选择供应商').innerText(),exactName,'expected sole implicit supplier')
    assert.equal(await trigger(card,'图片模型').innerText(),exactModelId,'expected sole implicit model')
    await pick(page,card,'选择供应商',exactName)
    await pick(page,card,'图片模型',exactName+' · '+exactModelId)
    assert.equal(await trigger(card,'图片模型').innerText(),exactModelId)
    const first=exactRatioCases.find(r=>r.ratio==='4:3')
    const ratios=await pick(page,card,'图片画幅',first.label,async values=>{
      assert.deepEqual(values.slice().sort(),exactRatioLabels)
      await evidence('04b-exact-relay-node-ratios')
    })
    verifyExactRatioTrigger(await trigger(card,'图片画幅').innerText(),first)
    assert.equal(await card.getByRole('button',{name:'生成图片',exact:true}).isDisabled(),true,'empty prompt must not run')
    // Nonempty prompt => the normal manual action is available. Deliberately
    // do not click it: this endpoint is real, even with a dummy credential.
    const editor=card.getByPlaceholder('描述要生成的画面…',{exact:true})
    await editor.fill('Exact relay aspect ratio local acceptance fixture')
    await editor.blur()
    const ratioReadback=[]
    // Test every ratio through the exact GUI option. Return from actual home and
    // reopen each persisted project (no IPC writes or injected editor state).
    // Ending with square also proves stale crop intent is cleared on native selection.
    const sequence=[first,...exactRatioCases.filter(r=>r!==first&&r.ratio!=='1:1'),exactRatioCases[0]]
    for(const item of sequence){
      await pick(page,card,'图片画幅',item.label,values=>assert.deepEqual(values.slice().sort(),exactRatioLabels))
      await until(async()=>{try{verifyExactRatioTrigger(await trigger(card,'图片画幅').innerText(),item);return true}catch{return false}},'exact relay ratio reflected after GUI selection')
      await until(async()=>await card.getByRole('button',{name:'生成图片',exact:true}).isEnabled(),'supported exact relay ratio remains runnable')
      await home(page)
      const receipt=checkExactRelayRatioOnDisk(dataRoot,projectId,item,exactModelId)
      await page.getByRole('button',{name:'打开项目 '+projectName,exact:true}).click()
      await extent(projectId)
      await card.waitFor()
      assert.equal(await trigger(card,'选择供应商').innerText(),exactName,'reopened exact relay supplier changed')
      assert.equal(await trigger(card,'图片模型').innerText(),exactModelId,'reopened exact relay model changed')
      verifyExactRatioTrigger(await trigger(card,'图片画幅').innerText(),item)
      assert.equal(await card.getByPlaceholder('描述要生成的画面…',{exact:true}).inputValue(),'Exact relay aspect ratio local acceptance fixture')
      await until(async()=>await card.getByRole('button',{name:'生成图片',exact:true}).isEnabled(),'reopened exact relay ratio remains runnable')
      ratioReadback.push({...receipt,savedAndReopened:true})
    }
    await evidence('04c-exact-relay-ratios-reopened')
    await home(page)
    modal=await settings(page)
    await assertSavedProvider(page,modal,exactName,exactURL,true,exactModelId)
    // Dispose ONLY the test-created dummy connection, using the GUI, so no
    // later test can accidentally select it and contact the real hostname.
    await modal.getByRole('button',{name:'删除供应商',exact:true}).click()
    const confirm=page.getByRole('dialog',{name:/删除(?:供应商|连接)「Lite GUI exact relay fixture」/})
    await confirm.getByRole('button',{name:/^删除(?:连接)?$/}).click()
    await confirm.waitFor({state:'hidden'})
    await providerButton(modal,exactName).waitFor({state:'detached'})
    await closeSettings(page,modal)
    assert.equal(rendererRequests,0,'exact configuration attempted a renderer network request')
    return {configuredViaGui:true,modelId:exactModelId,defaultModelId:modelId,guiNodeRatios:exactRatioCases.map(r=>r.ratio).sort(),guiRatioOptions:ratios.sort(),ratioReadback,allowedModels:choices.sort(),savedAndReopened:true,removedDummyConnection:true,rendererRequests,networkProbeInvoked:false,generationInvoked:false,screenshot:'04-exact-relay-model-list.png'}
  }finally{page.off('request',observe)}
}
async function configureGuiImageProvider(page,fixture,evidence){
  let modal=await settings(page)
  await newProvider(modal,providerName,fixture.baseURL)
  const rows=modal.locator('.gw-model-row')
  // Presets are suggestions, never include a text model on the image-only
  // fixture. Demonstrate real deletion, manual add and category selection.
  for(let n=0;n<10&&await rows.count();n++)
    await rows.first().getByRole('button',{name:/^删除模型 /}).click()
  assert.equal(await rows.count(),0,'template suggestions did not clear')
  await modal.getByRole('button',{name:'添加',exact:true}).click()
  await modal.getByLabel('模型 ID（第 1 行）',{exact:true}).fill(modelId)
  const categories=await pick(page,modal,'模型类别（第 1 行）','图片',async choices=>{
    assert.ok(choices.includes('文本'),'ordinary OpenAI-compatible connection lost text support')
    assert.deepEqual(choices.slice().sort(),['图片','文本'].sort())
    await evidence('05-gui-image-model-category') // no token entered yet
  })
  assert.equal(await trigger(modal,'模型类别（第 1 行）').innerText(),'图片')
  // Use the actual discovery picker for the one saved model.
  await rows.first().getByRole('button',{name:/^删除模型 /}).click()
  await modal.getByLabel('API Key',{exact:true}).fill(fake)
  await modal.getByRole('button',{name:'测试并拉取模型',exact:true}).click()
  const picker=page.getByRole('dialog',{name:'选择要添加的模型',exact:true})
  await picker.waitFor()
  await picker.getByRole('checkbox',{name:modelId,exact:true}).check()
  await picker.getByRole('button',{name:'添加所选（1）',exact:true}).click()
  await picker.waitFor({state:'hidden'})
  assert.equal(await rows.count(),1)
  assert.equal(await modal.getByLabel('模型 ID（第 1 行）',{exact:true}).inputValue(),modelId)
  assert.equal(await trigger(modal,'模型类别（第 1 行）').innerText(),'图片','image discovery must not default to text')
  await pick(page,modal,'模型类别（第 1 行）','图片')
  await modal.getByRole('button',{name:'保存',exact:true}).click()
  await providerButton(modal,providerName).waitFor()
  await closeSettings(page,modal)
  modal=await settings(page)
  await assertSavedProvider(page,modal,providerName,fixture.baseURL,false)
  assert.deepEqual(fixture.state(),{discovery:1,validation:0,generation:0,unexpected:0,badAuth:0,invalidWire:0})
  // Legacy saving is not necessarily a capability proof. Open the ordinary
  // model catalogue, inspect the real connection and explicitly validate
  // exactly one local model. Never confirm validation on the exact real URL.
  await modal.getByRole('button',{name:'模型管理与验证',exact:true}).click()
  await modal.waitFor({state:'hidden'})
  const catalog=page.getByRole('dialog',{name:'模型管理',exact:true})
  await catalog.waitFor()
  const connection=catalog.locator('.gw-connections button.gw-item').filter({
    has:page.getByText(providerName,{exact:true})
  })
  await connection.click()
  assert.equal(await catalog.getByLabel('连接名称',{exact:true}).inputValue(),providerName)
  assert.match(fixture.baseURL,/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  assert.equal(await catalog.getByLabel('API 地址',{exact:true}).inputValue(),fixture.baseURL)
  assert.equal(await catalog.getByLabel('API Key',{exact:true}).inputValue(),'')
  const model=catalog.locator('.gw-model-card').filter({has:page.locator('strong[title="'+modelId+'"]')})
  await model.waitFor()
  assert.match(await model.locator('.gw-model-card-meta').first().innerText(),/图片模型/)
  await model.getByText('普通能力：待验证',{exact:true}).waitFor()
  assert.equal(await model.getByRole('button',{name:'验证 Agent 工具调用 '+modelId,exact:true}).count(),0)
  await model.getByRole('button',{name:'验证模型 '+modelId,exact:true}).click()
  const confirm=page.getByRole('dialog',{name:'验证模型「'+modelId+'」',exact:true})
  await confirm.waitFor()
  assert.match(await confirm.innerText(),/image\.generate/)
  assert.doesNotMatch(await confirm.innerText(),/text\.generate|image\.edit/)
  await confirm.getByRole('button',{name:'开始验证',exact:true}).click()
  await confirm.waitFor({state:'hidden'})
  await model.locator('.gw-status-verified').filter({hasText:'普通能力：已验证'}).waitFor({timeout:45000})
  assert.deepEqual(fixture.state(),{discovery:1,validation:1,generation:0,unexpected:0,badAuth:0,invalidWire:0},'GUI validation did not produce exactly one valid image wire')
  await evidence('05b-local-image-model-verified')
  await closeSettings(page,catalog)
  return {modelId,manualImageCategory:true,discoveredImageCategory:true,savedAndReopenedViaGui:true,validationViaGui:true,validationRequests:1,discoveryRequests:1,manualCategories:categories.sort(),screenshots:['05-gui-image-model-category.png','05b-local-image-model-verified.png']}
}
const generator=page=>page.locator('.node-card[data-node-type="image-gen"]')
async function verifyImagePreview(page){
  const [w,h]=pngSize(png)
  // ImageBody uses an aspect-preserving thumbnail URL. The visible preview
  // need not have full intrinsic dimensions; exact original bytes are checked
  // against the persisted artifact separately.
  await page.waitForFunction(({w,h})=>{
    const cards=document.querySelectorAll('.node-card[data-node-type="image"]')
    if(cards.length!==1)return false
    const image=cards[0].querySelector('.node-media img')
    return Boolean(image?.complete&&image.naturalHeight>0&&image.naturalWidth>0&&Math.abs(image.naturalWidth/image.naturalHeight-w/h)<.025)
  },{w,h},{timeout:30000})
  return {fixturePixels:[w,h],previewLoaded:true}
}
async function generateViaGui(page,fixture,evidence){
  const imagePalette=page.getByRole('button',{name:'展开图片创作节点',exact:true})
  await imagePalette.focus()
  if(await imagePalette.getAttribute('aria-expanded')!=='true') await imagePalette.click()
  await page.getByRole('button',{name:'添加生图节点',exact:true}).press('Enter')
  const card=generator(page);await card.waitFor()
  await pick(page,card,'选择供应商',providerName)
  await pick(page,card,'图片模型',providerName+' · '+modelId)
  await pick(page,card,'生成图片数量','1 张')
  await pick(page,card,'图片画幅','1:1')
  await card.getByPlaceholder('描述要生成的画面…',{exact:true}).fill(prompt)
  const generate=card.getByRole('button',{name:'生成图片',exact:true})
  assert.equal(await trigger(card,'选择供应商').innerText(),providerName)
  assert.equal(await trigger(card,'图片模型').innerText(),modelId)
  await generate.click()
  await until(()=>fixture.state().generation===1,'actual image request from GUI',30000)
  const preview=await verifyImagePreview(page)
  await until(async()=>await generate.isEnabled(),'image node completes real execution')
  await evidence('06-gui-image-generated')
  return {...preview,wire:assertWire(fixture),generatedFromGui:true,screenshot:'06-gui-image-generated.png'}
}
function checkGuiImageProject(root,id){
  const file=JSON.parse(fs.readFileSync(path.join(root,'projects',id,'project.json'),'utf8'))
  assert.equal(file.meta.id,id)
  const shapes=Object.values(file.tldrawSnapshot?.store??{}).filter(r=>r.typeName==='shape'&&r.type==='node-card')
  const gen=shapes.filter(s=>s.props.nodeType==='image-gen'),images=shapes.filter(s=>s.props.nodeType==='image')
  assert.equal(gen.length,1);assert.equal(images.length,1)
  assert.equal(gen[0].props.text,prompt)
  const config=JSON.parse(gen[0].props.config)
  assert.ok(config.modelKey?.endsWith('::'+modelId),'selected GUI model did not persist')
  assert.equal(config.providerKey,config.modelKey.slice(0,-('::'+modelId).length))
  assert.equal(config.count,1);assert.equal(config.aspectRatio,'1:1')
  const image=images[0].props
  assert.ok(image.mediaId)
  assert.equal(hash(fs.readFileSync(assetPath(root,id,{path:image.mediaPath}))),hash(png),'GUI generated PNG was not persisted byte-for-byte')
  const out=JSON.parse(gen[0].meta.nodeResult)
  assert.ok(out.results?.some(r=>r.mediaId===image.mediaId&&r.mediaPath===image.mediaPath),'result and image node do not refer to the same actual PNG')
  return {modelPersisted:true,pngBytes:png.length,artifactMatchesResult:true,pngSha256:hash(png)}
}
async function verifyGuiImageReopened(page,fixture,root,id,evidence){
  const card=generator(page);await card.waitFor()
  await trigger(card,'选择供应商').waitFor()
  assert.equal(await trigger(card,'选择供应商').innerText(),providerName)
  assert.equal(await trigger(card,'图片模型').innerText(),modelId)
  assert.equal(await card.getByPlaceholder('描述要生成的画面…',{exact:true}).inputValue(),prompt)
  const preview=await verifyImagePreview(page)
  await evidence('07-gui-image-reopened')
  return {...checkGuiImageProject(root,id),...preview,wire:assertWire(fixture),reopenedAfterColdProcess:true,screenshot:'07-gui-image-reopened.png'}
}
module.exports={startGuiImageFixture,configureExactRelayViaGui,configureGuiImageProvider,generateViaGui,verifyGuiImageReopened,checkGuiImageProject,checkExactRelayRatioOnDisk,verifyExactRatioTrigger,exactRatioCases,assertWire,modelId,providerName,prompt,validationPrompt}
