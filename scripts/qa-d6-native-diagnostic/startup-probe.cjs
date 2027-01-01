'use strict'
// QA-only read-only startup observation. Never calls activation, opens an authority dialog,
// selects a model, or changes what the original project click does.
const prefix='D6_FIXED_STARTUP_V1='
const states=Object.freeze([
 'PROJECT_LIST_FIXTURE_BUTTON_CLICKED','AUTHORIZATION_PAGE_OBSERVED',
 'PROJECT_LIST_FIXTURE_VISIBLE','PROJECT_LIST_WITHOUT_FIXTURE',
 'MAIN_RENDERER_OTHER_STATE','UNCLASSIFIED','OBSERVATION_UNAVAILABLE'
])
function startupDomState(){
 // This runs in the real first Electron renderer. Only a fixed enum can cross the process.
 // A path alone, or an arbitrary occurrence of the word "license", is not enough.
 const fileRoute=location.protocol==='file:'
 const isLicense=fileRoute&&/(?:^|\/)license\.html$/.test(location.pathname)
 const isMain=fileRoute&&/(?:^|\/)index\.html$/.test(location.pathname)
 const on=e=>!!e&&e.getClientRects().length>0&&getComputedStyle(e).visibility!=='hidden'&&getComputedStyle(e).display!=='none'
 if(isLicense&&on(document.getElementById('btn-export-request'))&&on(document.getElementById('btn-import-license')))return 'AUTHORIZATION_PAGE_OBSERVED'
 if(isMain){
  const projectButtons=Array.from(document.querySelectorAll('button.project-home-card-open')).filter(on)
  if(projectButtons.some(e=>e.getAttribute('aria-label')==='打开项目 D6 隔离验收'))return 'PROJECT_LIST_FIXTURE_VISIBLE'
  if(on(document.querySelector('.project-home')))return 'PROJECT_LIST_WITHOUT_FIXTURE'
  return 'MAIN_RENDERER_OTHER_STATE'
 }
 return 'UNCLASSIFIED'
}
async function readStartup(page){
 let timer
 try{
  const value=await Promise.race([page.evaluate(startupDomState),new Promise(r=>{timer=setTimeout(()=>r('OBSERVATION_UNAVAILABLE'),1200)})])
  return states.includes(value)&&value!=='PROJECT_LIST_FIXTURE_BUTTON_CLICKED'?value:'OBSERVATION_UNAVAILABLE'
 }catch{return 'OBSERVATION_UNAVAILABLE'}
 finally{clearTimeout(timer)}
}
// The previous open attempt timed out. Observe the state only AFTER failure, before original
// finally closes Electron. No pre-click sleep or extra readiness wait can mask the original timeout.
async function observeProjectOpen(page,originalClick,emit=(x)=>console.log(x)){
 try{
   const value=await originalClick()
   try{emit(prefix+'PROJECT_LIST_FIXTURE_BUTTON_CLICKED')}catch{/* diagnostic never changes a successful click */}
   return value
 } catch(error){
   try{emit(prefix+await readStartup(page))}catch{/* preserve the exact original exception */}
   throw error
 }
}
// The fixture ID is fixed by the exact pinned seed. This is a read-only feature
// query after the original action fails, not a readiness workaround and not a new approval.
const featurePrefix='D6_FIXED_COMPOSER_V1='
const featureStates=Object.freeze(['COMPOSER_BUTTON_CLICKED','FEATURE_ENABLED','FEATURE_DISABLED',
 'WORKSPACE_FORBIDDEN','FLOW_PROJECT_INACTIVE','WORKSPACE_DISABLED','LICENSE_REQUIRED',
 'API_UNAVAILABLE','IPC_REJECTED','INVALID_RESPONSE','OBSERVATION_UNAVAILABLE','UNKNOWN_ERROR'])
