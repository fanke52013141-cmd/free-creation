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
module.exports={classify}
