'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {installToapis}=require('./gui-toapis.cjs')
const ids=['gemini-2.5-flash-image-preview','gpt-image-2-vip']
const base='https://api.toapis.cn/v1', key='synthetic-not-a-credential', prompt='local test bottle'
const bytes=Buffer.from('offline fixture bytes')
function create(){
  const orig=globalThis.fetch
  let bypass=0, guard
  const original=()=>{bypass++;throw Error('unmocked traffic')}
  globalThis.fetch=original
  const net={fetch:original}
  const session={defaultSession:{webRequest:{onBeforeRequest:(_,cb)=>{guard=cb}}}}
  installToapis({net,session},{base,key,prompt,models:ids,b64:Object.fromEntries(ids.map(id=>[id,bytes.toString('base64')]))})
  return {net,guard,bypass:()=>bypass,restore:()=>{delete globalThis.__fcQaToapis;globalThis.fetch=orig}}
}
const headers={authorization:'Bearer '+key,'content-type':'application/json'}
const post=(id,txt,extra={})=>({method:'POST',headers,body:JSON.stringify({
  model:id,prompt:txt,size:'1:1',n:1,...(id===ids[0]?{metadata:{resolution:'1K'}}:{quality:'low',resolution:'1k',response_format:'url'}),...extra
})})
test('image QA counts validation and real generation separately; both signatures and all statuses are exact',async()=>{
  const f=create()
  try{
    for(const id of ids){
      const url=base+'/images/generations'
      const accepted=await (await globalThis.fetch(url,post(id,'probe'))).json()
      assert.equal(accepted.status,'queued');assert.equal(accepted.id,'verify_'+id)
      const task=await (await f.net.fetch(url,post(id,prompt))).json()
      const poll=url+'/'+task.id
      assert.equal((await (await f.net.fetch(poll,{headers})).json()).status,'in_progress')
      const done=await (await f.net.fetch(poll,{headers})).json()
      assert.equal(done.status,'completed')
      const out=await f.net.fetch(done.result.data[0].url)
      assert.equal(out.status,200);assert.deepEqual(Buffer.from(await out.arrayBuffer()),bytes)
    }
    assert.deepEqual(globalThis.__fcQaToapis.state,{models:Object.fromEntries(ids.map(m=>[m,{verified:1,generated:1,polls:2,downloads:1}])),invalid:0,blocked:0})
    assert.equal(f.bypass(),0)
  }finally{f.restore()}
})
test('image QA refuses mismatched model requests, repeated submissions, validation-result reuse, and credential forwarding',async()=>{
  const f=create()
  try{
    const url=base+'/images/generations'
    assert.equal((await f.net.fetch(url,post(ids[0],prompt))).status,422)
    assert.equal((await f.net.fetch(url,post(ids[0],'probe',{quality:'low'}))).status,422)
    assert.equal((await f.net.fetch(url,post(ids[1],'probe',{quality:'high'}))).status,422)
    assert.equal((await f.net.fetch(url,post(ids[0],'probe'))).status,200)
    assert.equal((await f.net.fetch(url,post(ids[0],'probe'))).status,422)
    assert.equal((await f.net.fetch(url,post(ids[0],prompt))).status,200)
    assert.equal((await f.net.fetch(url,post(ids[0],prompt))).status,422)
    const poll=url+'/task_'+ids[0]
    await f.net.fetch(poll,{headers});const done=await (await f.net.fetch(poll,{headers})).json()
    assert.equal((await f.net.fetch(done.result.data[0].url,{headers})).status,422)
    assert.equal((await globalThis.fetch('https://example.invalid/not-expected')).status,422)
    f.guard({url:'https://api.toapis.cn/bypass'},r=>assert.deepEqual(r,{cancel:true}))
    assert.equal(f.bypass(),0)
  }finally{f.restore()}
})
