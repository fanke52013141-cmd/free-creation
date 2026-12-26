'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {singleNewAsset,verifySavedMediaGraph,compareTimelineSpeech}=require('./gui-media.cjs')

function graphFixture(){
  const asset=(id,kind)=>({id,kind,path:'projects/p/media/'+id})
  const receipt={
    videoSource:'shape:v',audioSource:'shape:a',frameNode:'shape:f',clipNode:'shape:c',extractNode:'shape:e',
    adjustment:'shape:j',trimNode:'shape:t',timeline:'shape:l',
    imported:{video:asset('source-video','video'),audio:asset('source-audio','audio')},
    frame:asset('frame','image'),clip:asset('clip','video'),extracted:asset('extracted','audio'),adjusted:asset('adjusted','audio'),
    trimmed:asset('trimmed','audio'),composed:asset('timeline','video')
  }
  const store={}
  const shape=(id,nodeType,props={},meta={})=>{
    store[id]={id,typeName:'shape',type:'node-card',props:{nodeType,...props},meta}
    return store[id]
  }
  const media=(id,type,a)=>shape(id,type,{mediaId:a.id,mediaPath:a.path})
  const processor=(id,type,a,config={},text='')=>{
    shape(id,type,{config:JSON.stringify(config),text},{nodeResult:JSON.stringify({results:[{mediaId:a.id,mediaPath:a.path}]})})
    media('shape:asset-'+a.id,a.kind==='video'?'video-asset':a.kind,a)
  }
  media(receipt.videoSource,'video-asset',receipt.imported.video)
  media(receipt.audioSource,'audio',receipt.imported.audio)
  processor(receipt.frameNode,'video-frame',receipt.frame,{mode:'custom',timeMs:500,format:'png'})
  processor(receipt.clipNode,'video-clip',receipt.clip,{startMs:600,endMs:4800,keepVideo:true,includeAudio:false})
  processor(receipt.extractNode,'video-clip',receipt.extracted,{startMs:0,endMs:3000,keepVideo:false,keepAudio:true,extractVocals:false,audioFormat:'wav'})
  processor(receipt.adjustment,'sound-adjust',receipt.adjusted,{mode:'rate',rate:1.2,volumePercent:85})
  processor(receipt.trimNode,'silence-trim',receipt.trimmed,{engine:'silence',marginMs:70,keepGapMs:100})
  processor(receipt.timeline,'timeline',receipt.composed,{},JSON.stringify({
    clips:[{mediaId:receipt.clip.id,kind:'video',trackId:'track-video',startMs:0},{mediaId:receipt.adjusted.id,kind:'audio',trackId:'track-audio',startMs:0}]
  }))
  const edge=(a,b,o,i)=>({from:{nodeId:a,portId:o},to:{nodeId:b,portId:i}})
  const file={tldrawSnapshot:{store},edges:[
    edge(receipt.videoSource,receipt.frameNode,'out-video','in-video'),
    edge(receipt.videoSource,receipt.clipNode,'out-video','in-video'),
    edge(receipt.videoSource,receipt.extractNode,'out-video','in-video'),
    edge(receipt.audioSource,receipt.adjustment,'out-audio','in-audio'),
    edge(receipt.audioSource,receipt.trimNode,'out-audio','in-audio')
  ]}
  return {file,receipt}
}
test('accepts a complete media graph with distinct artifact cards and all five real GUI connections',()=>{
  const {file,receipt}=graphFixture()
  assert.deepEqual(verifySavedMediaGraph(file,receipt),{savedNodes:true,edgesVerified:5,placedTracks:2,persistedConfig:true})
})
test('rejects missing edge, missing card, wrong parameter, wrong result, same track and unaligned clips',()=>{
  for(const mutate of [
    ({file})=>file.edges.pop(),
    ({file,receipt})=>{file.edges=file.edges.filter(e=>e.to.nodeId!==receipt.extractNode)},
    ({file,receipt})=>{const row=file.tldrawSnapshot.store[receipt.extractNode];row.props.config=JSON.stringify({...JSON.parse(row.props.config),extractVocals:true})},
    ({file})=>delete file.tldrawSnapshot.store['shape:asset-frame'],
    ({file,receipt})=>file.tldrawSnapshot.store[receipt.frameNode].props.config=JSON.stringify({mode:'first',timeMs:0,format:'png'}),
    ({file,receipt})=>file.tldrawSnapshot.store[receipt.trimNode].meta.nodeResult=JSON.stringify({results:[{mediaId:'incorrect',mediaPath:'incorrect'}]}),
    ({file,receipt})=>{const row=file.tldrawSnapshot.store[receipt.timeline];const data=JSON.parse(row.props.text);data.clips[1].trackId=data.clips[0].trackId;row.props.text=JSON.stringify(data)},
    ({file,receipt})=>{const row=file.tldrawSnapshot.store[receipt.timeline];const data=JSON.parse(row.props.text);data.clips[1].startMs=800;row.props.text=JSON.stringify(data)}
  ]){
    const fixture=graphFixture();mutate(fixture)
    assert.throws(()=>verifySavedMediaGraph(fixture.file,fixture.receipt))
  }
})
test('one new asset only, not an old cached artifact or duplicate',()=>{
  const old={id:'old',kind:'video'},next={id:'new',kind:'video'},other={id:'other',kind:'audio'}
  const prior=new Set([old.id])
  assert.equal(singleNewAsset([old,other],prior,'video'),undefined)
  assert.deepEqual(singleNewAsset([old,other,next],prior,'video'),next)
  assert.throws(()=>singleNewAsset([next,{id:'duplicate',kind:'video'}],prior,'video'),/duplicate/)
})

test('decoded timeline audio must reproduce the placed speech, not merely have an audio track',()=>{
  // 8kHz mono test signal with a deterministic changing envelope, no external assets.
  const make=(offset,gain,flat=false)=>{
    const out=Buffer.alloc(8000*2)
    for(let i=offset;i<8000;i++){
      const t=i-offset,k=Math.floor(t/160),level=flat?12000:1500+((k*1031)%7)**2*350
      out.writeInt16LE(Math.round(gain*level*Math.sin(2*Math.PI*t/20)),i*2)
    }
    return out
  }
  const source=make(0,1)
  assert.ok(compareTimelineSpeech(source,make(320,.7)).envelopeCorrelation>.98)
  assert.throws(()=>compareTimelineSpeech(source,make(0,0)),/lost|attenuated/)
  assert.throws(()=>compareTimelineSpeech(source,make(320,.005)),/lost|attenuated/)
  assert.throws(()=>compareTimelineSpeech(source,make(0,1,true)),/does not match/)
})
