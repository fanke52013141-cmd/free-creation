'use strict'
// Synthetic localhost only. Holds a real HTTP response until the native
// observer verifies the actual persisted running instance and rejects upgrade.
const http=require('node:http'),assert=require('node:assert/strict')
const TOKEN='QA_V07_LOCAL_ONLY',TAG='QA_V07_HELD_REQUEST',RESULT='QA_V07_HELD_RESULT'
async function heldLocalProvider(){
 const counts={validation:0,started:0,released:0,closedBeforeRelease:0,errors:0},rejected={remote:0,route:0,auth:0,payload:0,model:0,missingTag:0,sequence:0};let held=null,sealed=false
 const requireFixture=(value,kind)=>{if(!value){rejected[kind]++;throw Error('FIXTURE_'+kind.toUpperCase())}}
 const server=http.createServer(async(req,res)=>{try{
  requireFixture(req.socket.remoteAddress==='127.0.0.1','remote');requireFixture(req.method==='POST'&&req.url==='/text/v1/chat/completions','route');requireFixture(req.headers.authorization==='Bearer '+TOKEN,'auth')
  let size=0;const chunks=[];for await(const c of req){size+=c.length;requireFixture(size<=1e6,'payload');chunks.push(c)}
  let input;try{input=JSON.parse(Buffer.concat(chunks).toString('utf8'))}catch{requireFixture(false,'payload')}requireFixture(input?.model==='gpt-4o-mini','model');requireFixture(Array.isArray(input.messages),'payload');const raw=JSON.stringify(input.messages)
  function answer(text){assert(!res.destroyed&&!res.writableEnded);const base={id:'qa-v07-local',created:1,model:'gpt-4o-mini'}
   if(input.stream){const event=(delta,finish_reason)=>JSON.stringify({...base,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]});res.writeHead(200,{'content-type':'text/event-stream'}).end('data: '+event({role:'assistant',content:text},null)+'\n\ndata: '+event({},'stop')+'\n\ndata: [DONE]\n\n')}
   else res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({...base,object:'chat.completion',choices:[{index:0,message:{role:'assistant',content:text},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:2,total_tokens:4}}))
  }
  if(!sealed){requireFixture(!raw.includes(TAG),'sequence');counts.validation++;return answer('OK')}
  requireFixture(raw.includes(TAG),'missingTag');counts.started++;requireFixture(counts.started===1&&held===null,'sequence')
  held={res,answer};res.on('close',()=>{if(!res.writableEnded&&counts.released===0)counts.closedBeforeRelease++})
  // Deliberately no body/header response here. Only release() after observed
  // native ledger/upgrade proof can settle the actual provider request.
 }catch{counts.errors++;if(!res.destroyed&&!res.headersSent)res.writeHead(400).end('QA_FIXTURE_REJECTED')}})
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
 return {baseURL:'http://127.0.0.1:'+server.address().port+'/text/v1',apiKey:TOKEN,
  counts:()=>({...counts,rejected:{...rejected}}),sealValidation(){assert(counts.validation>0&&counts.errors===0&&counts.started===0&&!sealed);sealed=true},isHolding:()=>Boolean(held&&!held.res.destroyed&&!held.res.writableEnded&&counts.released===0),
  release(){assert(this.isHolding(),'synthetic generation no longer held');assert.equal(counts.started,1);counts.released++;held.answer(RESULT)},
  async close(){server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}}
}
module.exports={heldLocalProvider,TAG,RESULT}
