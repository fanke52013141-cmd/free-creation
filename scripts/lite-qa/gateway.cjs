'use strict'
const assert = require('node:assert/strict')
const http = require('node:http')
const { api } = require('./native-utils.cjs')
const wait = ms => new Promise(r=>setTimeout(r,ms))
async function until(f, label, timeout=25000) {
  const deadline=Date.now()+timeout
  for (;;) { if(await f()) return; if(Date.now()>deadline) throw Error('Timed out: '+label); await wait(80) }
}
async function gatewayCase(page,id,root,modelNodeIds) {
  // No keys from the environment. Only the local, ephemeral fixture receives this literal.
  const fake='not-a-credential-local-fixture'
  let discovery=0, seen=0, entered=0, peak=0
  const held = []
  const images=require('./image-endpoint.cjs').imageEndpoint()
  const srv=http.createServer((req,res)=>{
    let total=0;const chunks=[]
    req.on('data',b=>{total+=b.length;if(total>2*1024*1024){req.destroy();return}chunks.push(b)})
    req.on('end',async()=>{
      if(req.headers.authorization!=='Bearer '+fake){res.writeHead(401).end();return}
      if(req.method==='GET' && req.url==='/v1/models'){
        discovery++;res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({data:[{id:'local-text-fixture'}]}));return
      }
      if(['/v1/images/generations','/v1/images/edits'].includes(req.url)){
        try{
          const output=await images.handle(req.method,req.url,req.headers,Buffer.concat(chunks))
          res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(output))
        }catch{res.writeHead(422,{'content-type':'application/json'}).end('{"error":{"message":"unexpected fixture wire format"}}')}
        return
      }
      if(req.method!=='POST'||req.url!=='/v1/chat/completions'){res.writeHead(404).end();return}
      seen++; entered++; peak=Math.max(peak,entered)
      const done=()=>{
        if(res.destroyed||res.writableEnded)return
        const chunks=[{content:'FC-LITE-OK'},{}].map((delta,i)=>'data: '+JSON.stringify({id:'fc-local',object:'chat.completion.chunk',created:1,model:'local-text-fixture',choices:[{index:0,delta,finish_reason:i?'stop':null}]})+'\n\n').join('')
        res.writeHead(200,{'content-type':'text/event-stream'}).end(chunks+'data: [DONE]\n\n')
      }
      res.once('close',()=>{entered--})
      held.push(done)
    })
  })
  await new Promise((resolve,reject)=>{srv.once('error',reject);srv.listen(0,'127.0.0.1',resolve)})
  try{
    const setup={name:'Local acceptance model',specId:'openai',baseURL:'http://127.0.0.1:'+srv.address().port+'/v1',apiKey:fake,models:[{id:'local-text-fixture',modality:'text'},{id:'gpt-image-1',modality:'image'}]}
    const test=await api(page,'gateway.testProvider',setup)
    assert.deepEqual(test.models,['local-text-fixture']);assert.equal(discovery,1)
    const provider=await api(page,'gateway.saveProvider',setup)
    const visible=await api(page,'gateway.listProviders')
    assert.ok(visible.some(p=>p.id===provider.id))
    assert.ok(!JSON.stringify(visible).includes(fake),'secret returned by provider listing')
    // Subscribe through the shipped preload and collect only ephemeral public test events.
    await page.evaluate(()=>{
      window.__liteQaEvents=[]
      window.__liteQaDetach=window.api.gateway.onEvent(e=>window.__liteQaEvents.push(e))
    })
    const imageWire=await images.run(page,id,root,provider.id)
    const ids=[]
    const localAgents=[
      {kind:'chat',nodeId:modelNodeIds.chat,sessionId:'qa-session',agent:{skills:[],maxSteps:1}},
      {kind:'ai-process',nodeId:modelNodeIds['ai-process'],mode:'text',agent:{skills:[],maxSteps:1}}
    ]
    for(let k=0;k<3;k++){
      if(k===2)await until(()=>seen===2,'two actual Pi requests reach fixture')
      const info=await api(page,'gateway.chatStart',{projectId:id,providerId:provider.id,modelId:'local-text-fixture',messages:[{role:'user',content:'offline-fixture-'+k}],nodeAgent:localAgents[k%2]})
      ids.push(info.taskId)
    }
    await until(()=>page.evaluate(j=>window.__liteQaEvents.some(e=>e.kind==='chat-queue'&&e.taskId===j&&e.phase==='queued'),ids[2]),'third request queued')
    assert.equal(await api(page,'gateway.chatCancel',ids[2]),true)
    held.splice(0).forEach(f=>f())
    await until(()=>page.evaluate(accepted=>accepted.every(id=>window.__liteQaEvents.some(e=>e.kind==='chat-done'&&e.taskId===id)),ids.slice(0,2)),'accepted streams finish')
    const out=await page.evaluate(()=>window.__liteQaEvents)
    for(const id of ids.slice(0,2)) assert.equal(out.filter(e=>e.kind==='chat-delta'&&e.taskId===id).map(e=>e.text).join(''),'FC-LITE-OK')
    assert.equal(seen,2);assert.equal(peak,2)
    return {modelDiscoveryRequests:discovery,submitted:3,atLocalProvider:seen,completed:2,cancelledWhileQueued:1,peak,piNodeGatewayKinds:['chat','ai-process'],imageWire}
  }finally{
    held.forEach(f=>f())
    await page.evaluate(()=>{window.__liteQaDetach?.();delete window.__liteQaDetach;delete window.__liteQaEvents}).catch(()=>{})
    await new Promise(r=>{srv.close(r);srv.closeAllConnections()})
  }
}
module.exports={gatewayCase,until}
