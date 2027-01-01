'use strict'
// Actual localhost HTTP fixture check only. No product or Windows acceptance.
const test=require('node:test'),assert=require('node:assert/strict'),{heldLocalProvider,TAG,RESULT}=require('./held-local-provider.cjs')
test('real localhost response cannot complete before explicit release and settles once',async()=>{
 const f=await heldLocalProvider();try{
  const request=content=>fetch(f.baseURL+'/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+f.apiKey,'Content-Type':'application/json'},body:JSON.stringify({model:'gpt-4o-mini',messages:[{role:'user',content}]})})
  const validation=await request('validation');assert.equal((await validation.json()).choices[0].message.content,'OK');f.sealValidation()
  let done=false;const actual=request(TAG).then(async r=>{done=true;return(await r.json()).choices[0].message.content})
  const deadline=Date.now()+3000;while(!f.isHolding()&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20))
  assert(f.isHolding());assert.equal(done,false);assert.deepEqual(f.counts(),{validation:1,started:1,released:0,closedBeforeRelease:0,errors:0,rejected:{remote:0,route:0,auth:0,payload:0,model:0,missingTag:0,sequence:0}});f.release();assert.equal(await actual,RESULT);assert.equal(f.isHolding(),false);assert.deepEqual(f.counts(),{validation:1,started:1,released:1,closedBeforeRelease:0,errors:0,rejected:{remote:0,route:0,auth:0,payload:0,model:0,missingTag:0,sequence:0}});assert.throws(()=>f.release())
 }finally{await f.close()}
})

test('missing tag after validated setup is counted as rejection, never a held request or validation success',async()=>{
 const f=await heldLocalProvider();try{const send=content=>fetch(f.baseURL+'/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+f.apiKey,'Content-Type':'application/json'},body:JSON.stringify({model:'gpt-4o-mini',messages:[{role:'user',content}]})});assert.equal((await send('validation')).status,200);f.sealValidation();assert.equal((await send('unmarked generation')).status,400);assert.equal(f.counts().validation,1);assert.equal(f.counts().errors,1);assert.equal(f.counts().rejected.missingTag,1);assert.equal(f.counts().started,0);assert.equal(f.isHolding(),false)}finally{await f.close()}
})
