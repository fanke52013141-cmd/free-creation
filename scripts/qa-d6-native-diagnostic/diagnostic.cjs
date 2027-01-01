'use strict'
// Pure projection of D6 test failure onto a fixed, publicly reviewed enum.
// Never return, store or upload the raw error, locator payload or process path.
const stageByLine=new Map([
 [17,'BUILD_PRESENT'],[18,'NO_LIVE_MODELS'],[19,'SEED_OR_EVIDENCE_DIRECTORY'],[21,'ELECTRON_LAUNCH'],[23,'FIRST_WINDOW'],
 [24,'PROJECT_LIST_OPEN'],[25,'FLOW_OVERVIEW_OPEN'],[26,'PLAN_COMPOSER_OPEN'],[28,'SHORT_FILM_INTENT'],
 [29,'AGENT_MODEL_SELECT'],[30,'PROCESSOR_MODEL_SELECT'],[31,'SUBMIT_PREVIEW_V1'],[32,'VISIBLE_PREVIEW_V1'],
 [33,'STAGE_COUNT_V1'],[34,'STAGE_NAME_V1'],[36,'GHOST_CANCEL_VISIBLE'],[37,'NO_REAL_NODES_V1'],[38,'SCREENSHOT_V1'],
 [40,'ROLE_MODE_EDIT'],[41,'SUBMIT_PREVIEW_V2'],[42,'VISIBLE_PREVIEW_V2'],[44,'ROLE_STAGE_V2'],[45,'SCREENSHOT_V2'],
 [46,'CANCEL_V2'],[47,'GHOST_REMOVED'],[48,'NO_REAL_NODES_V2'],[50,'APP_CLOSE'],[51,'PERSISTED_CANCEL_VERIFY']
])
function classify(log,spawnError=false){
 const s=String(log??'')
 let stage='UNKNOWN_FIXED_STAGE',basis='unresolved'
 for(const m of s.matchAll(/agent-flow-plan-native\.cjs:(\d+)(?::\d+)?/g)){
  const v=stageByLine.get(Number(m[1]));if(v){stage=v;basis='fixed-stack-line';break}
 }
 if(stage==='UNKNOWN_FIXED_STAGE'){
  // Fallback labels are fixed strings in original audited test source, not
  // dynamic page data. Results remain an enum and not a guessed pass.
  const match=[['打开项目 D6 隔离验收','PROJECT_LIST_OPEN'],['打开流程总览','FLOW_OVERVIEW_OPEN'],['描述任务建流程','PLAN_COMPOSER_OPEN'],
   ['方案 v1 · 尚未执行','VISIBLE_PREVIEW_V1'],['方案 v2 · 尚未执行','VISIBLE_PREVIEW_V2'],['D6_verify_FAILED','PERSISTED_CANCEL_VERIFY'],['D6_seed_FAILED','SEED_OR_EVIDENCE_DIRECTORY']].find(([label])=>s.includes(label))
  if(match){stage=match[1];basis='fixed-label-hint'}
 }
 const error=spawnError?'HARNESS_SPAWN_ERROR':
   /TimeoutError|timeout\s+(?:of\s+)?\d+ms\s+exceeded|Timeout \d+ms exceeded/i.test(s)?'TIMEOUT':
   /AssertionError|Expected values to be strictly equal/i.test(s)?'ASSERTION':
   /Cannot find module|MODULE_NOT_FOUND/i.test(s)?'MODULE_MISSING':
   /electron\.launch|failed to launch/i.test(s)?'NATIVE_LAUNCH':
   /D6_(?:seed|verify)_FAILED/i.test(s)?'FIXTURE_PROCESS':
   'UNKNOWN_ERROR'
 return {stage,error,basis}
}

// Project only the exact, fixed synthetic case identity and measured booleans/
// bounded counts. Unknown fields and duplicate/malformed cases are never passes.
const pointerCases=[[1366,768,true],[1366,768,false],[960,640,true],[680,700,true]]
function parsePointer(lines){
 const records=[]
 let malformed=0
 for(const line of lines){
  if(!line.startsWith('{'))continue
  let v
  try{v=JSON.parse(line)}catch{malformed++;continue}
  const id=pointerCases.findIndex(([width,height,withDrawer])=>v?.width===width&&v.height===height&&v.withDrawer===withDrawer)
  if(id<0){malformed++;continue}
  const keys=['width','height','withDrawer','failed','discardCalls','confirmCalls','clicks','pointerDown','state','drawer','active','canvasNodes']
  const counts=['discardCalls','confirmCalls','clicks','pointerDown','active','canvasNodes']
  if(Object.keys(v).length!==keys.length||keys.some(k=>!Object.hasOwn(v,k))||
    counts.some(k=>!Number.isSafeInteger(v[k])||v[k]<0||v[k]>100)||
    typeof v.failed!=='boolean'||typeof v.drawer!=='boolean'||!['preview','discarded'].includes(v.state)){
   malformed++;continue
  }
  const observation=Object.fromEntries(keys.map(k=>[k,v[k]]))
  const passed=!v.failed&&v.discardCalls===1&&v.confirmCalls===0&&v.clicks===1&&v.pointerDown===1&&v.state==='discarded'&&v.drawer===v.withDrawer&&v.active===0&&v.canvasNodes===0
  records.push({id:id+1,passed,observation})
 }
 const cases=pointerCases.map((_,i)=>{
  const found=records.filter(r=>r.id===i+1)
  return found.length===1?{...found[0],occurrences:1}:{id:i+1,passed:false,occurrences:found.length}
 })
 const launches=lines.map(line=>line.match(/^QA browser: (chrome|msedge|chromium) ([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)$/)).filter(Boolean)
 const browser=launches.length===1?{channel:launches[0][1],version:launches[0][2]}:null
 return {valid:malformed===0&&records.length===4&&cases.every(r=>r.passed)&&browser!==null,malformed,browser,cases}
}
module.exports={classify,parsePointer}
