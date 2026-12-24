'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const h=require('./gui-media-provider.cjs')
const videoBody=(formal)=>({model:h.videoId,content:[{type:'text',text:formal?h.videoPrompt:h.videoValidationPrompt}],ratio:'16:9',duration:formal?10:4,resolution:formal?'720p':'480p',generate_audio:false})
const speechBody=formal=>({model:h.speechId,text_prompt:formal?h.speechPrompt:h.speechValidationPrompt,audio_config:{format:'wav'}})
const postVideo=(f,b)=>fetch(f.origin+h.taskPath,{method:'POST',headers:{authorization:'Bearer '+h.fakeVideo,'content-type':'application/json'},body:JSON.stringify(b)})
const postSpeech=(f,b)=>fetch(f.origin+h.speechPath,{method:'POST',headers:{'X-Api-Key':h.fakeSpeech,'X-Api-Request-Id':'synthetic-id','content-type':'application/json'},body:JSON.stringify(b)})
test('loopback fixture admits one explicit validation and one correct formal media request per model; download is anonymous',async()=>{
  const video=Buffer.from('fixture-video-bytes'),speech=Buffer.from('fixture-speech-bytes')
  const f=await h.startGuiMediaProviderFixture(video,speech)
  try{
    assert.deepEqual(await (await postVideo(f,videoBody(false))).json(),{id:h.validTask,status:'queued'})
    assert.deepEqual(await (await postSpeech(f,speechBody(false))).json(),{code:0,audio:speech.toString('base64')})
    h.assertConfiguredWire(f)
    assert.deepEqual(await (await postVideo(f,videoBody(true))).json(),{id:h.formalTask,status:'queued'})
    const poll=await fetch(f.origin+h.taskPath+'/'+h.formalTask,{headers:{authorization:'Bearer '+h.fakeVideo}})
    assert.equal(poll.status,200)
    const result=await poll.json()
    assert.equal(result.content.video_url,f.origin+h.downloadPath)
    assert.ok(Buffer.from(await (await fetch(result.content.video_url)).arrayBuffer()).equals(video))
    assert.deepEqual(await (await postSpeech(f,speechBody(true))).json(),{code:0,audio:speech.toString('base64')})
    h.assertGeneratedWire(f)
  }finally{await f.close()}
})
test('rejects premature generation, text-route probing, validation-task polling and credentialed downloads',async()=>{
  const f=await h.startGuiMediaProviderFixture(Buffer.from('v'),Buffer.from('a'))
  try{
    assert.equal((await postVideo(f,videoBody(true))).status,422)
    assert.equal((await fetch(f.origin+'/v1/chat/completions',{method:'POST'})).status,422)
    assert.equal((await fetch(f.origin+h.taskPath+'/'+h.validTask,{headers:{authorization:'Bearer '+h.fakeVideo}})).status,422)
    assert.equal((await fetch(f.origin+h.downloadPath,{headers:{authorization:'Bearer '+h.fakeVideo}})).status,401)
    assert.deepEqual(f.state(),{videoValidation:0,videoGeneration:0,videoPoll:0,videoDownload:0,speechValidation:0,speechGeneration:0,unexpected:2,badAuth:1,invalidWire:1})
    assert.throws(()=>h.assertConfiguredWire(f))
  }finally{await f.close()}
})
test('rejects extra reference content, wrong video size, and non-WAV speech',()=>{
  assert.throws(()=>h.assertSeedanceBody({...videoBody(true),content:[...videoBody(true).content,{type:'image_url'}]},true))
  assert.throws(()=>h.assertSeedanceBody({...videoBody(true),resolution:'1080p'},true))
  assert.throws(()=>h.assertSpeechBody({...speechBody(true),audio_config:{format:'mp3'}},true))
  assert.throws(()=>h.assertSpeechBody({...speechBody(true),references:['fixture']},true))
})
test('saved result receipt verifies real chosen model, prompt and media parameters',()=>{
  const receipt={videoNode:'shape:v',speechNode:'shape:s',videoAsset:{id:'v',path:'projects/p/media/v.mp4'},speechAsset:{id:'s',path:'projects/p/media/s.wav'}}
  const shape=(id,nodeType,text,config,asset)=>({id,typeName:'shape',type:'node-card',props:{nodeType,text,config:JSON.stringify(config)},meta:{nodeResult:JSON.stringify({results:[{mediaId:asset.id,mediaPath:asset.path}]})}})
  const v=shape(receipt.videoNode,'video',h.videoPrompt,{modelKey:'video::'+h.videoId,params:{ratio:'16:9',duration:10,resolution:'720p',generateAudio:false}},receipt.videoAsset)
  const s=shape(receipt.speechNode,'speech',h.speechPrompt,{backend:'volc',modelId:h.speechId,format:'wav',providerId:'speech'},receipt.speechAsset)
  const file={tldrawSnapshot:{store:{v,s}}}
  assert.deepEqual(h.verifySavedProviderResult(file,receipt),{selectedModelsPersisted:true,promptsPersisted:true,parametersPersisted:true})
  v.props.text='wrong'
  assert.throws(()=>h.verifySavedProviderResult(file,receipt))
})
