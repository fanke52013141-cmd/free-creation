import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
const {aiProcessExecutor}=await import(pathToFileURL(resolve('src/shared/engine/executors/aiProcess.ts')).href)
test('valid provider JSON followed by a failed receipt sink never offers a second purchase',async t=>{
  const received=[],facts=[],grants=[]
  const server=createServer((_,r)=>{received.push('provider-'+(received.length+1));r.end('{"id":1}')})
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r))})
  let listener,starts=0,writes=0
  const result=await aiProcessExecutor({
    shape:{props:{config:JSON.stringify({modelKey:'local::test',mode:'json',jsonSchema:{id:'json.any',version:1},retry:{maxRetries:1,backoffMs:500}})},meta:{}},
    node:{id:'target',type:'ai-process'},projectId:'temporary-fixture',signal:{cancelled:false},
    inputs:new Map([['in-text',[{value:{kind:'text',text:'fixture'},source:{nodeId:'source',portId:'out-text',runId:'r'},type:'text',createdAt:1}]]]),
    providers:[{id:'local',models:[{id:'test',name:'fixture',modality:'text'}]}],
    gateway:{onEvent:f=>{listener=f;return()=>{}},chatCancel:async()=>({ok:true}),chatStart:async()=>{
      const id='task-'+ ++starts,rep=await fetch('http://127.0.0.1:'+server.address().port,{method:'POST'})
      listener({kind:'chat-delta',taskId:id,text:await rep.text()});listener({kind:'chat-done',taskId:id});return {ok:true,data:{taskId:id}}
    }},
    onChatReceipt:v=>{facts.push(v);if(v==='CHAT_COMPLETED')throw Error('isolated business receipt sink failed after valid JSON')},
    confirmCompletedChatRegeneration:async v=>{grants.push(v);return true},updateProps(){return undefined},updateResult(){writes++}
  })
  assert.deepEqual({received,starts,writes,grants:grants.length,facts,status:result.status},
    {received:['provider-1'],starts:1,writes:0,grants:0,facts:['CHAT_COMPLETED'],status:'failed'})
})
