'use strict'
const {test}=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {startGuiImageFixture,assertWire,checkGuiImageProject,checkExactRelayRatioOnDisk,verifyExactRatioTrigger,exactRatioCases,installExactRelayTransport,modelId,prompt,validationPrompt}=require('./gui-image.cjs')
const key='not-a-credential-local-fixture'
const request={model:modelId,prompt,n:1,size:'1024x1024'}
const fixturePng=path.join(__dirname,'../../qa-fixtures/media/images/I-P.png')
test('exact relay native harness transport is synthetic, denies network bypass and duplicate generation',async()=>{
  const url='https://api.999555999.com/v1/images/generations'
  const b64=fs.readFileSync(fixturePng).toString('base64')
  const cases=[{ratio:'16:9',prompt:'landscape'},{ratio:'4:3',prompt:'native fallback'}]
  const exactValidationPrompt='One blue ceramic cup on white, no lettering.'
  let originalCalls=0,guard
  const net={fetch:()=>{originalCalls++;throw new Error('unexpected real transport')}}
  const originalGlobalFetch=globalThis.fetch
  globalThis.fetch=()=>{originalCalls++;throw new Error('unexpected real global transport')}
  const session={defaultSession:{webRequest:{onBeforeRequest:(filter,callback)=>{
    assert.deepEqual(filter,{urls:['http://*/*','https://*/*']});guard=callback
  }}}}
  const opts=(p,size)=>({method:'POST',redirect:'error',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({model:modelId,n:1,prompt:p,size})})
  const send=(p)=>net.fetch(url,opts(p,'1536x1024'))
  try{
    installExactRelayTransport({net,session},{url,model:modelId,key,cases,b64,validationPrompt:exactValidationPrompt})
    const probe=await globalThis.fetch(url,opts(exactValidationPrompt,'1024x1024'))
    assert.equal(probe.status,200)
    assert.deepEqual(await probe.json(),{data:[{b64_json:b64}]})
    for(const item of cases){
      const res=await send(item.prompt)
      assert.equal(res.status,200)
      assert.deepEqual(await res.json(),{data:[{b64_json:b64}]})
    }
    assert.deepEqual(globalThis.__fcQaExactRelay.state,{requests:3,validation:1,generation:2,invalid:0,blockedNetwork:0,completed:['16:9','4:3']})
    assert.equal((await send(cases[0].prompt)).status,422)
    assert.equal((await globalThis.fetch(url,opts(exactValidationPrompt,'1024x1024'))).status,422)
    guard({url:'http://127.0.0.1:12345/fixture'},result=>assert.deepEqual(result,{cancel:false}))
    guard({url},result=>assert.deepEqual(result,{cancel:true}))
    guard({url:'https://unrelated.example.invalid/'},result=>assert.deepEqual(result,{cancel:true}))
    await assert.rejects(globalThis.fetch('https://unrelated.example.invalid/'),/blocked non-loopback/)
    assert.deepEqual(globalThis.__fcQaExactRelay.state,{requests:5,validation:1,generation:3,invalid:2,blockedNetwork:3,completed:['16:9','4:3']})
    assert.equal(originalCalls,0)
  }finally{delete globalThis.__fcQaExactRelay;globalThis.fetch=originalGlobalFetch}
})
test('local image-only fixture validates real discovery and image JSON, returns existing PNG',async()=>{
  const f=await startGuiImageFixture()
  const headers={Authorization:'Bearer '+key,'Content-Type':'application/json'}
  try{
    const model=await fetch(f.baseURL+'/models',{headers})
    assert.equal(model.status,200)
    assert.deepEqual((await model.json()).data,[{id:modelId,object:'model'}])
    const validation=await fetch(f.baseURL+'/images/generations',{method:'POST',headers,body:JSON.stringify({model:modelId,prompt:validationPrompt,n:1})})
    assert.equal(validation.status,200)
    assert.deepEqual(Buffer.from((await validation.json()).data[0].b64_json,'base64'),fs.readFileSync(fixturePng))
    assert.deepEqual(f.state(),{discovery:1,validation:1,generation:0,unexpected:0,badAuth:0,invalidWire:0})
    const image=await fetch(f.baseURL+'/images/generations',{method:'POST',headers,body:JSON.stringify(request)})
    assert.equal(image.status,200)
    assert.deepEqual(Buffer.from((await image.json()).data[0].b64_json,'base64'),fs.readFileSync(fixturePng))
    assert.deepEqual(assertWire(f),{discovery:1,validation:1,generation:1,unexpected:0,badAuth:0,invalidWire:0})
  }finally{await f.close()}
})
test('fixture rejects non-image route, wrong authentication and incorrect image payload',async()=>{
  const f=await startGuiImageFixture()
  const headers={Authorization:'Bearer '+key,'Content-Type':'application/json'}
  try{
    assert.equal((await fetch(f.baseURL+'/models')).status,401)
    assert.equal((await fetch(f.baseURL+'/chat/completions',{method:'POST',headers,body:'{}'})).status,422)
    assert.equal((await fetch(f.baseURL+'/images/generations',{method:'POST',headers,body:JSON.stringify({...request,model:'text'})})).status,422)
    assert.equal((await fetch(f.baseURL+'/images/generations',{method:'POST',headers,body:JSON.stringify(request)})).status,422)
    assert.equal((await fetch(f.baseURL+'/images/generations',{method:'POST',headers,body:JSON.stringify({model:modelId,prompt:validationPrompt,n:2})})).status,422)
    assert.deepEqual(f.state(),{discovery:0,validation:0,generation:0,unexpected:1,badAuth:1,invalidWire:3})
    assert.throws(()=>assertWire(f),/GUI must use exactly one validation/)
  }finally{await f.close()}
})
test('disk receipt checks actual saved model identity, result binding and PNG bytes',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'fc-lite-gui-image-test-')),id='qa'
  const folder=path.join(root,'projects',id),mediaPath='projects/'+id+'/media/result.png'
  try{
    fs.mkdirSync(path.dirname(path.join(root,mediaPath)),{recursive:true})
    fs.copyFileSync(fixturePng,path.join(root,mediaPath))
    const props={nodeType:'image-gen',text:prompt,config:JSON.stringify({modelKey:'provider::'+modelId,providerKey:'provider',count:1,aspectRatio:'1:1'})}
    const result={mediaId:'result',mediaPath}
    const gen={typeName:'shape',type:'node-card',props,meta:{nodeResult:JSON.stringify({results:[result]})}}
    const image={typeName:'shape',type:'node-card',props:{nodeType:'image',...result}}
    const write=()=>fs.writeFileSync(path.join(folder,'project.json'),JSON.stringify({meta:{id},tldrawSnapshot:{store:{gen,image}}}))
    write()
    assert.equal(checkGuiImageProject(root,id).artifactMatchesResult,true)
    props.config=JSON.stringify({modelKey:'provider::text',providerKey:'provider',count:1,aspectRatio:'1:1'})
    write();assert.throws(()=>checkGuiImageProject(root,id),/selected GUI model did not persist/)
    props.config=JSON.stringify({modelKey:'provider::'+modelId,providerKey:'provider',count:1,aspectRatio:'1:1'})
    gen.meta.nodeResult=JSON.stringify({results:[{mediaId:'different',mediaPath}]})
    write();assert.throws(()=>checkGuiImageProject(root,id),/result and image node/)
    gen.meta.nodeResult=JSON.stringify({results:[result]})
    write();fs.truncateSync(path.join(root,mediaPath),10)
    assert.throws(()=>checkGuiImageProject(root,id),/persisted byte-for-byte/)
  }finally{fs.rmSync(root,{recursive:true,force:true})}
})

