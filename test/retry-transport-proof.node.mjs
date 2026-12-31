import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import * as retry from '../src/shared/engine/retry.ts'

// Independent receiver, not a mocked SDK request counter. No credentials, no external network.
for (const failure of ['lost-ack','delta-reset','503','timeout','same-error-text','control-valid']) {
  test('paid request receipt boundary: '+failure,async t=>{
    const records=[]
    const server=createServer((req,res)=>{
      assert.equal(req.method,'POST')
      records.push('original-'+(records.length+1))
      if(records.length>1 || failure==='control-valid') return res.end('{"ok":true}')
      if(failure==='lost-ack') return req.socket.destroy()
      if(failure==='delta-reset') {res.write('{"part":');setTimeout(()=>res.destroy(),12);return}
      if(failure==='503'){res.writeHead(503);return res.end('transient')}
      if(failure==='same-error-text'){res.writeHead(500);return res.end('模型返回的不是合法 JSON')}
      // The peer received the POST before the client stopped waiting.
    })
    await new Promise(r=>server.listen(0,'127.0.0.1',r))
    t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r))})
    const uri='http://127.0.0.1:'+server.address().port
    // eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- JavaScript local receiver test
    const send=async()=>{
      const res=await fetch(uri,{method:'POST',body:'local-test',signal:AbortSignal.timeout(250)})
      const body=await res.text()
      if(!res.ok)throw Error(failure==='same-error-text'?body:'HTTP '+res.status)
      return JSON.parse(body)
    }
    const result=await retry.withRetry(send,{retry:{maxRetries:1,backoffMs:1},signal:{cancelled:false}}).then(value=>({value}),error=>({error:error.message}))
    assert.deepEqual(records,['original-1'])
    if(failure==='control-valid')assert.deepEqual(result.value,{ok:true})
    else assert.ok(result.error && !result.value)
  })
}

for(const [scenario,fact,authorize,count,expected] of [
 ['unverified-provider-text',null,true,1,false],
 ['known-local-refusal','local-not-sent',false,2,true],
 ['completed-without-extra-consent','completed-invalid',false,1,false],
 ['completed-with-new-consent','completed-invalid',true,2,true]
]){
 test('structured evidence: '+scenario,async()=>{
    let calls=0,consents=0
    const result=await retry.withRetry(async()=>{
      ++calls
      if(calls===1)throw fact?new retry.ChatRetryFact(fact,'unknown'):Error('模型返回为空')
      return 'ok'
    },{signal:{cancelled:false},retry:{maxRetries:1,backoffMs:1},
      authorizeRegeneration:async next=>{assert.equal(next,2);consents++;return authorize}
    }).then(x=>x==='ok',()=>false)
    assert.equal(calls,count);assert.equal(result,expected)
    assert.equal(consents,fact==='completed-invalid'?1:0)
  })
}
