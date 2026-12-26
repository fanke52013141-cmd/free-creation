'use strict'
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const cp = require('node:child_process')
const { api, importFile, pngSize, assetPath, hash } = require('./native-utils.cjs')
const fx = (...bits) => path.join(__dirname,'../../qa-fixtures/media',...bits)
// Audio import uses the file-selection/drag-drop IPC, not clipboard image/video
// importBuffer. Exercise the actual shipped WAV import path; never weaken MIME validation.
async function importAudioFile(page,id,root,file){
  assert.ok(path.isAbsolute(file)&&path.extname(file).toLowerCase()==='.wav','expected a real absolute WAV fixture')
  const result=await api(page,'importMedia',{projectId:id,paths:[file]})
  assert.deepEqual(result.errors,[],'WAV file import reported errors')
  assert.equal(result.assets.length,1,'WAV file import must create exactly one asset')
  const asset=result.assets[0]
  assert.equal(asset.kind,'audio');assert.equal(asset.mime,'audio/wav')
  assert.equal(hash(fs.readFileSync(assetPath(root,id,asset))),hash(fs.readFileSync(file)),'WAV bytes changed during import')
  return asset
}

async function imageCases(page, id, dataRoot) {
  const file = fx('images','I-GRID2.png')
  const [w,h] = pngSize(fs.readFileSync(file))
  const asset = await importFile(page,id,'grid.png','image/png',file)
  assert.equal(hash(fs.readFileSync(assetPath(dataRoot,id,asset))), hash(fs.readFileSync(file)))
  const source = {projectId:id,sourceMediaId:asset.id}
  const crop = await api(page,'cropImage',{...source,config:{version:1,mode:'rect',aspectRatio:'free',rect:{x:0,y:0,width:0.5,height:0.5}}})
  assert.deepEqual(pngSize(fs.readFileSync(assetPath(dataRoot,id,crop))),[Math.floor(w/2),Math.floor(h/2)])
  const tiles = await api(page,'splitImageGrid',{...source,config:{version:1,rows:2,columns:2,scalePercent:100}})
  assert.equal(new Set(tiles.map(t=>t.id)).size,4)
  const totalPixels=tiles.reduce((sum,t)=>{const [x,y]=pngSize(fs.readFileSync(assetPath(dataRoot,id,t)));return sum+x*y},0)
  assert.equal(totalPixels,w*h)
  return {sourceAssetId:asset.id,originalSha:hash(fs.readFileSync(file)),metrics:{width:w,height:h,tileCount:tiles.length,totalPixels}}
}
async function mediaCases(page,id,root,resources) {
  const executable = n => path.join(resources,'bin',n+(process.platform==='win32'?'.exe':''))
  for(const n of ['ffmpeg','ffprobe']) {
    const banner=cp.execFileSync(executable(n),['-version'],{encoding:'utf8',timeout:20000,windowsHide:true})
    assert.ok(banner.toLowerCase().includes(n+' version'), 'invalid embedded '+n)
  }
  const probe = (p) => JSON.parse(cp.execFileSync(executable('ffprobe'),['-v','error','-show_format','-show_streams','-of','json',p],{encoding:'utf8',timeout:20000,windowsHide:true}))
  console.log('[native QA] media: import MP4 buffer')
  const video = await importFile(page,id,'sample.mp4','video/mp4',fx('video','V-SILENT.mp4'))
  const source = {projectId:id,sourceMediaId:video.id}
  // Real packaged IPC error, followed by supported work on the same source.
  // A rejected extraction must not leave an asset row or a partial media file.
  const ids=async()=>(await api(page,'listMedia',id)).map(a=>a.id).sort()
  const mediaDir=path.dirname(assetPath(root,id,video))
  const files=()=>fs.readdirSync(mediaDir).sort()
  const previousIds=await ids(),previousFiles=files()
  const failedAudio=await page.evaluate(input=>window.api.extractVideoAudio(input),{
    ...source,config:{version:2,startMs:0,endMs:1000,format:'wav',sampleRate:44100}
  })
  assert.equal(failedAudio?.ok,false,'audio extraction from a picture-only source unexpectedly succeeded')
  assert.equal(failedAudio.error?.code,'VIDEO_AUDIO_FAILED')
  assert.match(failedAudio.error.message,/没有音轨/)
  assert.match(failedAudio.error.message,/带声音|截取画面/)
  assert.deepEqual(await ids(),previousIds,'failed extraction created a phantom asset')
  assert.deepEqual(files(),previousFiles,'failed extraction left a partial project media file')
  const frame = await api(page,'extractVideoFrame',{...source,config:{version:2,mode:'custom',timeMs:500,format:'png'}})
  assert.deepEqual(pngSize(fs.readFileSync(assetPath(root,id,frame))),[1280,720])
  const clip = await api(page,'clipVideo',{...source,requireExactRange:true,config:{version:3,startMs:600,endMs:1800,keepVideo:true,keepAudio:false,includeAudio:false,quality:'balanced',audioFormat:'wav',audioSampleRate:48000,extractVocals:false,vocalMode:'fast'}})
  const measured=probe(assetPath(root,id,clip));const ds=+measured.format.duration
  assert.ok(Math.abs(ds-1.2)<0.18,'clip duration drift')
  console.log('[native QA] media: import WAV through file IPC')
  const audio=await importAudioFile(page,id,root,path.join(__dirname,'../../test/assets/speech-sample.wav'))
  const inputAudio=assetPath(root,id,audio), dur=+probe(inputAudio).format.duration
  const aa={projectId:id,sourceMediaId:audio.id}
  console.log('[native QA] media: real audio adjustment')
  const adjusted=await api(page,'soundAdjust',{...aa,kind:'audio',config:{version:1,mode:'rate',rate:1.2,targetDurationMs:1000,volumePercent:85}})
  const adur=+probe(assetPath(root,id,adjusted)).format.duration
  assert.ok(Math.abs(adur-dur/1.2)<0.25,'adjusted duration mismatch')
  // Only edit an existing, checked-in speech fixture. Prefix/suffix silence for a measurable pause.
  const paddedFile=path.join(require('node:os').tmpdir(), 'fc-lite-speech-'+require('node:crypto').randomUUID()+'.wav')
  let trimSeconds={}
  try {
    cp.execFileSync(executable('ffmpeg'),['-hide_banner','-loglevel','error','-i',inputAudio,'-af','adelay=800:all=1,apad=pad_dur=0.8','-c:a','pcm_s16le',paddedFile],{timeout:45000,windowsHide:true})
    const padded=await importAudioFile(page,id,root,paddedFile)
    for(const engine of ['silence','vad']){
      console.log('[native QA] media: trim '+engine)
      const trim=await api(page,'silenceTrim',{projectId:id,sourceMediaId:padded.id,config:{version:1,engine,thresholdDb:-40,vadThreshold:0.4,minGapMs:200,marginMs:70,keepGapMs:100}})
      const n=+probe(assetPath(root,id,trim)).format.duration
      assert.ok(n>0 && n<dur+1.35,'silence was not shortened ('+engine+')')
      trimSeconds[engine]=n
    }
  } finally {fs.rmSync(paddedFile,{force:true})}
  console.log('[native QA] media: actual timeline composition')
  const timeline=await api(page,'composeTimeline',{projectId:id,nodeId:'native-acceptance-timeline',width:320,height:180,frameRate:24,clips:[{kind:'video',mediaId:clip.id,startMs:0,durationMs:800,inMs:0}],audioClips:[{kind:'audio',mediaId:adjusted.id,startMs:0,durationMs:800,inMs:0,volume:0.7}]})
  const tl=probe(assetPath(root,id,timeline))
  assert.ok(tl.streams.some(s=>s.codec_type==='video'&&s.width===320&&s.height===180)&&tl.streams.some(s=>s.codec_type==='audio'),'missing timeline stream')
  assert.ok(Math.abs(+tl.format.duration-.8)<.25,'bad timeline duration')
  return {noAudioFailedClearly:true,noPartialAssetOrFile:true,sameSourceRecovery:true,frame:[1280,720],clipSeconds:ds,speechSeconds:dur,adjustedSeconds:adur,trimSeconds,timelineSeconds:+tl.format.duration}
}
module.exports={imageCases,mediaCases,importAudioFile}