test('every exact relay UI ratio receipt preserves request size and explicit crop, native clears it',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'fc-lite-exact-ratio-test-')),id='qa'
  const folder=path.join(root,'projects',id)
  fs.mkdirSync(folder,{recursive:true})
  try{
    assert.deepEqual(exactRatioCases.map(x=>x.ratio).sort(),['1:1','16:9','21:9','3:4','4:3','9:16'].sort())
    for(const item of exactRatioCases){
      const modelKey='provider::gpt-image-2.5'
      const config={modelKey,providerKey:'provider',count:1,aspectRatio:item.ratio,size:item.size,...(item.crop?{localCropAspectRatio:item.crop}:{})}
      const write=()=>fs.writeFileSync(path.join(folder,'project.json'),JSON.stringify({meta:{id},tldrawSnapshot:{store:{
        gen:{typeName:'shape',type:'node-card',props:{nodeType:'image-gen',config:JSON.stringify(config)}}
      }}}))
      write()
      assert.equal(checkExactRelayRatioOnDisk(root,id,item).localCrop,item.crop??null)
      // Visible default dropdowns without explicit stored identity are not
      // sufficient. Reproduce the real package gate failure and asymmetric
      // provider/key drift, even when the ratio itself is correct.
      config.modelKey=''
      write();assert.throws(()=>checkExactRelayRatioOnDisk(root,id,item),/model identity lost on save/)
      config.modelKey=modelKey
      config.providerKey=''
      write();assert.throws(()=>checkExactRelayRatioOnDisk(root,id,item),/provider identity lost on save/)
      config.providerKey='different-provider'
      write();assert.throws(()=>checkExactRelayRatioOnDisk(root,id,item),/identities disagree on save/)
      config.providerKey='provider'
      verifyExactRatioTrigger(item.label,item)
      if(item.crop){
        assert.throws(()=>verifyExactRatioTrigger(item.ratio,item),/distinguish local crops/)
        delete config.localCropAspectRatio
        write();assert.throws(()=>checkExactRelayRatioOnDisk(root,id,item),/missing explicit local crop/)
        config.localCropAspectRatio=item.crop
      }else{
        config.localCropAspectRatio='16:9'
        write();assert.throws(()=>checkExactRelayRatioOnDisk(root,id,item),/old local crop intent/)
        delete config.localCropAspectRatio
      }
      config.size='auto'
      write();assert.throws(()=>checkExactRelayRatioOnDisk(root,id,item),/Expected values/)
      config.size=item.size
      config.resolution='2k'
      write();assert.throws(()=>checkExactRelayRatioOnDisk(root,id,item),/unsupported exact relay parameter/)
    }
  }finally{fs.rmSync(root,{recursive:true,force:true})}
})
