'use strict'
// Real extracted Electron workbench. Fixture preparation/import and readback
// use ordinary file IPC; all transformations, wiring, edit controls and export
// below are initiated by normal visible GUI actions. No editor injection.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const cp = require('node:child_process')
const { api, assetPath, pngSize, hash } = require('./native-utils.cjs')
const { until } = require('./gateway.cjs')
const fixtures = {
  video: path.join(__dirname, '../../qa-fixtures/media/video/V-SILENT.mp4'),
  speech: path.join(__dirname, '../../test/assets/speech-sample.wav')
}
const mediaTool = (resources, name) =>
  path.join(resources, 'bin', name + (process.platform === 'win32' ? '.exe' : ''))
function inspectMedia(resources, file) {
  const probe = JSON.parse(cp.execFileSync(mediaTool(resources, 'ffprobe'), [
    '-v','error','-show_format','-show_streams','-of','json',file
  ], {encoding:'utf8',timeout:20000,windowsHide:true}))
  const seconds = Number(probe?.format?.duration)
  assert.ok(Number.isFinite(seconds) && seconds > 0, 'media duration is not positive')
  return {seconds,streams:probe.streams.map(s=>({kind:s.codec_type,width:s.width,height:s.height}))}
}
// Track metadata alone cannot distinguish the intended speech from a silent
// AAC bed. Compare the time-varying energy of the *decoded* reference and
// render; tolerate mono downmix, AAC delay and the <80ms timeline snap.
function compareTimelineSpeech(reference,render) {
  const envelope=(pcm)=>{
    assert.ok(Buffer.isBuffer(pcm)&&pcm.length%2===0,'invalid decoded mono PCM')
    const energy=[]
    for(let offset=0;offset+320<=pcm.length;offset+=320){
      let sum=0
      for(let i=offset;i<offset+320;i+=2)sum+=(pcm.readInt16LE(i)/32768)**2
      energy.push(Math.sqrt(sum/160))
    }
    assert.ok(energy.length>=25,'not enough decoded speech to compare')
    return energy
  }
  const a=envelope(reference),b=envelope(render)
  const db=x=>10*Math.log10(Math.max(1e-12,x.reduce((s,v)=>s+v*v,0)/x.length))
  const sourceDb=db(a),outputDb=db(b)
  assert.ok(sourceDb>-55,'the speech fixture is not audible')
  assert.ok(outputDb>sourceDb-18,'timeline lost or severely attenuated the speech track')
  let best=-1
  for(let shift=-5;shift<=5;shift++){
    const start=Math.max(0,-shift),end=Math.min(a.length,b.length-shift),n=end-start
    if(n<25)continue
    let x=0,y=0,xx=0,yy=0,xy=0
    for(let i=start;i<end;i++){const u=a[i],v=b[i+shift];x+=u;y+=v;xx+=u*u;yy+=v*v;xy+=u*v}
    const denominator=Math.sqrt(Math.max(0,xx-x*x/n)*Math.max(0,yy-y*y/n))
    if(denominator>1e-12)best=Math.max(best,(xy-x*y/n)/denominator)
  }
  assert.ok(best>.75,'timeline speech does not match the placed source')
  return {sourceDbFS:+sourceDb.toFixed(1),outputDbFS:+outputDb.toFixed(1),envelopeCorrelation:+best.toFixed(3)}
}
function decodeSpeech(resources,file){
  return cp.execFileSync(mediaTool(resources,'ffmpeg'),[
    '-nostdin','-v','error','-i',file,'-map','0:a:0','-t','10','-ac','1','-ar','8000','-c:a','pcm_s16le','-f','s16le','pipe:1'
  ],{timeout:20000,maxBuffer:1024*1024,windowsHide:true})
}
const byId=(page,id)=>page.locator('.node-card-wrap[data-node-id='+JSON.stringify(id)+']')
const wraps=(page,type)=>page.locator('.node-card-wrap').filter({
  has:page.locator('.node-card[data-node-type="'+type+'"]')
})
async function cardIds(page,type) {
  return wraps(page,type).evaluateAll(cards=>cards.map(c=>c.dataset.nodeId))
}
async function newCard(page,type,before) {
  return waitNew(page,type,new Set(before))
}
async function waitNew(page,type,prior) {
  let result
  await until(async()=>{
    const delta=(await cardIds(page,type)).filter(id=>!prior.has(id))
    if(delta.length>1)throw Error('duplicate GUI node: '+type)
    if(delta.length===1){result=delta[0];return true}
    return false
  },'one new GUI node '+type,45000)
  assert.ok(result?.startsWith('shape:'))
  return result
}
async function frames(page) {
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
}
async function fit(page) {
  await page.getByRole('button',{name:'定位画布内容',exact:true}).click()
  // The UI's focusCanvas may animate its camera. Wait for visible geometry
  // to settle, not an editor-private setCamera operation.
  await frames(page)
  await page.waitForTimeout(320)
}
async function drag(page,source,to) {
  await source.scrollIntoViewIfNeeded()
  const b=await source.boundingBox()
  assert.ok(b&&b.width>0&&b.height>0,'drag source absent')
  assert.ok(Number.isFinite(to.x)&&Number.isFinite(to.y),'invalid drag target')
  const x=b.x+b.width/2,y=b.y+b.height/2
  await page.mouse.move(x,y)
  await page.mouse.down()
  try {
    await page.mouse.move(x+Math.min(12,b.width/3),y,{steps:4})
    await page.mouse.move(to.x,to.y,{steps:22})
  } finally {await page.mouse.up()}
}
async function connect(page,from,to,portOut,portIn) {
  await fit(page)
  const out=byId(page,from).locator('.port-dot.out[data-port-id="'+portOut+'"]')
  const input=byId(page,to).locator('.port-dot.in[data-port-id="'+portIn+'"]')
  const target=await input.boundingBox()
  assert.ok(target&&target.width>0&&target.height>0,'input port missing')
  await drag(page,out,{x:target.x+target.width/2,y:target.y+target.height/2})
  await byId(page,to).locator('.port-dot.in.connected[data-port-id="'+portIn+'"]').waitFor({state:'attached',timeout:15000})
}
async function createNode(page,label,type) {
  const before=await cardIds(page,type)
  const categories=page.locator('.node-palette .palette-category-item')
  await categories.first().waitFor()
  let found=false
  for(const category of await categories.all()) {
    if(await category.getAttribute('aria-expanded')!=='true')await category.click()
    const button=page.locator('.palette-node-flyout').getByRole('button',{name:'添加'+label+'节点',exact:true})
    if(await button.count()===1) {
      await button.press('Enter')
      found=true
      break
    }
  }
  assert.ok(found,'GUI palette did not expose '+label)
  const id=await newCard(page,type,before)
  await fit(page)
  return id
}
async function seedFixtures(page,projectId,root,resources) {
  // Preserve existing fixture speech. Add pauses for trimming, and mux the
  // same speech into the local video to verify the retained audio-only mode.
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fc-lite-gui-media-'))
  const padded=path.join(dir,'gui-speech-with-pauses.wav')
  const voiced=path.join(dir,'gui-video-with-speech.mp4')
  try {
    cp.execFileSync(mediaTool(resources,'ffmpeg'),[
      '-hide_banner','-loglevel','error','-i',fixtures.speech,
      '-af','adelay=800:all=1,apad=pad_dur=0.8','-c:a','pcm_s16le',padded
    ],{timeout:45000,windowsHide:true})
    cp.execFileSync(mediaTool(resources,'ffmpeg'),[
      '-hide_banner','-loglevel','error','-i',fixtures.video,'-i',fixtures.speech,
      '-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','aac','-af','apad','-shortest',voiced
    ],{timeout:45000,windowsHide:true})
    const imported=await api(page,'importMedia',{projectId,paths:[voiced,padded]})
    assert.deepEqual(imported.errors,[],'fixture import error')
    assert.equal(imported.assets.length,2)
    const video=imported.assets.find(a=>a.kind==='video')
    const audio=imported.assets.find(a=>a.kind==='audio')
    assert.ok(video&&audio,'fixture kinds not identified')
    assert.equal(hash(fs.readFileSync(assetPath(root,projectId,video))),hash(fs.readFileSync(voiced)))
    assert.equal(hash(fs.readFileSync(assetPath(root,projectId,audio))),hash(fs.readFileSync(padded)))
    return {video,audio}
  }finally{fs.rmSync(dir,{recursive:true,force:true})}
}
async function dragAssetFromPanel(page,asset,type,xFraction,yFraction) {
  const panel=page.locator('.assets-panel')
  if(!await panel.isVisible())await page.getByRole('button',{name:'打开资产管理',exact:true}).click()
  await panel.waitFor()
  const item=panel.locator('.project-asset-card').filter({
    has:page.locator('.asset-name[title='+JSON.stringify(asset.name)+']')
  })
  await item.waitFor()
  const before=await cardIds(page,type)
  const size=await page.evaluate(()=>({width:innerWidth,height:innerHeight}))
  await drag(page,item.locator('.asset-thumb'),{x:size.width*xFraction,y:size.height*yFraction})
  const id=await newCard(page,type,before)
  return id
}
async function mediaReady(card,tag) {
  const el=card.locator(tag).first()
  await el.waitFor({state:'attached'})
  await until(()=>el.evaluate(v=>v.readyState>=1&&Number.isFinite(v.duration)&&v.duration>0),
    'real '+tag+' preview metadata',35000)
}
const assetIds=async(page,id)=>new Set((await api(page,'listMedia',id)).map(a=>a.id))
function singleNewAsset(all,prior,kind) {
  const found=all.filter(a=>a.kind===kind&&!prior.has(a.id))
  assert.ok(found.length<=1,'GUI action produced duplicate '+kind+' assets')
  return found[0]
}
async function waitAsset(page,id,prior,kind,timeout=60000) {
  let result
  await until(async()=>{
    result=singleNewAsset(await api(page,'listMedia',id),prior,kind)
    return !!result
  },'new persisted GUI '+kind+' asset',timeout)
  assert.ok(result.id&&result.path,'new asset lacks ID/path')
  return result
}
async function success(card,timeout=60000) {
  await card.locator('.node-status-success').waitFor({state:'attached',timeout})
}
async function setTime(dialog,label,value,page) {
  const input=dialog.getByLabel(label,{exact:true})
  await input.fill(String(value));await input.press('Enter');await frames(page)
}
async function workbench(page,source,action) {
  await fit(page)
  await byId(page,source).getByRole('button',{name:action,exact:true}).click()
  const dialog=page.getByRole('dialog',{name:'视频操作工作台',exact:true})
  await dialog.waitFor()
  await dialog.getByText('FFmpeg 已就绪',{exact:true}).waitFor({timeout:30000})
  await mediaReady(dialog.locator('.video-operations-workspace'),'video')
  return dialog
}
async function guiVideoCases(page,id,root,resources,source,evidence) {
  let before=await assetIds(page,id)
  let cards=await cardIds(page,'video-frame')
  let dialog=await workbench(page,source,'抽帧')
  await dialog.getByRole('radio',{name:'指定时刻',exact:true}).check()
  await setTime(dialog,'取帧',0.5,page)
  await dialog.getByRole('button',{name:'抽取当前帧',exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  const frameNode=await newCard(page,'video-frame',cards)
  await success(byId(page,frameNode))
  const frame=await waitAsset(page,id,before,'image')
  assert.deepEqual(pngSize(fs.readFileSync(assetPath(root,id,frame))),[1280,720])
  await fit(page)
  await evidence('11-gui-video-frame')
  before=await assetIds(page,id);cards=await cardIds(page,'video-clip')
  dialog=await workbench(page,source,'视频截取')
  await setTime(dialog,'起始',0.6,page)
  await setTime(dialog,'截止',4.8,page)
  await dialog.getByRole('radio',{name:'仅画面',exact:true}).check()
  await dialog.getByRole('button',{name:'截取画面',exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  const clipNode=await newCard(page,'video-clip',cards)
  await success(byId(page,clipNode))
  const clip=await waitAsset(page,id,before,'video')
  const measured=inspectMedia(resources,assetPath(root,id,clip))
  assert.ok(Math.abs(measured.seconds-4.2)<0.22,'GUI clip duration mismatch')
  assert.ok(measured.streams.some(s=>s.kind==='video')&&!measured.streams.some(s=>s.kind==='audio'),'GUI video-only clip has wrong streams')
  await fit(page);await evidence('12-gui-video-clip')
  // This is the exact user-visible path which used to be blocked by the
  // Lite bridge. No direct IPC to substitute for clicking the actual node.
  before=await assetIds(page,id);cards=await cardIds(page,'video-clip')
  dialog=await workbench(page,source,'视频截取')
  await setTime(dialog,'起始',0,page)
  await setTime(dialog,'截止',3,page)
  await dialog.getByRole('radio',{name:'仅音频',exact:true}).check()
  assert.equal(await dialog.getByRole('button',{name:'提取人声',exact:true}).count(),0,'unbundled vocal separation was presented in Lite')
  await dialog.getByRole('button',{name:'提取原音频',exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  const extractNode=await newCard(page,'video-clip',cards)
  await success(byId(page,extractNode))
  const extracted=await waitAsset(page,id,before,'audio')
  const audioPath=assetPath(root,id,extracted)
  const audioProbe=inspectMedia(resources,audioPath)
  assert.ok(Math.abs(audioProbe.seconds-3)<.18,'GUI extracted audio duration mismatch')
  assert.deepEqual(audioProbe.streams.map(s=>s.kind),['audio'],'GUI audio-only mode must not emit video')
  assert.equal((await api(page,'listMedia',id)).filter(a=>!before.has(a.id)).length,1,'GUI audio-only mode emitted duplicate/extra material')
  const extractedSpeech=compareTimelineSpeech(decodeSpeech(resources,fixtures.speech),decodeSpeech(resources,audioPath))
  await fit(page);await evidence('12b-gui-video-audio-extraction')
  return {frameNode,clipNode,extractNode,frame,clip,extracted,clipSeconds:measured.seconds,extractedSeconds:audioProbe.seconds,extractedSpeech}
}
async function fillNumber(card,name,value) {
  const spin=card.getByRole('spinbutton',{name,exact:true})
  await spin.fill(String(value));await spin.press('Tab')
  assert.equal(Number(await spin.inputValue()),value,'GUI parameter was not accepted: '+name)
}
async function guiAudioCases(page,id,root,resources,source,asset,evidence) {
  const sourceDuration=inspectMedia(resources,assetPath(root,id,asset)).seconds
  let before=await assetIds(page,id)
  const adjustment=await createNode(page,'声音调整','sound-adjust')
  await connect(page,source,adjustment,'out-audio','in-audio')
  let card=byId(page,adjustment)
  await card.getByRole('button',{name:'按倍率',exact:true}).click()
  await fillNumber(card,'播放倍率',1.2)
  await fillNumber(card,'声量',85)
  await card.getByRole('button',{name:'保存调整参数',exact:true}).click()
  await card.hover()
  await card.getByRole('button',{name:'运行节点',exact:true}).click()
  await success(card)
  const adjusted=await waitAsset(page,id,before,'audio')
  const adjustedDuration=inspectMedia(resources,assetPath(root,id,adjusted)).seconds
  assert.ok(Math.abs(adjustedDuration-sourceDuration/1.2)<.25,'GUI speed duration mismatch')
  await fit(page);await evidence('13-gui-sound-adjust')
  before=await assetIds(page,id)
  const trimNode=await createNode(page,'去气口','silence-trim')
  await connect(page,source,trimNode,'out-audio','in-audio')
  card=byId(page,trimNode)
  await card.getByRole('button',{name:'静音阈值',exact:true}).click()
  await card.getByRole('button',{name:'语音检测（含呼吸）',exact:true}).waitFor()
  await fillNumber(card,'保留边距',70)
  await fillNumber(card,'中心保留',100)
  await card.getByRole('button',{name:'开始去气口',exact:true}).click()
  await success(card)
  const trimmed=await waitAsset(page,id,before,'audio')
  const trimmedDuration=inspectMedia(resources,assetPath(root,id,trimmed)).seconds
  assert.ok(trimmedDuration>0&&trimmedDuration<sourceDuration-.25,'GUI silence trimming did not shorten pauses')
  await fit(page);await evidence('14-gui-silence-trim')
  return {adjustment,trimNode,adjusted,trimmed,sourceDuration,adjustedDuration,trimmedDuration}
}
async function timelineDrop(page,dialog,asset,trackIndex) {
  const source=dialog.locator('.tl-asset[data-media-id='+JSON.stringify(asset.id)+']')
  await source.waitFor()
  const lane=dialog.locator('.tl-lane').nth(trackIndex)
  const bounds=await lane.boundingBox()
  assert.ok(bounds&&bounds.width>12&&bounds.height>0,'missing visible timeline lane')
  // Aim 25ms from the start at the actual displayed CSS/time scale.
  const dx=await lane.evaluate(el=>Number(el.dataset.timelinePps)*0.025*el.getBoundingClientRect().width/el.offsetWidth)
  assert.ok(Number.isFinite(dx)&&dx>0&&dx<bounds.width,'timeline lane scale invalid')
  await drag(page,source,{x:bounds.x+dx,y:bounds.y+bounds.height/2})
  await lane.locator('.tl-clip[data-media-id='+JSON.stringify(asset.id)+']').waitFor({timeout:30000})
}
async function guiTimelineCase(page,id,root,resources,video,audio,evidence) {
  const timeline=await createNode(page,'轨道线','timeline')
  const card=byId(page,timeline)
  await card.locator('button[title="全屏编辑"]').click()
  const dialog=page.getByRole('dialog',{name:'轨道线全屏编辑',exact:true})
  await dialog.waitFor()
  await dialog.getByRole('button',{name:'导入',exact:true}).click()
  await dialog.getByRole('menuitem',{name:'从画布导入',exact:true}).click()
  // The resulting media cards are actual workbench entities; import their
  // asset IDs through the normal timeline canvas reference picker.
  await timelineDrop(page,dialog,video,0)
  await timelineDrop(page,dialog,audio,1)
  assert.equal(await dialog.locator('.tl-clip').count(),2,'timeline GUI did not place exactly two clips')
  await evidence('15-gui-timeline-tracks')
  const before=await assetIds(page,id)
  await dialog.getByRole('button',{name:'导出成片',exact:true}).click()
  const composed=await waitAsset(page,id,before,'video',150000)
  const measured=inspectMedia(resources,assetPath(root,id,composed))
  assert.ok(measured.streams.some(s=>s.kind==='video'&&s.width>0&&s.height>0),'GUI timeline missing picture stream')
  assert.ok(measured.streams.some(s=>s.kind==='audio'),'GUI timeline missing audio stream')
  const expected=Math.max(inspectMedia(resources,assetPath(root,id,video)).seconds,inspectMedia(resources,assetPath(root,id,audio)).seconds)
  assert.ok(Math.abs(measured.seconds-expected)<.35,'timeline output duration differs from placed clips')
  await dialog.getByRole('button',{name:'返回画布',exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  await success(card,90000)
  await fit(page);await evidence('16-gui-timeline-render')
  const speechMetric=compareTimelineSpeech(decodeSpeech(resources,assetPath(root,id,audio)),decodeSpeech(resources,assetPath(root,id,composed)))
  return {timeline,composed,timelineSeconds:measured.seconds,speechMetric}
}
async function runGuiMedia(page,projectId,root,resources,evidence) {
  const imported=await seedFixtures(page,projectId,root,resources)
  const videoSource=await dragAssetFromPanel(page,imported.video,'video-asset',.42,.30)
  const audioSource=await dragAssetFromPanel(page,imported.audio,'audio',.42,.67)
  const panel=page.locator('.assets-panel')
  if(await panel.isVisible())await page.getByRole('button',{name:'关闭面板',exact:true}).click()
  await fit(page)
  await mediaReady(byId(page,videoSource),'video')
  await mediaReady(byId(page,audioSource),'audio')
  const v=await guiVideoCases(page,projectId,root,resources,videoSource,evidence)
  const a=await guiAudioCases(page,projectId,root,resources,audioSource,imported.audio,evidence)
  const t=await guiTimelineCase(page,projectId,root,resources,v.clip,a.adjusted,evidence)
  return {videoSource,audioSource,imported,...v,...a,...t}
}
function verifySavedMediaGraph(file,receipt) {
  const shapes=Object.values(file.tldrawSnapshot?.store??{}).filter(r=>r.typeName==='shape'&&r.type==='node-card')
  const shape=(id,type)=>{
    const record=shapes.find(s=>s.id===id&&s.props.nodeType===type)
    assert.ok(record,'missing persisted GUI node: '+type);return record
  }
  const result=(record,asset)=>{
    assert.ok(JSON.parse(record.meta.nodeResult).results.some(r=>r.mediaId===asset.id&&r.mediaPath===asset.path),'saved GUI result does not bind expected asset')
    assert.ok(shapes.some(s=>s.props.mediaId===asset.id&&s.props.mediaPath===asset.path),'GUI result has no actual asset card')
  }
  const edge=(a,b,o,i)=>assert.ok(file.edges.some(e=>e.from.nodeId===a&&e.to.nodeId===b&&e.from.portId===o&&e.to.portId===i),'saved GUI edge missing: '+i)
  const vs=shape(receipt.videoSource,'video-asset'),as=shape(receipt.audioSource,'audio'),
    frame=shape(receipt.frameNode,'video-frame'),clip=shape(receipt.clipNode,'video-clip'),extract=shape(receipt.extractNode,'video-clip'),
    adjustment=shape(receipt.adjustment,'sound-adjust'),trim=shape(receipt.trimNode,'silence-trim'),timeline=shape(receipt.timeline,'timeline')
  assert.equal(vs.props.mediaId,receipt.imported.video.id);assert.equal(as.props.mediaId,receipt.imported.audio.id)
  edge(vs.id,frame.id,'out-video','in-video')
  edge(vs.id,clip.id,'out-video','in-video')
  edge(vs.id,extract.id,'out-video','in-video')
  edge(as.id,adjustment.id,'out-audio','in-audio')
  edge(as.id,trim.id,'out-audio','in-audio')
  for(const [record,asset] of [[frame,receipt.frame],[clip,receipt.clip],[extract,receipt.extracted],[adjustment,receipt.adjusted],[trim,receipt.trimmed],[timeline,receipt.composed]])result(record,asset)
  const frameConfig=JSON.parse(frame.props.config),clipConfig=JSON.parse(clip.props.config),soundConfig=JSON.parse(adjustment.props.config),trimConfig=JSON.parse(trim.props.config)
  assert.deepEqual([frameConfig.mode,frameConfig.timeMs,frameConfig.format],['custom',500,'png'])
  assert.deepEqual([clipConfig.startMs,clipConfig.endMs,clipConfig.keepVideo,clipConfig.includeAudio],[600,4800,true,false])
  const ec=JSON.parse(extract.props.config)
  assert.deepEqual([ec.startMs,ec.endMs,ec.keepVideo,ec.keepAudio,ec.extractVocals,ec.audioFormat],[0,3000,false,true,false,'wav'])
  assert.deepEqual([soundConfig.mode,soundConfig.rate,soundConfig.volumePercent],['rate',1.2,85])
  assert.deepEqual([trimConfig.engine,trimConfig.marginMs,trimConfig.keepGapMs],['silence',70,100])
  const document=JSON.parse(timeline.props.text)
  const vc=document.clips.find(c=>c.mediaId===receipt.clip.id&&c.kind==='video'),ac=document.clips.find(c=>c.mediaId===receipt.adjusted.id&&c.kind==='audio')
  assert.ok(vc&&ac&&vc.trackId!==ac.trackId,'timeline clips missing or on the same track')
  assert.equal(document.clips.length,2)
  assert.ok(Math.abs(vc.startMs)<80&&Math.abs(ac.startMs)<80,'timeline clips not aligned near zero')
  return {savedNodes:true,edgesVerified:5,placedTracks:2,persistedConfig:true}
}
function checkGuiMediaProject(root,id,receipt) {
  const file=JSON.parse(fs.readFileSync(path.join(root,'projects',id,'project.json'),'utf8'))
  assert.equal(file.meta.id,id)
  const graph=verifySavedMediaGraph(file,receipt)
  for(const asset of [receipt.imported.video,receipt.imported.audio,receipt.frame,receipt.clip,receipt.extracted,receipt.adjusted,receipt.trimmed,receipt.composed])assetPath(root,id,asset)
  assert.equal(new Set([receipt.imported.video.id,receipt.imported.audio.id,receipt.frame.id,receipt.clip.id,receipt.extracted.id,receipt.adjusted.id,receipt.trimmed.id,receipt.composed.id]).size,8,'GUI transformations reused source asset identity')
  // Public acceptance summary intentionally contains metrics only, not local paths or IDs.
  return {...graph,frame:[1280,720],clipSeconds:receipt.clipSeconds,
    sourceAudioSeconds:receipt.sourceDuration,adjustedAudioSeconds:receipt.adjustedDuration,
    trimmedAudioSeconds:receipt.trimmedDuration,timelineSeconds:receipt.timelineSeconds,timelineSpeech:receipt.speechMetric,
    extractedAudioSeconds:receipt.extractedSeconds,extractedSpeech:receipt.extractedSpeech,
    independentAssets:8,realGuiVideoFrame:true,realGuiVideoClip:true,realGuiVideoAudioExtraction:true,
    realGuiSoundAdjust:true,realGuiSilenceTrim:true,realGuiTimelineExport:true,
    screenshots:['11-gui-video-frame.png','12-gui-video-clip.png','12b-gui-video-audio-extraction.png','13-gui-sound-adjust.png','14-gui-silence-trim.png','15-gui-timeline-tracks.png','16-gui-timeline-render.png']}
}
module.exports={runGuiMedia,checkGuiMediaProject,verifySavedMediaGraph,singleNewAsset,compareTimelineSpeech}
