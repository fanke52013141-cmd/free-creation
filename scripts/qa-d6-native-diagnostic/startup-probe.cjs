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
function projectOpenInstrument(source){
 const target="    await page.getByRole('button',{name:'打开项目 D6 隔离验收'}).click()"
 if(source.split(target).length!==2)throw Error('D6_STARTUP_PROBE_ANCHOR_MISMATCH')
 const next="    await require('../qa-d6-native-diagnostic/startup-probe.cjs').observeProjectOpen(page,()=>"+target.trimStart().replace(/^await /,'')+")"
 const composer="    await page.getByRole('button',{name:'描述任务建流程'}).click()"
 if(source.split(composer).length!==2)throw Error('D6_COMPOSER_PROBE_ANCHOR_MISMATCH')
 const wrappedComposer="    await require('../qa-d6-native-diagnostic/startup-probe.cjs').observeComposerOpen(page,()=>"+composer.trimStart().replace(/^await /,'')+")"
 const result=source.replace(target,next).replace(composer,wrappedComposer)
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
module.exports={startupDomState,readStartup,observeProjectOpen,projectOpenInstrument,smokeInstrument,parseStartup,prefix,observeComposerOpen,parseComposer,readFixtureFeature,featurePrefix}
