'use strict'
// Only synthetic credentials and loopback routes, in the genuine extracted
// application. Model registration, explicit validation and node generation
// use visible GUI controls. No renderer bridge writes or real vendor calls.
const assert=require('node:assert/strict')
const http=require('node:http')
const fs=require('node:fs')
const path=require('node:path')
const {api,assetPath,hash}=require('./native-utils.cjs')
const {until}=require('./gateway.cjs')
const videoId='doubao-seedance-2-6-261215'
const speechId='seed-audio-1.0'
const videoName='Lite video local fixture'
const speechName='Lite speech local fixture'
const videoPrompt='A still blue geometric shape. Local video GUI acceptance only.'
const speechPrompt='本地语音验收。'
const videoValidationPrompt='A stationary plain blue screen.'
const speechValidationPrompt='验证'
const fakeVideo='not-a-credential-local-video-fixture'
const fakeSpeech='not-a-credential-local-speech-fixture'
const validTask='qa-video-validator'
const formalTask='qa-video-formal'
const taskPath='/v1/contents/generations/tasks'
const speechPath='/api/v3/tts/create'
const downloadPath='/fixture/video.mp4'
const sampleVideoPath=path.join(__dirname,'../../qa-fixtures/media/video/V-SILENT.mp4')
const sampleSpeechPath=path.join(__dirname,'../../test/assets/speech-sample.wav')
const blankCounts=()=>({videoValidation:0,videoGeneration:0,videoPoll:0,videoDownload:0,speechValidation:0,speechGeneration:0,unexpected:0,badAuth:0,invalidWire:0})
function assertSeedanceBody(body,formal) {
  assert.equal(body.model,videoId)
  assert.deepEqual(body.content,[{type:'text',text:formal?videoPrompt:videoValidationPrompt}])
  assert.equal(body.ratio,'16:9')
  assert.equal(typeof body.duration,'number')
  assert.ok(body.duration>=4&&body.duration<=30)
  assert.ok(['480p','720p','1080p'].includes(body.resolution))
  assert.equal(body.generate_audio,false)
  if(formal){assert.equal(body.duration,10);assert.equal(body.resolution,'720p')}
}
function assertSpeechBody(body,formal) {
  assert.equal(body.model,speechId)
  assert.equal(body.text_prompt,formal?speechPrompt:speechValidationPrompt)
  assert.equal(body.audio_config?.format,'wav')
  assert.ok(!body.references,'unexpected speaker sample upload')
}
async function startGuiMediaProviderFixture(videoBytes=fs.readFileSync(sampleVideoPath),speechBytes=fs.readFileSync(sampleSpeechPath)) {
  const counts=blankCounts()
  let origin
  const srv=http.createServer((req,res)=>{
    const send=(code,data)=>res.writeHead(code,{'content-type':'application/json'}).end(JSON.stringify(data))
    const rejectAuth=()=>{counts.badAuth++;return send(401,{error:{message:'fixture authentication failure'}})}
    if(req.method==='GET'&&req.url===downloadPath){
      // A signed/public media download must not receive the model's credentials.
      if(req.headers.authorization||req.headers['x-api-key'])return rejectAuth()
      if(counts.videoPoll!==1||counts.videoDownload!==0){counts.invalidWire++;return send(409,{error:{message:'duplicate or premature download'}})}
      counts.videoDownload++
      return res.writeHead(200,{'content-type':'video/mp4','content-length':videoBytes.length}).end(videoBytes)
    }
    if(req.method==='GET'&&req.url===taskPath+'/'+formalTask){
      if(req.headers.authorization!=='Bearer '+fakeVideo)return rejectAuth()
      if(counts.videoGeneration!==1||counts.videoPoll!==0){counts.invalidWire++;return send(409,{error:{message:'invalid formal polling'}})}
      counts.videoPoll++
      return send(200,{id:formalTask,status:'succeeded',content:{video_url:origin+downloadPath}})
    }
    const videoRoute=req.method==='POST'&&req.url===taskPath
    const speechRoute=req.method==='POST'&&req.url===speechPath
    if(!videoRoute&&!speechRoute){counts.unexpected++;return send(422,{error:{message:'fixture permits only video tasks and native WAV synthesis'}})}
    if(videoRoute&&req.headers.authorization!=='Bearer '+fakeVideo)return rejectAuth()
    if(speechRoute&&(req.headers['x-api-key']!==fakeSpeech||!req.headers['x-api-request-id']||req.headers.authorization))return rejectAuth()
    const chunks=[];let len=0
    req.on('data',chunk=>{len+=chunk.length;if(len>131072){counts.invalidWire++;req.destroy();return}chunks.push(chunk)})
    req.on('end',()=>{
      try{
        const body=JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if(videoRoute){
          const formal=body.content?.[0]?.text===videoPrompt
          assertSeedanceBody(body,formal)
          if(formal){assert.equal(counts.videoValidation,1);assert.equal(counts.videoGeneration,0);counts.videoGeneration++}
          else{assert.equal(counts.videoValidation,0);assert.equal(counts.videoGeneration,0);counts.videoValidation++}
          return send(200,{id:formal?formalTask:validTask,status:'queued'})
        }
        const formal=body.text_prompt===speechPrompt
        assertSpeechBody(body,formal)
        if(formal){assert.equal(counts.speechValidation,1);assert.equal(counts.speechGeneration,0);counts.speechGeneration++}
        else{assert.equal(counts.speechValidation,0);assert.equal(counts.speechGeneration,0);counts.speechValidation++}
        return send(200,{code:0,audio:speechBytes.toString('base64')})
      }catch{counts.invalidWire++;return send(422,{error:{message:'unexpected media wire payload'}})}
    })
  })
  await new Promise((resolve,reject)=>{srv.once('error',reject);srv.listen(0,'127.0.0.1',resolve)})
  origin='http://127.0.0.1:'+srv.address().port
  return {origin,videoBase:origin+'/v1',speechBase:origin,
    videoSha:hash(videoBytes),speechSha:hash(speechBytes),state:()=>({...counts}),
    close:async()=>new Promise(resolve=>{srv.close(resolve);srv.closeAllConnections()})}
}
function assertConfiguredWire(fixture) {
  assert.deepEqual(fixture.state(),{...blankCounts(),videoValidation:1,speechValidation:1},'exactly one validation per operation and no generation before user action')
}
function assertGeneratedWire(fixture) {
  const state=fixture.state()
  assert.deepEqual(state,{...blankCounts(),videoValidation:1,videoGeneration:1,videoPoll:1,videoDownload:1,speechValidation:1,speechGeneration:1},'each operation must have one validation and one formal generation; no extra traffic')
  return state
}
async function pickTrigger(page,trigger,choice) {
  await trigger.click()
  const menu=page.locator('.app-select-content')
  await menu.waitFor()
  const values=await menu.getByRole('option').allTextContents()
  assert.ok(values.includes(choice),'GUI model/parameter option missing: '+choice)
  await menu.getByRole('option',{name:choice,exact:true}).click()
  await menu.waitFor({state:'detached'})
}
const select=(scope,label)=>scope.locator('.app-select-trigger[aria-label='+JSON.stringify(label)+']')
function labeledSelect(page,scope,label) {
  return scope.locator('label').filter({has:page.getByText(label,{exact:true})}).locator('.app-select-trigger')
}
async function catalogConnection(page,catalog,{name,protocol,url,key,modelId,category,operation}) {
  await catalog.getByRole('button',{name:'+ 添加连接',exact:true}).click()
  await catalog.getByLabel('连接名称',{exact:true}).fill(name)
  await pickTrigger(page,labeledSelect(page,catalog,'服务商类型'),protocol)
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+(?:\/v1)?$/)
  await catalog.getByLabel('API 地址',{exact:true}).fill(url)
  await catalog.getByLabel('API Key',{exact:true}).fill(key)
  await catalog.getByRole('button',{name:'保存连接',exact:true}).click()
  const conn=catalog.locator('.gw-connections button.gw-item').filter({has:page.getByText(name,{exact:true})})
  await conn.waitFor()
  await until(async()=>await catalog.getByLabel('API Key',{exact:true}).inputValue()===''&&await catalog.getByLabel('模型 ID',{exact:true}).isEnabled(),'saved model connection draft reset')
  assert.equal(await catalog.getByLabel('API 地址',{exact:true}).inputValue(),url)
  await catalog.getByLabel('模型 ID',{exact:true}).fill(modelId)
  await pickTrigger(page,labeledSelect(page,catalog,'模型分类'),category)
  await catalog.getByRole('button',{name:'添加模型',exact:true}).click()
  const model=catalog.locator('.gw-model-card').filter({has:page.locator('strong[title='+JSON.stringify(modelId)+']')})
  await model.waitFor()
  assert.match(await model.locator('.gw-model-card-meta').first().innerText(),new RegExp(category))
  await model.getByText('普通能力：待验证',{exact:true}).waitFor()
  // The image-only credential remains untouched; only the specific AV operation
  // on our loopback account is ever confirmed.
  assert.equal(await model.getByRole('button',{name:'验证 Agent 工具调用 '+modelId,exact:true}).count(),0)
  await model.getByRole('button',{name:'验证模型 '+modelId,exact:true}).click()
  const confirm=page.getByRole('dialog',{name:'验证模型「'+modelId+'」',exact:true})
  await confirm.waitFor()
  const text=await confirm.innerText()
  assert.ok(text.includes(operation),'wrong validation operation in real confirmation')
  assert.doesNotMatch(text,/text\.generate|image\.generate|image\.edit|voice\.clone|voice\.design/)
  await confirm.getByRole('button',{name:'开始验证',exact:true}).click()
  await confirm.waitFor({state:'hidden'})
  await model.locator('.gw-status-verified').filter({hasText:'普通能力：已验证'}).waitFor({timeout:45000})
  return {name,modelId,category,operation}
}
async function configureGuiMediaProviders(page,fixture,evidence) {
  await page.getByRole('button',{name:'模型设置',exact:true}).click()
  const settings=page.getByRole('dialog',{name:'模型供应商',exact:true})
  await settings.waitFor()
  await settings.getByRole('button',{name:'模型管理与验证',exact:true}).click()
  await settings.waitFor({state:'hidden'})
  const catalog=page.getByRole('dialog',{name:'模型管理',exact:true})
  await catalog.waitFor()
  await catalogConnection(page,catalog,{name:videoName,protocol:'Seedance（火山方舟）',url:fixture.videoBase,
    key:fakeVideo,modelId:videoId,category:'视频模型',operation:'video.generate'})
  assert.equal(fixture.state().videoValidation,1);assert.equal(fixture.state().videoGeneration,0)
  await evidence('17-gui-video-model-verified')
  await catalogConnection(page,catalog,{name:speechName,protocol:'火山引擎 / 豆包',url:fixture.speechBase,
    key:fakeSpeech,modelId:speechId,category:'语音合成',operation:'speech.synthesize'})
  assertConfiguredWire(fixture)
  await evidence('18-gui-speech-model-verified')
  await page.keyboard.press('Escape');await catalog.waitFor({state:'hidden'})
  return {verifiedVideo:true,verifiedSpeech:true,ordinaryCapabilityOnly:true,validationCalls:2}
}
const cards=(page,type)=>page.locator('.node-card-wrap').filter({has:page.locator('.node-card[data-node-type="'+type+'"]')})
const card=(page,id)=>page.locator('.node-card-wrap[data-node-id='+JSON.stringify(id)+']')
async function fit(page) {await page.getByRole('button',{name:'定位画布内容',exact:true}).click();await page.waitForTimeout(320)}
async function create(page,label,type) {
  assert.equal(await cards(page,type).count(),0,'generation project should start with no duplicate node')
  const categories=page.locator('.node-palette .palette-category-item')
  await categories.first().waitFor()
  let found=false
  for(const cat of await categories.all()){
    if(await cat.getAttribute('aria-expanded')!=='true')await cat.click()
    const action=page.locator('.palette-node-flyout').getByRole('button',{name:'添加'+label+'节点',exact:true})
    if(await action.count()===1){await action.press('Enter');found=true;break}
  }
  assert.ok(found,'missing GUI node '+label)
  await cards(page,type).waitFor()
  const id=await cards(page,type).getAttribute('data-node-id')
  assert.ok(id?.startsWith('shape:'))
  await fit(page)
  return id
}
async function durationTenSeconds(page,node) {
  await node.getByRole('button',{name:'设置视频时长',exact:true}).click()
  const slider=page.getByRole('slider',{name:'视频时长',exact:true})
  await slider.waitFor()
  await slider.focus();await slider.press('Home')
  for(let i=0;i<33&&await slider.getAttribute('aria-valuetext')!=='10 秒';i++)await slider.press('ArrowRight')
  assert.equal(await slider.getAttribute('aria-valuetext'),'10 秒','GUI video duration control did not reach requested duration')
  await page.keyboard.press('Escape')
}
async function newAsset(page,id,prior,kind,timeout) {
  let a
  await until(async()=>{
    const all=(await api(page,'listMedia',id)).filter(item=>item.kind===kind&&!prior.has(item.id))
    assert.ok(all.length<=1,'duplicate generated '+kind+' asset')
    a=all[0];return !!a
  },'new GUI '+kind+' result',timeout)
  return a
}
async function readyPreview(page,type,tag) {
  const el=cards(page,type).locator(tag)
  await el.first().waitFor({state:'attached'})
  await until(()=>el.evaluateAll(els=>els.some(v=>v.readyState>=1&&Number.isFinite(v.duration)&&v.duration>0)),
    'loaded '+type+' preview from generated file',45000)
}
async function runGuiMediaProviders(page,id,root,fixture,evidence) {
  assertConfiguredWire(fixture)
  let prior=new Set((await api(page,'listMedia',id)).map(a=>a.id))
  const videoNode=await create(page,'视频生成','video')
  const video=card(page,videoNode)
  await pickTrigger(page,select(video,'生成模式'),'多参考')
  await pickTrigger(page,select(video,'视频模型'),videoName+' · '+videoId)
  await pickTrigger(page,select(video,'视频画幅'),'16:9')
  await pickTrigger(page,select(video,'视频分辨率'),'720p')
  await durationTenSeconds(page,video)
  await video.getByRole('checkbox',{name:'生成同步音频',exact:true}).uncheck()
  await video.getByPlaceholder('描述视频内容、镜头与氛围…',{exact:true}).fill(videoPrompt)
  await video.getByRole('button',{name:'生成视频',exact:true}).click()
  await until(()=>fixture.state().videoGeneration===1,'formal video request from user button',35000)
  const videoAsset=await newAsset(page,id,prior,'video',150000)
  assert.equal(hash(fs.readFileSync(assetPath(root,id,videoAsset))),fixture.videoSha,'saved MP4 bytes differ from local fixture')
  await video.locator('.node-status-success').waitFor({state:'attached',timeout:90000})
  await fit(page);await readyPreview(page,'video-asset','video');await evidence('19-gui-video-generated')
  prior=new Set((await api(page,'listMedia',id)).map(a=>a.id))
  const speechNode=await create(page,'语音合成','speech'),speech=card(page,speechNode)
  await pickTrigger(page,select(speech,'语音合成供应商'),'火山引擎 · 音频生成')
  await pickTrigger(page,select(speech,'模型'),speechName+' · '+speechId)
  await speech.getByLabel('朗读文本',{exact:true}).fill(speechPrompt)
  await speech.getByRole('button',{name:'合成语音',exact:true}).click()
  await until(()=>fixture.state().speechGeneration===1,'formal speech request from user button',35000)
  const speechAsset=await newAsset(page,id,prior,'audio',90000)
  assert.equal(hash(fs.readFileSync(assetPath(root,id,speechAsset))),fixture.speechSha,'saved WAV bytes differ from local fixture')
  await speech.locator('.node-status-success').waitFor({state:'attached',timeout:90000})
  await fit(page);await readyPreview(page,'audio','audio');await evidence('20-gui-speech-generated')
  return {videoNode,speechNode,videoAsset,speechAsset,wire:assertGeneratedWire(fixture)}
}
function verifySavedProviderResult(file,receipt) {
  const shapes=Object.values(file.tldrawSnapshot?.store??{}).filter(r=>r.typeName==='shape'&&r.type==='node-card')
  const one=(id,type,asset)=>{
    const row=shapes.find(s=>s.id===id&&s.props.nodeType===type)
    assert.ok(row,'saved user generation node missing: '+type)
    assert.ok(JSON.parse(row.meta.nodeResult).results.some(r=>r.mediaId===asset.id&&r.mediaPath===asset.path),'saved result does not bind generated asset')
    return row.props
  }
  const video=one(receipt.videoNode,'video',receipt.videoAsset)
  const speech=one(receipt.speechNode,'speech',receipt.speechAsset)
  assert.equal(video.text,videoPrompt);assert.equal(speech.text,speechPrompt)
  const v=JSON.parse(video.config),s=JSON.parse(speech.config)
  assert.ok(v.modelKey?.endsWith('::'+videoId))
  assert.deepEqual([v.params.ratio,v.params.duration,v.params.resolution,v.params.generateAudio],['16:9',10,'720p',false])
  assert.equal(s.backend,'volc');assert.equal(s.modelId,speechId);assert.equal(s.format,'wav');assert.ok(s.providerId)
  return {selectedModelsPersisted:true,promptsPersisted:true,parametersPersisted:true}
}
function checkGuiMediaProviderProject(root,id,receipt,fixture) {
  const file=JSON.parse(fs.readFileSync(path.join(root,'projects',id,'project.json'),'utf8'))
  assert.equal(file.meta.id,id)
  const saved=verifySavedProviderResult(file,receipt)
  assert.equal(hash(fs.readFileSync(assetPath(root,id,receipt.videoAsset))),fixture.videoSha)
  assert.equal(hash(fs.readFileSync(assetPath(root,id,receipt.speechAsset))),fixture.speechSha)
  return {...saved,videoModel:videoId,speechModel:speechId,realGuiVideoGeneration:true,realGuiSpeechSynthesis:true,
    mp4BytesPreserved:true,wavBytesPreserved:true,wire:assertGeneratedWire(fixture),
    screenshots:['17-gui-video-model-verified.png','18-gui-speech-model-verified.png','19-gui-video-generated.png','20-gui-speech-generated.png']}
}
module.exports={startGuiMediaProviderFixture,configureGuiMediaProviders,runGuiMediaProviders,checkGuiMediaProviderProject,
  verifySavedProviderResult,assertConfiguredWire,assertGeneratedWire,assertSeedanceBody,assertSpeechBody,
  videoId,speechId,videoPrompt,speechPrompt,videoValidationPrompt,speechValidationPrompt,fakeVideo,fakeSpeech,taskPath,speechPath,downloadPath,formalTask,validTask}
