import {it,expect,vi} from 'vitest'
import {createServer} from 'node:http'
import {startChat,cancelChat} from '../src/main/gateway/chat'
import {waitForChat} from '../src/shared/engine/helpers'
import {withRetry} from '../src/shared/engine/retry'
import {configureGenerationAdmission} from '../src/main/gateway/generation-admission'
import {DEFAULT_PROJECT_CONCURRENCY} from '../src/shared/engine/generation-concurrency'
import type {GatewayClient} from '../src/shared/engine/gateway-client'
import type {GatewayEvent,ChatStartInput} from '../src/shared/contracts'
const local=vi.hoisted(()=>({url:''}))
vi.mock('electron',()=>({app:{getAppPath:()=>process.cwd()}}))
vi.mock('../src/main/gateway/providers.repo',()=>({getProvider:async()=>({id:'local',specId:'openai',name:'synthetic',baseURL:local.url,apiKey:'fixture-only',models:[]})}))
it.each(['trust-local-refusal','plain-429','cancel-after-refusal'] as const)('sends trusted local evidence only from real pre-dispatch admission: %s',async scenario=>{
 const ids:string[]=[],events:GatewayEvent[]=[],listeners=new Set<(e:GatewayEvent)=>void>()
 let sends=0,reads=0,stopped=false
 const server=createServer((req,res)=>{sends++;req.resume();if(scenario==='plain-429'){res.writeHead(429,{'Content-Type':'application/json'});res.end('{"error":{"message":"limit"}}');return}
  const parts=[{content:'ok'},{}].map((delta,index)=>'data: '+JSON.stringify({id:'owned-source',object:'chat.completion.chunk',created:1,model:'model',choices:[{index:0,delta,finish_reason:index?'stop':null}]})+'\n\n')
  res.writeHead(200,{'content-type':'text/event-stream'});res.end(parts.join('')+'data: [DONE]\n\n')})
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const addr=server.address();if(!addr||typeof addr==='string')throw Error('not bound');local.url='http://127.0.0.1:'+addr.port+'/v1'
 configureGenerationAdmission(()=>{if(++reads===1&&scenario!=='plain-429')throw Object.assign(Error('synthetic DB lock'),{code:'SQLITE_BUSY'});return DEFAULT_PROJECT_CONCURRENCY})
 const g={chatStart:async(input:ChatStartInput)=>{const taskId=startChat(event=>{
   events.push(event);for(const fn of listeners)fn(event)
   if(scenario==='cancel-after-refusal'&&event.kind==='chat-error')setTimeout(()=>{stopped=true},15)
  },input);ids.push(taskId);return {ok:true,data:{taskId}}},
  chatCancel:async(id:string)=>({ok:true,data:cancelChat(id)}),onEvent:(fn:(e:GatewayEvent)=>void)=>{listeners.add(fn);return()=>listeners.delete(fn)}} as GatewayClient
 try{
  const signal={get cancelled(){return stopped}}
  const out=await withRetry(()=>waitForChat(g,{providerId:'local',modelId:'model',projectId:'ephemeral',messages:[{role:'user',content:'local fixture'}],nodeAgent:{kind:'ai-process',nodeId:'n',mode:'text',agent:{skills:[],maxSteps:1}}},signal),{retry:{maxRetries:1,backoffMs:500},signal}).then(value=>({value}),()=>({value:null}))
  expect(out.value).toBe(scenario==='trust-local-refusal'?'ok':null)
  expect(sends).toBe(scenario==='cancel-after-refusal'?0:1)
  expect(new Set(ids).size).toBe(scenario==='trust-local-refusal'?2:1)
  expect(events.filter(e=>e.kind==='chat-error'&&e.dispatchEvidence==='local-not-sent')).toHaveLength(scenario==='plain-429'?0:1)
 }finally{configureGenerationAdmission(()=>DEFAULT_PROJECT_CONCURRENCY);server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()))}
})
