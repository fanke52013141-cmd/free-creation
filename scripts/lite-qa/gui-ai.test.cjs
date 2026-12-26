'use strict'
const {test}=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {openFloatingChatFromCard,startGuiTextFixture,assertWire,checkGuiAiProject,modelId,webpageName,webpageText,processSystem,processOutput,chatPrompt,chatOutput,chatFollowup,chatFollowupOutput,fixtureReasoning,validationBudget,defaultOutputBudget}=require('./gui-ai.cjs')
const headers={'Authorization':'Bearer not-a-credential-local-fixture','Content-Type':'application/json'}
const send=(f,body,h=headers,url='/chat/completions')=>fetch(f.baseURL+url,{method:'POST',headers:h,body:JSON.stringify({...body,model:modelId})})
const validation={stream:true,messages:[{role:'user',content:'Reply with OK.'}],max_tokens:validationBudget}
const process={stream:true,max_tokens:defaultOutputBudget,messages:[{role:'system',content:processSystem},{role:'user',content:webpageText}]}
const chat={stream:true,max_tokens:defaultOutputBudget,messages:[{role:'user',content:processOutput+'\n\n'+chatPrompt}]}
const followup={...chat,messages:[...chat.messages,{role:'assistant',content:chatOutput},{role:'user',content:chatFollowup}]}
test('GLM text fixture enforces streamed 512-token verification and 4096-token process/two-turn dialogue with exact content',async()=>{
  const f=await startGuiTextFixture()
  try{
    assert.equal(modelId,'glm-5.3-flash')
    const v=await send(f,validation);assert.equal(v.status,200);assert.match(v.headers.get('content-type'),/text\/event-stream/)
    const sse=await v.text()
    assert.ok(sse.includes('"reasoning_content":"'+fixtureReasoning+'"'))
    assert.ok(sse.includes('"content":"OK"'))
    assert.ok(sse.indexOf(fixtureReasoning)<sse.indexOf('"content":"OK"'))
    assert.match(sse,/"finish_reason":"stop"/)
    assert.match(sse,/data: \[DONE\]/)
    const p=await send(f,process);assert.equal(p.status,200);assert.match(await p.text(),/FC-GUI-PROCESS-RESULT/)
    const c=await send(f,chat);assert.equal(c.status,200);assert.match(await c.text(),/FC-GUI-CHAT-RESULT/)
    const next=await send(f,followup);assert.equal(next.status,200);assert.match(await next.text(),/FC-GUI-CHAT-FOLLOWUP-RESULT/)
    assert.deepEqual(assertWire(f),{validation:1,process:1,chat:2,invalidWire:0,unexpected:0,badAuth:0})
  }finally{await f.close()}
})
test('text fixture rejects nonauthorized, nontext, unvalidated, missing reference or duplicate calls',async()=>{
  const f=await startGuiTextFixture()
  try{
    assert.equal((await send(f,validation,{})).status,401)
    assert.equal((await send(f,validation,headers,'/images/generations')).status,422)
    assert.equal((await send(f,process)).status,422)
    assert.equal((await send(f,{...validation,stream:false})).status,422)
    assert.equal((await send(f,{...validation,max_tokens:1})).status,422)
    assert.equal((await send(f,validation)).status,200)
    assert.equal((await send(f,{...process,max_tokens:500000})).status,422)
    assert.equal((await send(f,{...process,messages:[{role:'system',content:processSystem},{role:'user',content:'no actual webpage reference'}]})).status,422)
    assert.equal((await send(f,process)).status,200)
    assert.equal((await send(f,process)).status,422)
    assert.equal((await send(f,{...chat,messages:[{role:'user',content:chatPrompt}]})).status,422)
    assert.equal((await send(f,chat)).status,200)
    assert.equal((await send(f,{...followup,messages:[...chat.messages,{role:'user',content:chatFollowup}]})).status,422)
    assert.equal((await send(f,followup)).status,200)
    assert.equal((await send(f,followup)).status,422)
    assert.deepEqual(f.state(),{validation:1,process:1,chat:2,invalidWire:9,unexpected:1,badAuth:1})
    assert.throws(()=>assertWire(f),/must be unique/)
  }finally{await f.close()}
})
test('disk receipt enforces manual website, selected model, complete replies and real links',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'fc-gui-ai-')),id='qa',folder=path.join(root,'projects',id)
  try{
    fs.mkdirSync(folder,{recursive:true})
    const ids={webId:'shape:web',processId:'shape:process',chatId:'shape:chat'}
    const wire={validation:1,process:1,chat:2,invalidWire:0,unexpected:0,badAuth:0}
    const fixture={state:()=>wire,webpageURL:'http://127.0.0.1:10001/offline-reference'}
    const web={id:ids.webId,typeName:'shape',type:'node-card',props:{nodeType:'website',config:JSON.stringify({name:webpageName,url:fixture.webpageURL,referenceText:webpageText})}}
    const proc={id:ids.processId,typeName:'shape',type:'node-card',props:{nodeType:'ai-process',config:JSON.stringify({modelKey:'provider::'+modelId,system:processSystem})},meta:{nodeResult:JSON.stringify({kind:'text',text:processOutput})}}
    const chatData={modelKey:'provider::'+modelId,messages:[{role:'user',content:chatPrompt},{role:'assistant',content:chatOutput,completion:'complete'},{role:'user',content:chatFollowup},{role:'assistant',content:chatFollowupOutput,completion:'complete'}]}
    const dialogue={id:ids.chatId,typeName:'shape',type:'node-card',props:{nodeType:'chat',text:JSON.stringify(chatData)}}
    const edge=(from,to)=>({from:{nodeId:from,portId:'out-text'},to:{nodeId:to,portId:'in-text'}})
    const artifact={id:'shape:artifact',typeName:'shape',type:'node-card',props:{nodeType:'text',text:processOutput},meta:{artifactProducerId:ids.processId,artifactProducerPortId:'out-text',artifactDocumentKind:'text',artifactRunId:'gui-run'}}
    const file={meta:{id},tldrawSnapshot:{store:{web,proc,dialogue,artifact}},edges:[edge(ids.webId,ids.processId),edge(ids.processId,ids.chatId)]}
    const write=()=>fs.writeFileSync(path.join(folder,'project.json'),JSON.stringify(file))
    write()
    assert.equal(checkGuiAiProject(root,id,fixture,ids).persistedResults,true)
    artifact.meta.artifactProducerId=ids.chatId;write()
    assert.throws(()=>checkGuiAiProject(root,id,fixture,ids),/invalid AI result artifact/)
    artifact.meta.artifactProducerId=ids.processId
    file.edges.push(edge(ids.processId,artifact.id));write()
    assert.throws(()=>checkGuiAiProject(root,id,fixture,ids))
    file.edges.pop()
    delete file.tldrawSnapshot.store.artifact;write()
    assert.throws(()=>checkGuiAiProject(root,id,fixture,ids))
    file.tldrawSnapshot.store.artifact=artifact;write()
    const e=file.edges.pop();write()
    assert.throws(()=>checkGuiAiProject(root,id,fixture,ids),/missing saved GUI connection/)
    file.edges.push(e)
    chatData.messages[1].completion='streaming';dialogue.props.text=JSON.stringify(chatData);write()
    assert.throws(()=>checkGuiAiProject(root,id,fixture,ids),/missing actual completed assistant reply/)
    chatData.messages[1].completion='complete';dialogue.props.text=JSON.stringify(chatData);write()
    chatData.messages[3].completion='streaming';dialogue.props.text=JSON.stringify(chatData);write()
    assert.throws(()=>checkGuiAiProject(root,id,fixture,ids),/missing actual completed follow-up reply/)
    chatData.messages[3].completion='complete';dialogue.props.text=JSON.stringify(chatData);write()
    proc.meta.nodeResult=JSON.stringify({kind:'text',text:'wrong'});write()
    assert.throws(()=>checkGuiAiProject(root,id,fixture,ids),/Expected values/)
  }finally{fs.rmSync(root,{recursive:true,force:true})}
})

test('opening the chat card exercises modal workbench before switching to floating',async()=>{
  const calls=[]
  const verify=(actual,expected)=>assert.deepEqual(actual,expected)
  const chat={getByRole:(role,opts)=>{
    verify([role,opts],['button',{name:'打开对话',exact:true}])
    return {click:async()=>{calls.push('card open')}}
  }}
  const workbench={
    waitFor:async opts=>{calls.push('modal '+opts.state)},
    getByRole:(role,opts)=>{
      verify([role,opts],['button',{name:'转为悬浮对话窗',exact:true}])
      return {click:async()=>{calls.push('user pop-out')}}
    }
  }
  const floating={waitFor:async opts=>{calls.push('floating '+opts.state)}}
  const page={getByRole:(role,opts)=>{
    assert.equal(role,'dialog');assert.equal(opts.exact,true)
    if(opts.name==='AI 对话')return workbench
    assert.equal(opts.name,'悬浮对话');return floating
  }}
  assert.equal(await openFloatingChatFromCard(page,chat),floating)
  assert.deepEqual(calls,['card open','modal visible','user pop-out','modal hidden','floating visible'])
})
