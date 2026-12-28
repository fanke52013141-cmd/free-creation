'use strict'
// Exercise the extracted Electron app through the same full-screen chat and file
// chooser as the reported incident. Local deterministic endpoint; no paid calls.
const assert=require('node:assert/strict'),http=require('node:http'),fs=require('node:fs'),path=require('node:path')
const crypto=require('node:crypto')
const {settings,newProvider}=require('./settings-navigation.cjs')
const {until}=require('./gateway.cjs'),{assetPath}=require('./native-utils.cjs')
const provider='QA chat image input',textModel='fc-qa-text-only',visionModel='fc-qa-vision',fake='not-a-credential-local-fixture'
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGPgMD6AFTEMLQkAVzA+wcaVlFEAAAAASUVORK5CYII=','base64')
const fileName='qa-blue-square.png',prompt='这是什么？',answer='FC-VISION: blue square',hello='FC-NEW-SESSION: hello',helloReply='FC-TEXT: hello'
const failurePrompt='FC-CHAT-RECOVERABLE',retryReply='FC-CHAT-RECOVERED'
const hash=b=>crypto.createHash('sha256').update(b).digest('hex')
const baseCounts={textVerified:0,visionTextVerified:0,visionVerified:0,visionSent:0,freshText:0,failedText:0,retriedText:0,invalid:0}
function readRequest(body,c){
  const users=body.messages?.filter(m=>m.role==='user')
  assert.ok(users?.length)
  const content=users.at(-1).content,parts=Array.isArray(content)?content:[],text=typeof content==='string'?content:parts.filter(p=>p.type==='text').map(p=>p.text).join('\n')
  const media=parts.filter(p=>p.type==='image_url')
  assert.equal(body.stream,true)
  if([textModel,visionModel].includes(body.model)&&text==='Reply with OK.'){
    const label=body.model===textModel?'textVerified':'visionTextVerified'
    assert.equal(users.length,1);assert.equal(body.max_tokens,512);assert.equal(media.length,0);assert.equal(c[label],0);c[label]++;return 'OK'
  }
  if(body.model===visionModel&&/main color/.test(text)){
    assert.equal(users.length,1);assert.equal(body.max_tokens,512);assert.equal(media.length,1)
    const proof=media[0].image_url.url
    assert.equal(proof,'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAAvSURBVFiF7c4xAQAwDIAwNv+eWxl9ggHypqbD/uUcAAAAAAAAAAAAAAAAAACgagEw4wI+0ujnJgAAAABJRU5ErkJggg==','only the disposable synthetic 32px red verification image may be sent')
    assert.notEqual(proof,'data:image/png;base64,'+png.toString('base64'),'model-verification probe must not be the project attachment')
    assert.equal(c.visionVerified,0);c.visionVerified++;return 'red'
  }
  if(body.model===visionModel){
    assert.equal(c.visionTextVerified,1);assert.equal(c.visionVerified,1);assert.equal(users.length,1);assert.equal(text,prompt);assert.equal(media.length,1)
    assert.equal(media[0].image_url.url,'data:image/png;base64,'+png.toString('base64'),'must receive exact imported PNG once, not its path/preview')
    assert.equal(c.visionSent,0);c.visionSent++;return answer
  }
  assert.equal(body.model,textModel);assert.equal(c.textVerified,1)
  assert.doesNotMatch(JSON.stringify(body.messages),/image_url|data:image|FC-VISION|这是什么/,'new text session must not inherit image or prior visual answer')
  if(text===hello){assert.equal(users.length,1);assert.equal(c.freshText,0);c.freshText++;return helloReply}
  assert.equal(text,failurePrompt);assert.equal(users.length,2)
  assert.equal(users.filter(m=>JSON.stringify(m.content).includes(failurePrompt)).length,1,'a retry must not duplicate the user turn')
  assert.ok(body.messages.some(m=>m.role==='assistant'&&JSON.stringify(m.content).includes(helloReply)))
  if(!c.failedText){c.failedText++;return null}
  assert.equal(c.retriedText,0);c.retriedText++;return retryReply
}
async function fixture(){
  const counts={...baseCounts}
  const server=http.createServer(async(req,res)=>{
    const json=(status,x)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(x))
    try{
      assert.equal(req.method,'POST');assert.equal(req.url,'/v1/chat/completions');assert.equal(req.headers.authorization,'Bearer '+fake)
      const chunks=[];let len=0
      for await(const c of req){len+=c.length;assert.ok(len<256*1024);chunks.push(c)}
      const body=JSON.parse(Buffer.concat(chunks).toString('utf8')),out=readRequest(body,counts)
      if(out===null)return json(400,{error:{message:'Synthetic request rejected. Retry the message.',type:'invalid_request_error'}})
      const sse=[{role:'assistant',content:out},{}].map((delta,i)=>'data: '+JSON.stringify({id:'fc-chat',object:'chat.completion.chunk',created:1,model:body.model,choices:[{index:0,delta,finish_reason:i?'stop':null}]})+'\n\n').join('')
      res.writeHead(200,{'content-type':'text/event-stream'}).end(sse+'data: [DONE]\n\n')
    }catch{counts.invalid++;json(422,{error:{message:'fixture did not receive the expected model, media or single-turn history'}})}
  })
  await new Promise((a,b)=>{server.once('error',b);server.listen(0,'127.0.0.1',a)})
  return {base:'http://127.0.0.1:'+server.address().port+'/v1',state:()=>({...counts}),close:()=>new Promise(r=>{server.close(r);server.closeAllConnections()})}
}
async function configure(page,local){
  const modal=await settings(page)
  await newProvider(page,modal,{template:/^中转站 \/ 自定义/u,name:provider,baseURL:local.base,apiKey:fake,
    models:[{id:textModel,category:'文本'},{id:visionModel,category:'文本'}]})
  // New model settings: the saved provider owns both editable model rows.
  // Exercise the actual '高级' declaration, then each separately billable validation.
  const rows=modal.locator('.gw-provider-model-item')
  const row=index=>rows.filter({has:page.getByLabel('模型 ID（第 '+(index+1)+' 行）',{exact:true})})
  async function advanced(r){
    const details=r.locator('details.gw-model-advanced')
    if(await details.getAttribute('open')===null)await details.locator('summary').click()
    await details.getByLabel('流式输出',{exact:true}).waitFor()
    assert.ok(await details.getByLabel('流式输出',{exact:true}).isChecked())
    return details
  }
  const textRow=row(0),visualRow=row(1)
  assert.equal(await (await advanced(textRow)).getByLabel('支持图片输入（识图）',{exact:true}).isChecked(),false)
  await (await advanced(visualRow)).getByLabel('支持图片输入（识图）',{exact:true}).check()
  await modal.getByRole('button',{name:'保存',exact:true}).click()
  for(const [r,label] of [[textRow,'文本'],[visualRow,'文本'],[visualRow,'图片输入']]){
    const d=await advanced(r)
    await d.getByRole('button',{name:label+' · 待检测',exact:true}).click()
    const confirm=page.getByRole('dialog',{name:'验证模型能力',exact:true})
    assert.match(await confirm.innerText(),/合成验证请求.*可能产生费用/)
    await confirm.getByRole('button',{name:'开始验证',exact:true}).click()
    await d.getByRole('button',{name:label+' · 已验证',exact:true}).waitFor({timeout:45000})
  }
  await page.keyboard.press('Escape');await modal.waitFor({state:'hidden'})
}
function verifyDisk(root,id,shapeId){
  const f=JSON.parse(fs.readFileSync(path.join(root,'projects',id,'project.json'),'utf8')),shape=f.tldrawSnapshot.store[shapeId]
  assert.equal(shape.props.nodeType,'chat')
  const d=JSON.parse(shape.props.text),withImage=d.conversations.filter(s=>s.messages.some(m=>m.images?.length))
  assert.equal(withImage.length,1)
  const ms=withImage[0].messages
  assert.deepEqual(ms.map(m=>[m.role,m.content]),[['user',prompt],['assistant',answer]])
  assert.equal(ms[0].images.length,1)
  assert.equal(hash(fs.readFileSync(assetPath(root,id,{path:ms[0].images[0].mediaPath}))),hash(png))
  assert.deepEqual(d.messages.map(m=>[m.role,m.content]),[['user',hello],['assistant',helloReply],['user',failurePrompt],['assistant',retryReply]])
}
async function guiChatVision({page,home,extent,readPalette,dataRoot,evidence}){
  const local=await fixture()
  try{
    await home(page);await configure(page,local)
    const afterConfig={...baseCounts,textVerified:1,visionTextVerified:1,visionVerified:1};assert.deepEqual(local.state(),afterConfig)
    await page.getByRole('button',{name:'新建项目',exact:true}).click()
    await page.getByPlaceholder('给这个项目起个名字').fill('QA chat image input')
    await page.getByRole('button',{name:'创建项目',exact:true}).click()
    const id=await extent(),{found}=await readPalette(page),group=page.getByRole('button',{name:found.get('AI 对话'),exact:true})
    if(await group.getAttribute('aria-expanded')!=='true')await group.click()
    await page.getByRole('button',{name:'添加AI 对话节点',exact:true}).press('Enter')
    const card=page.locator('.node-card-wrap').filter({has:page.locator('.node-card[data-node-type="chat"]')})
    await card.getByRole('button',{name:'打开对话',exact:true}).click()
    const shapeId=await card.getAttribute('data-node-id'),dlg=page.getByRole('dialog',{name:'AI 对话',exact:true})
    const input=dlg.getByRole('textbox',{name:'输入消息',exact:true}),send=dlg.getByRole('button',{name:'发送消息',exact:true})
    const users=dlg.getByRole('article',{name:'用户消息',exact:true}),replies=dlg.getByRole('article',{name:'助手消息',exact:true})
    async function choose(model){
      const control=dlg.locator('.app-select-trigger[aria-label="发送栏文本模型"]')
      await control.click()
      const menu=page.locator('.app-select-content')
      await menu.getByRole('option',{name:new RegExp('^'+provider+' · '+model+'(?:$| · )')}).click()
      await menu.waitFor({state:'detached'});assert.equal(await control.innerText(),model)
    }
    await choose(textModel)
    await input.fill(prompt)
    const chooser=page.waitForEvent('filechooser')
    await dlg.getByRole('button',{name:'添加附件',exact:true}).click()
    await (await chooser).setFiles({name:fileName,mimeType:'image/png',buffer:png})
    const chip=dlg.getByRole('button',{name:'移除 '+fileName,exact:true})
    await chip.waitFor();await dlg.locator('.chat-compose-reason[role="status"]').filter({hasText:'识图'}).waitFor()
    const thumbWithin=async(scope)=>{
      const t=scope.getByRole('button',{name:'预览附件 '+fileName,exact:true}).locator('img')
      await t.waitFor()
      await until(()=>t.evaluate(el=>el.complete&&el.naturalWidth===8&&el.naturalHeight===8),'decode exact 8×8 PNG for user-visible thumbnail')
    }
    await thumbWithin(dlg.getByRole('group',{name:'已添加的附件'}))
    assert.ok(await send.isDisabled())
    await input.press('Enter')
    assert.equal(await input.inputValue(),prompt);assert.ok(await chip.isVisible());assert.equal(await users.count(),0)
    assert.deepEqual(local.state(),afterConfig);await evidence('25-chat-image-blocked-draft-retained')
    await choose(visionModel);await until(()=>send.isEnabled(),'verified image-capable selection ready')
    assert.equal(await input.inputValue(),prompt);assert.ok(await chip.isVisible())
    await send.click();await replies.filter({hasText:answer}).waitFor({timeout:45000})
    await card.locator('.node-status-success').waitFor({state:'attached'});assert.equal(await users.count(),1)
    await thumbWithin(users.first());assert.deepEqual(local.state(),{...afterConfig,visionSent:1});await evidence('26-chat-vision-answered')
    await dlg.getByRole('button',{name:'新建对话',exact:true}).click();await choose(textModel);await input.fill(hello);await send.click()
    await replies.filter({hasText:helloReply}).waitFor({timeout:45000});await card.locator('.node-status-success').waitFor({state:'attached'})
    assert.equal(await users.count(),1);assert.equal(await replies.count(),1)
    await input.fill(failurePrompt);await send.click()
    const alert=dlg.locator('.chat-turn-failure[role="alert"]')
    await alert.waitFor({timeout:45000});assert.match(await alert.innerText(),/400|供应商拒绝请求参数/);assert.equal(await users.count(),2)
    assert.deepEqual(local.state(),{...afterConfig,visionSent:1,freshText:1,failedText:1})
    await evidence('27-chat-visible-failure')
    const retry=alert.getByRole('button',{name:'重试此条消息',exact:true})
    const review=page.getByRole('dialog',{name:'核对原任务后再运行',exact:true})
    const failedState={...afterConfig,visionSent:1,freshText:1,failedText:1}
    await retry.click()
    await review.waitFor()
    assert.deepEqual(local.state(),failedState,'retry awaiting explicit confirmation must not submit')
    await evidence('28-chat-retry-review')
    await review.getByRole('button',{name:'暂不重跑',exact:true}).click()
    await review.waitFor({state:'hidden'})
    await retry.waitFor()
    assert.match(await alert.innerText(), /400|供应商拒绝请求参数/)
    assert.equal(await users.count(),2);assert.equal(await replies.count(),1)
    assert.deepEqual(local.state(),failedState,'declining retry must leave the unsuccessful turn retryable and never submit')
    await retry.click()
    await review.waitFor()
    assert.deepEqual(local.state(),failedState,'second review still must not submit without confirmation')
    await review.getByRole('button',{name:'已核对，重新发起',exact:true}).click()
    await review.waitFor({state:'hidden'})
    await replies.filter({hasText:retryReply}).waitFor({timeout:45000});await alert.waitFor({state:'hidden'})
    await evidence('29-chat-retry-recovered')
    assert.equal(await users.count(),2);assert.equal(await replies.count(),2)
    const state=local.state();assert.deepEqual(state,{...afterConfig,visionSent:1,freshText:1,failedText:1,retriedText:1})
    await dlg.getByRole('button',{name:'关闭对话',exact:true}).click()
    async function addChat(){
      const {found}=await readPalette(page)
      const category=page.getByRole('button',{name:found.get('AI 对话'),exact:true})
      if(await category.getAttribute('aria-expanded')!=='true')await category.click()
      await page.getByRole('button',{name:'添加AI 对话节点',exact:true}).press('Enter')
    }
    await addChat()
    await until(async()=>await card.count()===2,'second independent chat node')
    const a=card.and(page.locator('[data-node-id='+JSON.stringify(shapeId)+']'))
    const bId=(await card.evaluateAll(items=>items.map(el=>el.dataset.nodeId))).find(x=>x&&x!==shapeId)
    assert.ok(bId)
    const b=card.and(page.locator('[data-node-id='+JSON.stringify(bId)+']'))
    const floatButton=n=>n.getByRole('button',{name:'打开悬浮对话',exact:true})
    await floatButton(a).press('Enter');await floatButton(b).press('Enter')
    const windows=page.getByRole('dialog',{name:'悬浮对话',exact:true})
    const first=windows.nth(0),second=windows.nth(1)
    const draft=w=>w.getByRole('textbox',{name:'输入消息',exact:true})
    const title=w=>w.locator('.chat-float-title-text')
    await second.waitFor();assert.equal(await windows.count(),2)
    const firstTitle=await title(first).textContent()
    await draft(first).fill('FC-FLOAT-A');await draft(second).fill('FC-FLOAT-B')
    await title(second).dblclick()
    await second.getByRole('textbox',{name:'对话名称',exact:true}).fill('QA 第二个悬浮对话')
    await second.getByRole('button',{name:'保存对话名称',exact:true}).click()
    await title(second).filter({hasText:'QA 第二个悬浮对话'}).waitFor()
    assert.equal(await title(first).textContent(),firstTitle)
    assert.equal(await draft(first).inputValue(),'FC-FLOAT-A')
    assert.equal(await draft(second).inputValue(),'FC-FLOAT-B')
    assert.equal(await second.getByText(helloReply,{exact:true}).count(),0)
    await evidence('29b-chat-two-floating-windows')
    await second.getByRole('button',{name:'收起对话窗',exact:true}).click()
    await until(async()=>await windows.count()===1,'only the second chat window closed')
    await floatButton(b).press('Enter');await title(second).filter({hasText:'QA 第二个悬浮对话'}).waitFor()
    assert.equal(await draft(second).inputValue(),'FC-FLOAT-B');assert.equal(await draft(first).inputValue(),'FC-FLOAT-A')
    await home(page);verifyDisk(dataRoot,id,shapeId);assert.equal(await windows.count(),0)
    await page.getByRole('button',{name:'新建项目',exact:true}).click()
    await page.getByPlaceholder('给这个项目起个名字').fill('QA empty project chat isolation')
    await page.getByRole('button',{name:'创建项目',exact:true}).click()
    assert.notEqual(await extent(),id);assert.equal(await windows.count(),0)
    await addChat()
    await floatButton(card).press('Enter');await first.waitFor();assert.equal(await windows.count(),1)
    assert.equal(await draft(first).inputValue(),'');assert.notEqual(await title(first).textContent(),'QA 第二个悬浮对话')
    assert.equal(await first.getByText(helloReply,{exact:true}).count(),0)
    assert.equal(await first.locator('.chat-file-image').count(),0)
    assert.deepEqual(local.state(),state,'window switching and editing must not submit network requests')
    await home(page)
    return {liveSupplier:false,twoFloatingWindowsIsolated:true,floatingDraftAndTitleRestored:true,projectSwitchClearsFloatingChats:true,decodedCompactImageThumbnails:2,floatingNavigationRequests:0,blockedImageDraftPreserved:true,blockedRequests:0,verifiedImageInRequestMatchesFile:true,newTextSessionIsolated:true,retryReviewRequired:true,declinedRetryRequests:0,failedTurnRecoveredWithoutDuplicate:true,wire:state}
  }finally{await local.close()}
}
module.exports={guiChatVision,readRequest,fixture,baseCounts,png,textModel,visionModel,prompt,answer,hello,helloReply,failurePrompt,retryReply}
