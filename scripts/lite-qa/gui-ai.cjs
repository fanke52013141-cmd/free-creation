'use strict'
// Native extracted workbench UI, exclusively local stand-in provider. Website
// reference content is entered manually; no browsing or scraping is performed.
const assert=require('node:assert/strict')
const http=require('node:http')
const fs=require('node:fs')
const path=require('node:path')
const {until}=require('./gateway.cjs')
const providerName='Lite GUI text fixture',modelId='glm-5.3-flash'
const validationBudget=512,defaultOutputBudget=4096
const fake='not-a-credential-local-fixture'
const webpageName='Offline webpage reference'
const webpageText='FC-GUI-WEB-REFERENCE: a blue ceramic cup on a shelf.'
const processSystem='FC-GUI-PROCESS-SYSTEM: summarize the supplied reference in one short line.'
const processOutput='FC-GUI-PROCESS-RESULT: blue ceramic cup.'
const chatPrompt='FC-GUI-CHAT-PROMPT: repeat the supplied summary.'
const chatOutput='FC-GUI-CHAT-RESULT: blue ceramic cup on a shelf.'
const chatFollowup='FC-GUI-CHAT-FOLLOWUP: Which color was it?'
const chatFollowupOutput='FC-GUI-CHAT-FOLLOWUP-RESULT: Blue.'
const fixtureReasoning='SYNTHETIC-REASONING-FIXTURE'

