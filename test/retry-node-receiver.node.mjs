import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {pathToFileURL} from 'node:url'
import {resolve} from 'node:path'
// FC_QA_SOURCE is used only by the before/after verifier to load the same production entry at both revisions.
const {aiProcessExecutor}=await import(pathToFileURL(resolve(process.env.FC_QA_SOURCE || '.', 'src/shared/engine/executors/aiProcess.ts')).href)
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- JavaScript native test fixture
const make=(mode,gateway,extra={})=>{
 let writes=0,output=null
 const config=JSON.stringify({modelKey:'fixture::local',system:'local fixture',mode:'json',jsonSchema:{id:'json.any',version:1},retry:{maxRetries:mode==='zero'?0:1,backoffMs:500}})
 const ctx={node:{id:'n',type:'ai-process'},shape:{props:{config},meta:{}},inputs:new Map([['in-text',[{type:'text',value:{kind:'text',text:'offline fixture'},source:{nodeId:'source',portId:'out-text',runId:'r'},createdAt:0}]]]),projectId:'isolated',
 providers:[{id:'fixture',models:[{id:'local',name:'local',providerId:'fixture',modality:'text'}]}],
 signal:{cancelled:false},gateway,updateProps(){return undefined},updateResult(v){writes++;output=v},...extra}
 return {ctx,writes:()=>writes,output:()=>output}
}
for(const scenario of ['valid','running-id-lost','delta-reset','delta-contradiction','503','bad-json-granted','bad-json-not-granted','zero',
 'loop','composite','controlled','same-error-text','wrong-terminal','known-no-send','plain-429','cancel-backoff']){
 test('real AI executor with unique local HTTP receipts: '+scenario,async t=>{
  const ids=[],requests=[],facts=[],consents=[];let attempts=0, listener,cancelled=false
  const server=createServer((req,res)=>{
   ids.push('original-'+(ids.length+1))
   if(ids.length>1||['valid','known-no-send'].includes(scenario))return res.end('{"id":7}')
   if(scenario==='running-id-lost')return req.socket.destroy()
   if(scenario==='503'||scenario==='plain-429'){res.writeHead(scenario==='503'?503:429);return res.end('busy')}
   if(['delta-reset','delta-contradiction'].includes(scenario)){res.write('{');setTimeout(()=>res.destroy(),15);return}
   if(['same-error-text','wrong-terminal'].includes(scenario)){res.writeHead(500);return res.end('模型返回的不是合法 JSON')}
   res.end('invalid')
  })
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r))})
  const uri='http://127.0.0.1:'+server.address().port
  const gateway={
   onEvent(fn){listener=fn;return()=>{if(listener===fn)listener=undefined}},
   chatCancel:async()=>({ok:true,data:true}),
   async chatStart(input){
    const n=++attempts,taskId='local-'+n,cb=listener
    requests.push([n,taskId,input.diagnostics?.requestId])
    if(n===1&&['known-no-send','cancel-backoff'].includes(scenario)){
     queueMicrotask(()=>{cb({taskId,kind:'chat-error',error:'本地准入繁忙',dispatchEvidence:'local-not-sent'});
       if(scenario==='cancel-backoff')setTimeout(()=>{cancelled=true},25)})
     return {ok:true,data:{taskId}}
    }
    if(scenario==='running-id-lost'&&n===1){await fetch(uri,{method:'POST'});throw Error('lost IPC acknowledgement')}
    void (async()=>{
     try{const res=await fetch(uri,{method:'POST'});const reader=res.body.getReader()
      if(scenario==='wrong-terminal')cb({kind:'chat-done',taskId:'unrelated-receipt'})
      if(!res.ok){let message='';while(true){const {value,done}=await reader.read();if(done)break;message+=new TextDecoder().decode(value)}
       cb({taskId,kind:'chat-error',error:scenario==='503'||scenario==='plain-429'?'HTTP '+res.status:message});return}
      while(true){const {done,value}=await reader.read();if(done)break;cb({taskId,kind:'chat-delta',text:new TextDecoder().decode(value)})}
      cb({taskId,kind:'chat-done'})
     }catch{cb({taskId,kind:'chat-error',error:'ECONNRESET',...(scenario==='delta-contradiction'?{dispatchEvidence:'local-not-sent'}:{})})}
    })()
    return {ok:true,data:{taskId}}
   }
  }
  const env=make(scenario,gateway,{signal:{get cancelled(){return cancelled}},onChatReceipt:v=>facts.push(v),
    confirmCompletedChatRegeneration:async({attempt})=>{consents.push(attempt);return scenario==='bad-json-granted'},
    ...(scenario==='loop'?{iteration:{loopId:'i',itemId:'k',itemRunId:'r'}}:{}),
    ...(scenario==='composite'?{compositeRunContext:{}}:{}),...(scenario==='controlled'?{flowCommand:{projectId:'p',commandId:'c',leaseId:'l'}}:{})})
  const result=await aiProcessExecutor(env.ctx),success=['valid','bad-json-granted','known-no-send'].includes(scenario)
  assert.equal(attempts,['bad-json-granted','known-no-send'].includes(scenario)?2:1, JSON.stringify({status:result.status,reason:result.reason,ids,attempts,consents,facts}))
  assert.equal(ids.length,scenario==='cancel-backoff'?0:scenario==='bad-json-granted'?2:1)
  assert.equal(env.writes(),success?1:0)
  assert.equal(result.status,scenario==='cancel-backoff'?'skipped':success?'done':'failed')
  if(success)assert.deepEqual(JSON.parse(env.output()),{kind:'json',data:{id:7}})
  if(['bad-json-granted','bad-json-not-granted'].includes(scenario))assert.deepEqual(consents,[2])
  else assert.equal(consents.length,0)
  if(attempts>1)assert.equal(new Set(requests.map(x=>x[2])).size,1)
 })
}