async function readFixtureFeature(){
 if(typeof window.api?.flowStageFeature!=='function')return 'API_UNAVAILABLE'
 try{
  const r=await window.api.flowStageFeature({projectId:'d6-project'})
  if(r?.ok===true){
   if(r.data?.enabled===true)return 'FEATURE_ENABLED'
   if(r.data?.enabled===false)return 'FEATURE_DISABLED'
   return 'INVALID_RESPONSE'
  }
  if(r?.ok!==false)return 'INVALID_RESPONSE'
  if(['WORKSPACE_FORBIDDEN','FLOW_PROJECT_INACTIVE','WORKSPACE_DISABLED','LICENSE_REQUIRED'].includes(r.error?.code))return r.error.code
  return 'UNKNOWN_ERROR'
 }catch{return 'IPC_REJECTED'}
}
async function observeComposerOpen(page,originalClick,emit=(x)=>console.log(x)){
 try{
  const value=await originalClick()
  try{emit(featurePrefix+'COMPOSER_BUTTON_CLICKED')}catch{/* observation only */}
  return value
 }catch(error){
  let timer
  try{
   let result=await Promise.race([page.evaluate(readFixtureFeature),new Promise(r=>{timer=setTimeout(()=>r('OBSERVATION_UNAVAILABLE'),1200)})])
   if(!featureStates.includes(result)||result==='COMPOSER_BUTTON_CLICKED')result='OBSERVATION_UNAVAILABLE'
   emit(featurePrefix+result)
  }catch{/* preserve original error and no arbitrary text */}
  finally{clearTimeout(timer)}
  throw error
 }
}
function parseComposer(lines){
 const seen=lines.filter(l=>l.startsWith(featurePrefix))
 if(!seen.length)return {valid:true,state:'NOT_REACHED',observed:false}
 if(seen.length!==1)return {valid:false,state:'INVALID_RECORD',observed:false}
 const value=seen[0].slice(featurePrefix.length)
 if(!featureStates.includes(value))return {valid:false,state:'INVALID_RECORD',observed:false}
 return {valid:true,state:value,observed:value!=='OBSERVATION_UNAVAILABLE'}
}
// This diagnostic is invoked after the exact original cancel click throws. It reads
// current renderer DOM and the existing read-only list operation, never a click/approval.
const cancelPrefix='D6_FIXED_CANCEL_V1='
const counts=[0,1,2,3] // 3 = 3 or more, no unbounded payload.
const hits=['TARGET','SIDE_PANEL','MODAL','PREVIEW_PANEL','CANVAS','OTHER','OUTSIDE','MISSING']
const hostStates=['preview','discarded','committed','missing','ambiguous','other']
const hostReplies=['OK','API_UNAVAILABLE','IPC_REJECTED','INVALID_RESPONSE','FLOW_SENDER_REJECTED','FLOW_PROJECT_INACTIVE','LICENSE_REQUIRED','OTHER_ERROR','TIMEOUT']
function isCancelObservation(a){
 if(!a||typeof a!=='object')return false
 if(a.kind==='clicked'||a.kind==='unavailable')return Object.keys(a).length===1
 if(a.kind!=='observed'||Object.keys(a).length!==16)return false
 return ['panels','v1Cards','v2Cards','v2Buttons'].every(k=>counts.includes(a[k]))
  && ['composerV2','sideVisible','buttonVisible','buttonDisabled','ariaBusy','sameScope'].every(k=>typeof a[k]==='boolean')
  && ['CANCEL','CANCELLING','OTHER','MISSING'].includes(a.buttonLabel)
  && hits.includes(a.hit)&&hostReplies.includes(a.host)
  && hostStates.includes(a.hostV1)&&hostStates.includes(a.hostV2)
}
async function readCancelState(){
 const cap=n=>Math.min(3,n)
 const visible=e=>{
  if(!e)return false
  const r=e.getBoundingClientRect(),style=getComputedStyle(e)
  return r.width>0&&r.height>0&&style.display!=='none'&&style.visibility!=='hidden'
 }
 const panelRows=[...document.querySelectorAll('.flow-graph-preview-panel-item')]
 const v1=panelRows.filter(e=>e.getAttribute('data-plan-revision')==='1')
 const v2=panelRows.filter(e=>e.getAttribute('data-plan-revision')==='2')
 const buttons=v2.flatMap(e=>[...e.querySelectorAll('button.flow-graph-preview-discard')])
 const b=buttons.length===1?buttons[0]:null,card=v2.length===1?v2[0]:null
 const buttonVisible=visible(b)
 let hit='MISSING'
 if(b&&buttonVisible){
  const rect=b.getBoundingClientRect(),x=rect.x+rect.width/2,y=rect.y+rect.height/2
  if(x<0||y<0||x>=window.innerWidth||y>=window.innerHeight)hit='OUTSIDE'
  else{
   const e=document.elementFromPoint(x,y)
   if(!e)hit='OUTSIDE'
   else if(e===b||b.contains(e))hit='TARGET'
   else if(e.closest('.modal-shell-overlay,[role="dialog"],[role="alertdialog"]'))hit='MODAL'
   else if(e.closest('.side-panel,.node-contract-panel,.chat-side-panel'))hit='SIDE_PANEL'
   else if(e.closest('.flow-graph-preview-panel'))hit='PREVIEW_PANEL'
   else if(e.closest('.tl-container,.tl-canvas'))hit='CANVAS'
   else hit='OTHER'
  }
 }
 const a={kind:'observed',panels:cap(panelRows.length),v1Cards:cap(v1.length),v2Cards:cap(v2.length),v2Buttons:cap(buttons.length),
  composerV2:[...document.querySelectorAll('.fo-plan strong')].some(e=>e.textContent==='方案 v2 · 尚未执行'&&visible(e)),
  sideVisible:[...document.querySelectorAll('.side-panel')].some(visible),
  buttonVisible,buttonDisabled:!!(b&&(b.disabled||b.getAttribute('aria-disabled')==='true')),
  ariaBusy:card?.getAttribute('aria-busy')==='true',
  buttonLabel:!b?'MISSING':b.textContent?.trim()==='取消'?'CANCEL':b.textContent?.trim()==='取消中…'?'CANCELLING':'OTHER',hit,
  host:'API_UNAVAILABLE',hostV1:'missing',hostV2:'missing',sameScope:false}
 if(typeof window.api?.graphFlowAgent!=='function')return a
 let timer
 try{
  const reply=await Promise.race([window.api.graphFlowAgent({action:'list',projectId:'d6-project'}),new Promise(r=>{timer=setTimeout(()=>r(null),900)})])
  if(reply===null){a.host='TIMEOUT';return a}
  if(reply?.ok!==true){
   a.host=reply?.ok===false?(['FLOW_SENDER_REJECTED','FLOW_PROJECT_INACTIVE','LICENSE_REQUIRED'].includes(reply.error?.code)?reply.error.code:'OTHER_ERROR'):'INVALID_RESPONSE'
   return a
  }
  if(!Array.isArray(reply.data)){a.host='INVALID_RESPONSE';return a}
  a.host='OK'
  const rows=reply.data.filter(p=>p?.projectId==='d6-project'&&p.planRevision)
  const one=rows.filter(p=>p.planRevision.revision===1),two=rows.filter(p=>p.planRevision.revision===2)
  const state=r=>r.length===0?'missing':r.length!==1?'ambiguous':['preview','discarded','committed'].includes(r[0].state)?r[0].state:'other'
  a.hostV1=state(one);a.hostV2=state(two)
  a.sameScope=one.length===1&&two.length===1&&typeof one[0].planRevision.scope==='string'&&one[0].planRevision.scope.length>0&&one[0].planRevision.scope===two[0].planRevision.scope&&typeof one[0].buildId==='string'&&typeof two[0].buildId==='string'&&one[0].buildId.length>0&&two[0].buildId.length>0&&one[0].buildId!==two[0].buildId
 }catch{a.host='IPC_REJECTED'}
 finally{clearTimeout(timer)}
 return a
}
async function observeCancel(page,originalClick,emit=(x)=>console.log(x)){
 try{
  const value=await originalClick()
  try{emit(cancelPrefix+JSON.stringify({kind:'clicked'}))}catch{/* observation only */}
  return value
 }catch(error){
  let timer
  try{
   let a=await Promise.race([page.evaluate(readCancelState),new Promise(r=>{timer=setTimeout(()=>r({kind:'unavailable'}),1200)})])
   if(!isCancelObservation(a)||a.kind==='clicked')a={kind:'unavailable'}
   emit(cancelPrefix+JSON.stringify(a))
  }catch{/* never disclose raw text; preserve original error */}
  finally{clearTimeout(timer)}
  throw error
 }
}
function parseCancel(lines){
 const seen=lines.filter(l=>l.startsWith(cancelPrefix))
 if(!seen.length)return {valid:true,kind:'not-reached'}
 if(seen.length!==1)return {valid:false,kind:'invalid'}
 try{const a=JSON.parse(seen[0].slice(cancelPrefix.length));return isCancelObservation(a)?{valid:true,...a}:{valid:false,kind:'invalid'}}
 catch{return {valid:false,kind:'invalid'}}
}
// A successful locator.click() does not prove the business action finished.
// Only after the *original* hidden wait throws, take one bounded read-only
// renderer/host snapshot. Never extend the original wait or repeat a click.
const ghostPrefix='D6_FIXED_GHOST_REMOVAL_V1='
async function observeGhostRemoval(page,originalWait,emit=(x)=>console.log(x)){
 try{
  return await originalWait()
 }catch(error){
  let timer
  try{
   let a=await Promise.race([page.evaluate(readCancelState),new Promise(r=>{timer=setTimeout(()=>r({kind:'unavailable'}),1200)})])
   if(!isCancelObservation(a)||a.kind==='clicked')a={kind:'unavailable'}
   emit(ghostPrefix+JSON.stringify(a))
  }catch{/* preserve the original hidden-wait exception without raw values */}
  finally{clearTimeout(timer)}
  throw error
 }
}
function parseGhostRemoval(lines){
 const seen=lines.filter(l=>l.startsWith(ghostPrefix))
 if(!seen.length)return {valid:true,kind:'not-observed'}
 if(seen.length!==1)return {valid:false,kind:'invalid'}
 try{
  const a=JSON.parse(seen[0].slice(ghostPrefix.length))
  return isCancelObservation(a)&&a.kind!=='clicked'?{valid:true,...a}:{valid:false,kind:'invalid'}
 }catch{return {valid:false,kind:'invalid'}}
}
function projectOpenInstrument(source){
 const target="    await page.getByRole('button',{name:'打开项目 D6 隔离验收'}).click()"
 if(source.split(target).length!==2)throw Error('D6_STARTUP_PROBE_ANCHOR_MISMATCH')
 const next="    await require('../qa-d6-native-diagnostic/startup-probe.cjs').observeProjectOpen(page,()=>"+target.trimStart().replace(/^await /,'')+")"
 const composer="    await page.getByRole('button',{name:'描述任务建流程'}).click()"
 if(source.split(composer).length!==2)throw Error('D6_COMPOSER_PROBE_ANCHOR_MISMATCH')
 const wrappedComposer="    await require('../qa-d6-native-diagnostic/startup-probe.cjs').observeComposerOpen(page,()=>"+composer.trimStart().replace(/^await /,'')+")"
 const cancel=`    await page.locator('.flow-graph-preview-panel-item[data-plan-revision="2"]').getByRole('button',{name:'取消',exact:true}).click()`
 if(source.split(cancel).length!==2)throw Error('D6_CANCEL_PROBE_ANCHOR_MISMATCH')
 const wrappedCancel="    await require('../qa-d6-native-diagnostic/startup-probe.cjs').observeCancel(page,()=>"+cancel.trimStart().replace(/^await /,'')+")"
 const hidden="    await item.waitFor({state:'hidden'})"
 if(source.split(hidden).length!==2)throw Error('D6_GHOST_PROBE_ANCHOR_MISMATCH')
 const wrappedHidden="    await require('../qa-d6-native-diagnostic/startup-probe.cjs').observeGhostRemoval(page,()=>"+hidden.trimStart().replace(/^await /,'')+")"
 const result=source.replace(target,next).replace(composer,wrappedComposer).replace(cancel,wrappedCancel).replace(hidden,wrappedHidden)
 if(result.split('\n').length!==source.split('\n').length)throw Error('D6_STARTUP_PROBE_LINE_DRIFT')
 return result
}
function smokeInstrument(source){
 const target="path.join(root,'scripts/acceptance/agent-flow-plan-native.cjs')"
 if(source.split(target).length!==2)throw Error('D6_STARTUP_SMOKE_ANCHOR_MISMATCH')
 return source.replace(target,"path.join(root,'scripts/qa-d6-native-diagnostic/startup-probe-entry.cjs')")
}
function parseStartup(lines){
 const seen=lines.filter(l=>l.startsWith(prefix))
 if(!seen.length)return {valid:true,state:'NOT_REACHED',observed:false}
 if(seen.length!==1)return {valid:false,state:'INVALID_RECORD',observed:false}
 const value=seen[0].slice(prefix.length)
 if(!states.includes(value))return {valid:false,state:'INVALID_RECORD',observed:false}
 return {valid:true,state:value,observed:!['UNCLASSIFIED','OBSERVATION_UNAVAILABLE'].includes(value)}
}
module.exports={startupDomState,readStartup,observeProjectOpen,projectOpenInstrument,smokeInstrument,parseStartup,prefix,observeComposerOpen,parseComposer,readFixtureFeature,featurePrefix,observeCancel,parseCancel,readCancelState,cancelPrefix,isCancelObservation,observeGhostRemoval,parseGhostRemoval,ghostPrefix}