async function startGuiTextFixture(){
  const counts={validation:0,process:0,chat:0,invalidWire:0,unexpected:0,badAuth:0}
  const srv=http.createServer((req,res)=>{
    const json=(code,data)=>res.writeHead(code,{'Content-Type':'application/json'}).end(JSON.stringify(data))
    if(req.headers.authorization!=='Bearer '+fake){counts.badAuth++;return json(401,{error:{message:'invalid local fixture authorization'}})}
    if(req.method!=='POST'||req.url!=='/v1/chat/completions'){
      counts.unexpected++
      return json(422,{error:{message:'text-only fixture rejects this route'}})
    }
    let length=0;const chunks=[]
    req.on('data',b=>{length+=b.length;if(length>262144){counts.invalidWire++;req.destroy();return}chunks.push(b)})
    req.on('end',()=>{
      try{
        const body=JSON.parse(Buffer.concat(chunks).toString('utf8'))
        assert.equal(body.model,modelId)
        assert.ok(Array.isArray(body.messages))
        const users=body.messages.filter(m=>m.role==='user')
        const user=JSON.stringify(users), lastUser=JSON.stringify(users.at(-1))
        const assistants=JSON.stringify(body.messages.filter(m=>m.role==='assistant'))
        const system=JSON.stringify(body.messages.filter(m=>m.role==='system'||m.role==='developer'))
        assert.equal(body.stream,true,'GLM validation and actual node requests must use streaming')
        let output,turnId
        if(user.includes('Reply with OK.')){
          assert.equal(counts.validation,0);assert.equal(counts.process,0);assert.equal(counts.chat,0)
          assert.equal(body.messages.length,1)
          assert.equal(body.messages[0].content,'Reply with OK.')
          assert.equal(body.max_tokens,validationBudget,'GLM thinking-aware verification output budget')
          counts.validation++
          output='OK';turnId='fc-gui-validation'
        }else{
          assert.equal(counts.validation,1)
          assert.equal(body.max_tokens,defaultOutputBudget,'fresh Lite node must send the unchanged 4096-token default')
          if(user.includes(webpageText)&&system.includes(processSystem)&&!user.includes(chatPrompt)){
            assert.equal(counts.process,0);assert.equal(counts.chat,0)
            counts.process++;output=processOutput
          }else if(lastUser?.includes(chatPrompt)&&user.includes(processOutput)){
            assert.equal(counts.process,1);assert.equal(counts.chat,0)
            counts.chat++;output=chatOutput
          }else if(lastUser?.includes(chatFollowup)&&user.includes(chatPrompt)&&assistants.includes(chatOutput)){
            assert.equal(counts.process,1);assert.equal(counts.chat,1)
            counts.chat++;output=chatFollowupOutput
          }else throw Error('missing explicit intent, connected upstream text or prior dialogue')
          turnId='fc-gui-turn-'+(counts.process+counts.chat)
        }
        // GLM streams thinking first; neither the model-verification proof nor
        // the actual AI processing result may mistake reasoning for final text.
        const pieces=[{role:'assistant',reasoning_content:fixtureReasoning},{content:output},{}].map((delta,i)=>
          'data: '+JSON.stringify({id:turnId,object:'chat.completion.chunk',created:1,model:modelId,choices:[{index:0,delta,finish_reason:i===2?'stop':null}],...(i===2?{usage:{prompt_tokens:16,completion_tokens:18,total_tokens:34}}:{})})+'\n\n'
        ).join('')
        res.writeHead(200,{'Content-Type':'text/event-stream'}).end(pieces+'data: [DONE]\n\n')
      }catch{
        counts.invalidWire++
        json(422,{error:{message:'unexpected local text wire or upstream context'}})
      }
    })
  })
  await new Promise((resolve,reject)=>{srv.once('error',reject);srv.listen(0,'127.0.0.1',resolve)})
  const origin='http://127.0.0.1:'+srv.address().port
  return {baseURL:origin+'/v1',webpageURL:origin+'/offline-reference',state:()=>({...counts}),
    close:()=>new Promise(resolve=>{srv.close(resolve);srv.closeAllConnections()})}
}
function assertWire(fixture,expected={validation:1,process:1,chat:2}){
  const state=fixture.state()
  assert.deepEqual(state,{...expected,invalidWire:0,unexpected:0,badAuth:0},'validation, processing and dialogue must be unique local requests')
  return state
}
const trigger=(scope,label)=>scope.locator('.app-select-trigger[aria-label="'+label+'"]')
async function select(page,scope,label,value){
  await trigger(scope,label).click()
  const menu=page.locator('.app-select-content')
  await menu.waitFor()
  await menu.getByRole('option',{name:value,exact:true}).click()
  await menu.waitFor({state:'detached'})
}
async function configureTextViaGui(page,fixture,evidence){
  await page.getByRole('button',{name:'模型设置',exact:true}).click()
  const panel=page.getByRole('dialog',{name:'模型供应商',exact:true})
  await panel.waitFor()
  await panel.getByRole('button',{name:'新建',exact:true}).click()
  await panel.getByRole('button',{name:/^OpenAI 兼容端点（/u}).click()
  await panel.getByLabel('名称',{exact:true}).fill(providerName)
  await panel.getByLabel('Base URL',{exact:true}).fill(fixture.baseURL)
  const rows=panel.locator('.gw-model-row')
  for(let i=0;i<10&&await rows.count();i++)
    await rows.first().getByRole('button',{name:/^删除模型 /}).click()
  assert.equal(await rows.count(),0)
  await panel.getByRole('button',{name:'添加',exact:true}).click()
  await panel.getByLabel('模型 ID（第 1 行）',{exact:true}).fill(modelId)
  await select(page,panel,'模型类别（第 1 行）','文本')
  assert.equal(await trigger(panel,'模型类别（第 1 行）').innerText(),'文本')
  await panel.getByLabel('API Key',{exact:true}).fill(fake)
  await panel.getByRole('button',{name:'保存',exact:true}).click()
  const saved=panel.locator('.gw-provider-list').getByRole('button',{name:new RegExp('^'+providerName+'(?: |$)')})
  await saved.waitFor()
  await panel.getByRole('button',{name:'模型管理与验证',exact:true}).click()
  await panel.waitFor({state:'hidden'})
  const catalog=page.getByRole('dialog',{name:'模型管理',exact:true})
  await catalog.waitFor()
  await catalog.locator('.gw-connections button.gw-item').filter({has:page.getByText(providerName,{exact:true})}).click()
  assert.equal(await catalog.getByLabel('连接名称',{exact:true}).inputValue(),providerName)
  assert.match(fixture.baseURL,/^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  assert.equal(await catalog.getByLabel('API 地址',{exact:true}).inputValue(),fixture.baseURL)
  assert.equal(await catalog.getByLabel('API Key',{exact:true}).inputValue(),'')
  const model=catalog.locator('.gw-model-card').filter({has:page.locator('strong[title="'+modelId+'"]')})
  await model.waitFor()
  assert.match(await model.locator('.gw-model-card-meta').first().innerText(),/文本模型/)
  await model.getByText('普通能力：待验证',{exact:true}).waitFor()
  assertWire(fixture,{validation:0,process:0,chat:0})
  await model.getByRole('button',{name:'验证模型 '+modelId,exact:true}).click()
  const confirm=page.getByRole('dialog',{name:'验证模型「'+modelId+'」',exact:true})
  await confirm.waitFor()
  assert.match(await confirm.innerText(),/text\.generate/)
  assert.doesNotMatch(await confirm.innerText(),/image\.generate|image\.edit|voice\.clone/)
  await confirm.getByRole('button',{name:'开始验证',exact:true}).click()
  await confirm.waitFor({state:'hidden'})
  await model.locator('.gw-status-verified').filter({hasText:'普通能力：已验证'}).waitFor({timeout:45000})
  assertWire(fixture,{validation:1,process:0,chat:0})
  await evidence('20-gui-text-model-verified')
  await page.keyboard.press('Escape')
  await catalog.waitFor({state:'hidden'})
}
const card=(page,type)=>page.locator('.node-card-wrap').filter({has:page.locator('.node-card[data-node-type="'+type+'"]')})
const byId=(page,id)=>page.locator('.node-card-wrap[data-node-id='+JSON.stringify(id)+']')
async function fit(page){
  await page.getByRole('button',{name:'定位画布内容',exact:true}).click()
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  await page.waitForTimeout(320)
}
async function createNode(page,group,label,type){
  const category=page.getByRole('button',{name:group,exact:true})
  await category.focus()
  if(await category.getAttribute('aria-expanded')!=='true')await category.click()
  await page.locator('.palette-node-flyout').getByRole('button',{name:'添加'+label+'节点',exact:true}).press('Enter')
  const node=card(page,type)
  await node.waitFor()
  assert.equal(await node.count(),1,'expected one independent '+type+' node')
  const id=await node.getAttribute('data-node-id')
  assert.ok(id?.startsWith('shape:'))
  await fit(page)
  return id
}
async function connect(page,from,to){
  await fit(page)
  const source=byId(page,from).locator('.port-dot.out[data-port-id="out-text"]')
  const target=byId(page,to).locator('.port-dot.in[data-port-id="in-text"]')
  // Website's primary connector is JSON; reverse from the real text input
  // so the compatible text output is revealed before measuring it.
  await target.waitFor({state:'visible',timeout:5000})
  assert.equal(await target.count(),1,'unique downstream text input')
  const b=await target.boundingBox()
  assert.ok(b&&b.width>0&&b.height>0,'real visible input port absent')
  await page.mouse.move(b.x+b.width/2,b.y+b.height/2)
  await page.mouse.down()
  try{
    await page.mouse.move(b.x+b.width/2-35,b.y+b.height/2,{steps:5})
    await source.waitFor({state:'visible',timeout:5000})
    assert.equal(await source.count(),1,'unique revealed source text output')
    const a=await source.boundingBox()
    assert.ok(a&&a.width>0&&a.height>0,'reverse drag did not reveal text output')
    await page.mouse.move(a.x+a.width/2,a.y+a.height/2,{steps:22})
  }finally{await page.mouse.up()}
  await byId(page,to).locator('.port-dot.in.connected[data-port-id="in-text"]').waitFor({state:'attached'})
}
async function closeNodePanel(page){
  const panel=page.locator('.node-contract-panel')
  await panel.getByRole('button',{name:'关闭节点说明面板',exact:true}).click()
  await panel.waitFor({state:'hidden'})
}
async function openFloatingChatFromCard(page,chat){
  // The node's default "打开对话" opens the full modal workbench, not the
  // floating window. Exercise the actual user-visible pop-out action.
  await chat.getByRole('button',{name:'打开对话',exact:true}).click()
  const workbench=page.getByRole('dialog',{name:'AI 对话',exact:true})
  await workbench.waitFor({state:'visible'})
  await workbench.getByRole('button',{name:'转为悬浮对话窗',exact:true}).click()
  await workbench.waitFor({state:'hidden'})
  const floating=page.getByRole('dialog',{name:'悬浮对话',exact:true})
  await floating.waitFor({state:'visible'})
  return floating
}
async function websiteToAiViaGui(page,fixture,readPalette,evidence){
  const {found}=await readPalette(page)
  assert.ok(found.get('网址节点')&&found.get('AI 处理')&&found.get('AI 对话'))
  const webId=await createNode(page,found.get('网址节点'),'网址节点','website')
  const website=byId(page,webId)
  await website.getByRole('button',{name:'配置网址',exact:true}).click()
  const webSettings=page.locator('.website-settings')
  await webSettings.waitFor()
  await webSettings.getByLabel('名称',{exact:true}).fill(webpageName)
  await webSettings.getByLabel('网址',{exact:true}).fill(fixture.webpageURL)
  // The controlled textarea may contribute its saved content to its wrapping
  // label's accessible name; use the actual scoped placeholder through save.
  const reference=webSettings.getByPlaceholder('粘贴网页中选取的参考内容',{exact:true})
  await reference.fill(webpageText)
  await webSettings.getByRole('button',{name:'保存网址',exact:true}).click()
  assert.equal(await reference.inputValue(),webpageText)
  await evidence('21-gui-website-reference')
  await closeNodePanel(page)
  await website.locator('.website-node-url').waitFor()
  assert.equal(await website.locator('.website-node-url').innerText(),fixture.webpageURL)
  const processId=await createNode(page,found.get('AI 处理'),'AI 处理','ai-process')
  const processor=byId(page,processId)
  await connect(page,webId,processId)
  await processor.getByRole('button',{name:'配置处理设置',exact:true}).click()
  const processSettings=page.locator('.ai-process-settings')
  await processSettings.waitFor()
  await processSettings.getByPlaceholder('例如：把上游脚本拆成镜头，保留动作、景别和时长。',{exact:true}).fill(processSystem)
  await select(page,processSettings,'模型',providerName+' · '+modelId)
  assert.equal(await trigger(processSettings,'模型').innerText(),modelId)
  const format=processSettings.getByLabel('输出类型',{exact:true})
  assert.equal(await format.innerText(),'文本')
  await processSettings.locator('.process-advanced > summary').click()
  const outputBudget=processSettings.getByRole('spinbutton',{name:'最大输出',exact:true})
  await outputBudget.waitFor({state:'visible'})
  assert.equal(await outputBudget.inputValue(),String(defaultOutputBudget),'fresh Lite AI process default is not 4096')
  // Leave the value unchanged; the mock wire checks the actual token budget.
  await processSettings.locator('.process-advanced > summary').click()
  await closeNodePanel(page)
  await fit(page)
  await processor.hover()
  await processor.getByRole('button',{name:'运行节点',exact:true}).click()
  const result=processor.getByRole('textbox',{name:'完整处理结果',exact:true})
  await result.waitFor({timeout:45000})
  assert.equal(await result.innerText(),processOutput)
  await processor.locator('.node-status-success').waitFor({state:'attached',timeout:45000})
  assertWire(fixture,{validation:1,process:1,chat:0})
  await evidence('22-gui-ai-process-result')
  const chatId=await createNode(page,found.get('AI 对话'),'AI 对话','chat')
  const chat=byId(page,chatId)
  await connect(page,processId,chatId)
  console.log('[native QA] chat GUI: open full workbench and switch to floating')
  const dialog=await openFloatingChatFromCard(page,chat)
  console.log('[native QA] chat GUI: select text mode and verified model')
  await select(page,dialog,'发送方式','对话')
  await select(page,dialog,'对话模型',providerName+' · '+modelId)
  assert.equal(await trigger(dialog,'对话模型').innerText(),modelId)
  await dialog.getByRole('textbox',{name:'输入消息',exact:true}).fill(chatPrompt)
  console.log('[native QA] chat GUI: send actual upstream-dependent message')
  await dialog.getByRole('button',{name:'发送消息',exact:true}).click()
  const reply=dialog.locator('.chat-float-msg.is-assistant:not(.is-streaming)').filter({hasText:chatOutput})
  await reply.waitFor({timeout:45000})
  await chat.locator('.node-status-success').waitFor({state:'attached',timeout:45000})
  assert.match(await reply.innerText(),/FC-GUI-CHAT-RESULT: blue ceramic cup on a shelf\./)
  assertWire(fixture,{validation:1,process:1,chat:1})
  await dialog.getByRole('textbox',{name:'输入消息',exact:true}).fill(chatFollowup)
  await dialog.getByRole('button',{name:'发送消息',exact:true}).click()
  const followup=dialog.locator('.chat-float-msg.is-assistant:not(.is-streaming)').filter({hasText:chatFollowupOutput})
  await followup.waitFor({timeout:45000})
  await chat.locator('.node-status-success').waitFor({state:'attached',timeout:45000})
  const wire=assertWire(fixture)
  await evidence('23-gui-ai-chat-result')
  await dialog.getByRole('button',{name:'收起对话窗',exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  return {webId,processId,chatId,wire}
}
function checkGuiAiProject(root,id,fixture,ids){
  const file=JSON.parse(fs.readFileSync(path.join(root,'projects',id,'project.json'),'utf8'))
  assert.equal(file.meta.id,id)
  const shapes=Object.values(file.tldrawSnapshot?.store??{}).filter(r=>r.typeName==='shape'&&r.type==='node-card')
  // An independently run AI processing node produces a real text artifact
  // before the chat node is added. Its provenance is not an implicit graph edge.
  assert.equal(shapes.length,4)
  const artifacts=shapes.filter(shape=>shape.props.nodeType==='text')
  assert.equal(artifacts.length,1,'expected one independent AI result')
  const artifact=artifacts[0]
  assert.ok(artifact.meta?.artifactProducerId===ids.processId && artifact.meta.artifactProducerPortId==='out-text' &&
    artifact.meta.artifactDocumentKind==='text' && typeof artifact.meta.artifactRunId==='string' &&
    artifact.meta.artifactRunId.length>0 && artifact.props.text===processOutput,'invalid AI result artifact provenance or text')
  const get=(id,type)=>{
    const node=shapes.find(r=>r.id===id&&r.props.nodeType===type)
    assert.ok(node,'missing saved '+type)
    return node
  }
  const web=JSON.parse(get(ids.webId,'website').props.config)
  assert.deepEqual([web.name,web.url,web.referenceText],[webpageName,fixture.webpageURL,webpageText])
  const processor=get(ids.processId,'ai-process'),cfg=JSON.parse(processor.props.config)
  assert.equal(cfg.system,processSystem)
  assert.ok(cfg.modelKey?.endsWith('::'+modelId),'AI processing did not persist selected model')
  assert.ok(cfg.maxTokens===undefined||cfg.maxTokens===defaultOutputBudget,'unexpected persisted AI process output budget')
  const result=JSON.parse(processor.meta.nodeResult)
  assert.equal(result.text,processOutput)
  const chat=JSON.parse(get(ids.chatId,'chat').props.text)
  assert.ok(chat.modelKey?.endsWith('::'+modelId),'dialogue did not persist selected model')
  assert.ok(chat.messages.some(m=>m.role==='user'&&m.content===chatPrompt),'missing actual user message')
  assert.ok(chat.messages.some(m=>m.role==='assistant'&&m.content===chatOutput&&m.completion==='complete'),'missing actual completed assistant reply')
  assert.ok(chat.messages.some(m=>m.role==='user'&&m.content===chatFollowup),'missing actual follow-up message')
  assert.ok(chat.messages.some(m=>m.role==='assistant'&&m.content===chatFollowupOutput&&m.completion==='complete'),'missing actual completed follow-up reply')
  for(const [from,to] of [[ids.webId,ids.processId],[ids.processId,ids.chatId]])
    assert.ok(file.edges.some(e=>e.from.nodeId===from&&e.from.portId==='out-text'&&e.to.nodeId===to&&e.to.portId==='in-text'),'missing saved GUI connection')
  assert.equal(file.edges.length,2)
  return {manualWebpageReferenceSaved:true,actualGuiAiProcess:true,actualGuiDialogue:true,modelId,validationBudget,defaultOutputBudget,chatTurns:2,connections:2,artifactId:artifact.id,wire:assertWire(fixture),persistedResults:true,
    screenshots:['20-gui-text-model-verified.png','21-gui-website-reference.png','22-gui-ai-process-result.png','23-gui-ai-chat-result.png']}
}
async function guiAiViaGui({page,home,open,extent,readPalette,dataRoot,evidence}){
  const fixture=await startGuiTextFixture()
  try{
    await home(page)
    await configureTextViaGui(page,fixture,evidence)
    const projectName='QA webpage, processing and dialogue'
    await page.getByRole('button',{name:'新建项目',exact:true}).click()
    await page.getByPlaceholder('给这个项目起个名字').fill(projectName)
    await page.getByRole('button',{name:'创建项目',exact:true}).click()
    const id=await extent()
    const receipt=await websiteToAiViaGui(page,fixture,readPalette,evidence)
    await home(page)
    const saved=checkGuiAiProject(dataRoot,id,fixture,receipt)
    await open(projectName,id)
    await fit(page)
    await byId(page,saved.artifactId).waitFor()
    assert.ok((await byId(page,saved.artifactId).innerText()).includes(processOutput),'reopened AI text artifact missing')
    assert.equal(await byId(page,receipt.processId).getByRole('textbox',{name:'完整处理结果',exact:true}).innerText(),processOutput)
    console.log('[native QA] chat GUI: reopen saved dialogue via full workbench and floating')
    const dialog=await openFloatingChatFromCard(page,byId(page,receipt.chatId))
    await dialog.locator('.chat-float-msg.is-assistant:not(.is-streaming)').filter({hasText:chatOutput}).waitFor()
    await dialog.locator('.chat-float-msg.is-assistant:not(.is-streaming)').filter({hasText:chatFollowupOutput}).waitFor()
    assert.equal(await trigger(dialog,'对话模型').innerText(),modelId)
    await evidence('24-gui-ai-reopened')
    await dialog.getByRole('button',{name:'收起对话窗',exact:true}).click()
    await dialog.waitFor({state:'hidden'})
    await home(page)
    checkGuiAiProject(dataRoot,id,fixture,receipt)
    return {...saved,reopened:true,wire:assertWire(fixture),screenshots:[...saved.screenshots,'24-gui-ai-reopened.png']}
  }finally{await fixture.close()}
}
module.exports={guiAiViaGui,openFloatingChatFromCard,startGuiTextFixture,assertWire,checkGuiAiProject,modelId,webpageName,webpageText,processSystem,processOutput,chatPrompt,chatOutput,chatFollowup,chatFollowupOutput,fixtureReasoning,validationBudget,defaultOutputBudget}
