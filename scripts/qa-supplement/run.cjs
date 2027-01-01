'use strict'
// Only publish anonymous synthetic observations. No raw response/path/profile/trace/screenshot leaves the runner.
const fs=require('node:fs'), path=require('node:path'), cp=require('node:child_process'), assert=require('node:assert/strict'), crypto=require('node:crypto')

// Validate the observed set, rather than trusting a count/summary or a subset.
// Export pure receipt checks so adversarial *fixture* tests never need to impersonate Windows.
function sameNames(values, expected) {
 return Array.isArray(values) && values.length===expected.length && new Set(values).size===expected.length &&
   values.every(x=>typeof x==='string' && expected.includes(x))
}
const surfaces=['GUI','CLI','MCP'],changes=['added','changed','removed'], scenarios=['disk','stale','busy','success']
const e2Names=entry=>entry==='GUI'?[
 ...changes.map(c=>'GUI/'+c+'/preview-and-binding'),'E5/GUI/one-undo-reopen-after-wired-upgrade','E5/GUI/concurrent-wired-stale-preview',
 ...changes.slice(0,2).map(c=>'V05/GUI/'+c+'/execute-omitted-explicit'),
 'E2/GUI/缺图: required image dialog blocks dispatch and leaves no run',
 'E2/GUI/合法图: actual second run with wired image and real output PNG',
 ...require('./e2/gui-negatives.cjs').labels
]:[
 ...changes.slice(0,2).map(c=>'V05/'+c+'/redaction-real-fallback-override'),
 'E5/删默认: drafts cannot mutate published 1.0 or publish minor',
 'E5/不可应用候选: unpublished, invalid and same-version content; busy is not implied',
 'E5/新主版空实例','E5/并发改图','E5/连线实例','E2/弱化发布: validate,publish,not-stored',
 'E2/缺图: zero steps','E2/合法图: local image transform + input byte preservation',
 'E2/ASR互斥: only second has both; zero started/recorded steps'
]
const pointerProof=r=>Number.isSafeInteger(r?.proof?.stableFrames)&&r.proof.stableFrames>=4&&r.proof.samePosition===true&&r.proof.inside===true&&r.proof.hit===true
function completeE2(rows,entry){
 if(!surfaces.includes(entry)||!Array.isArray(rows)||!rows.length)return false
 const marks=rows.filter(r=>['CHECK_PASS','CHECK_FAILED'].includes(r.event)),end=rows.at(-1),want=e2Names(entry)
 return end.event==='end' && end.formalSigning===false && Array.isArray(end.failures) && end.failures.length===0 &&
   marks.every(r=>r.event==='CHECK_PASS') && sameNames(marks.map(r=>r.label),want) && sameNames(end.checks,want) && (entry!=='GUI'||(
     rows.filter(r=>r.event==='ordinary-context-pointer-proof').every(pointerProof)&&sameNames(rows.filter(r=>r.event==='ordinary-context-pointer-proof').map(r=>r.variant+'/'+r.target),['added/bare','changed/bare','removed/bare','removed/wired'])&&
     rows.filter(r=>r.event==='rehydrated-context-pointer-proof').length===1&&rows.some(r=>r.event==='rehydrated-context-pointer-proof'&&r.variant==='removed'&&r.target==='wired'&&pointerProof(r))))
}
const e3Pairs=[['E3','JSON失败与写回'],['E3','文本合并'],['E3','AI过期'],['O08','同版重开'],['O08','过期后仅运行下游']]
const e3Measures=['provider-setup',...surfaces.flatMap(s=>['json','text','mode','schema'].map(n=>s+'-'+n))]
function completeE3(o){
 return o.windowsNative===true && o.ok===true && Array.isArray(o.rows) && Array.isArray(o.measurements) &&
   sameNames(o.rows.map(r=>[r.entry,r.id,r.variant].join('/')),surfaces.flatMap(s=>e3Pairs.map(pair=>[s,...pair].join('/')))) &&
   o.rows.every(r=>r.observed==='native-supplement-passed'&&r.notFormalSignoff===true) &&
   sameNames(o.measurements.map(r=>r.name),e3Measures) && o.measurements.every(r=>r.state==='pass') &&
   ['text','image','validation'].every(k=>Number.isSafeInteger(o.fixtureCounts?.[k])&&o.fixtureCounts[k]>0)
}
function v07Proof(row){
 const values=k=>Array.isArray(row?.steps)?row.steps.filter(s=>s.k===k).map(s=>s.v):[]
 const exactly=k=>{const list=values(k);return list.length===1?list[0]:null}
 if(row?.scenario==='disk'){
   const p=exactly('exact physical rollback'),r=exactly('disk failure');
   const validExplicit=row.channel==='gui'?p?.nonRetryable===null:r?.code==='COMPOSITE_UPGRADE_ROLLED_BACK'&&r?.phase==='patch-verify'&&r?.retryable===false&&p?.nonRetryable===true;
   const physical=p?.primaryUnchanged===true&&p?.backupUnchanged===true&&p?.indexAndTokenUnchanged===true&&p?.pendingCopies===0&&Number.isSafeInteger(p?.version)&&p?.explicitStorageRefusal===true;
   const focus=exactly('GUI undo focus ready'),first=exactly('GUI single undo initial read'),single=exactly('GUI single undo live observation');
   const bounded=o=>Number.isSafeInteger(o?.elapsedMs)&&o.elapsedMs>=0&&o.elapsedMs<=24000&&Number.isSafeInteger(o?.readCount)&&o.readCount>=1;
   const guiKeyboard=row.channel!=='gui'||Boolean(focus&&(focus.canvasFocused===true||focus.historyFocused===true)&&focus.typing===false&&focus.modalOpen===false&&single?.keyboardPresses===1&&single?.toolbarClicks===0&&single?.restoredTitle===true&&single?.beforeSave===true&&bounded(first)&&first.readCount===1&&typeof first.restoredTitle==='boolean'&&bounded(single)&&single.readCount>=first.readCount&&single.elapsedMs>=first.elapsedMs&&(first.restoredTitle?single.readCount===1:single.readCount>1));
   return {scenario:'disk',physical,definitive:validExplicit,guiKeyboard,undo:exactly('undo sentinel preserved')===true,storageDiagnostic:Array.isArray(exactly('fresh storage failure'))&&exactly('fresh storage failure').some(x=>x?.process==='main'&&x?.phase==='write-tmp')}
 }
 if(row?.scenario==='running'){
   const local=exactly('synthetic localhost validated'),before=exactly('sustained running before rejection'),during=exactly('running rejection while request still held'),released=exactly('released running result'),reopened=exactly('reopened running result');
   const established=local?.loopback===true&&local?.realCosts===false&&Number.isSafeInteger(local?.validationRequests)&&local.validationRequests>0&&before?.status==='running'&&before?.modelStepRunning===true&&before?.requests===1&&before?.released===0;
   const blocked=during?.status==='running'&&during?.blocked===true&&during?.requests===1&&during?.released===0;
   const completed=released?.status==='completed'&&released?.version==='4.0'&&released?.realOutput===true&&released?.requests===1&&released?.released===1&&released?.errors===0&&released?.closedBeforeRelease===0;
   const persists=reopened?.status==='completed'&&reopened?.version==='4.0'&&reopened?.realOutput===true&&reopened?.requests===1&&reopened?.released===1&&reopened?.noUpgradeRun===true&&reopened?.noHumanApproval===true;
   return {scenario:'running',established,blocked,completed,persists,requests:Number.isSafeInteger(released?.requests)&&released.requests<=100?released.requests:null,released:Number.isSafeInteger(released?.released)&&released.released<=100?released.released:null}
 }
 if(row?.scenario==='success'){
   const all=values('exact upgrade writes'),valid=all.length===2&&all.every(p=>Number.isSafeInteger(p?.from)&&p?.to===p.from+1&&p?.mainCompleted===1&&p?.settled===true);
   return {scenario:'success',exactWrites:valid,measuredUpgrades:all.length}
 }
 if(row?.scenario==='busy')return {scenario:'busy',realWait:exactly('real wait')?.status==='waiting-input',noHuman:exactly('no human response submitted')===true}
 return {scenario:row?.scenario==='stale'?'stale':null,originalObservation:row?.scenario==='stale'&&row?.status==='observed'}
}
function completeV07(o,entry){
 return surfaces.map(s=>s.toLowerCase()).includes(entry) && o.nativePass===false && Array.isArray(o.rows) &&
   sameNames(o.rows.map(r=>r.scenario),scenarios) && o.rows.every(r=>r.channel===entry&&r.status==='observed'&&Array.isArray(r.steps)&&r.steps.length>0&&
   Object.values(v07Proof(r)).filter(v=>typeof v==='boolean').every(v=>v===true))
}
function completeV07Running(o,entry){
 return surfaces.map(s=>s.toLowerCase()).includes(entry)&&o.nativePass===false&&Array.isArray(o.rows)&&sameNames(o.rows.map(r=>r.scenario),['running'])&&o.rows.every(r=>r.channel===entry&&r.status==='observed'&&Array.isArray(r.steps)&&r.steps.length>0&&Object.values(v07Proof(r)).filter(v=>typeof v==='boolean').every(v=>v===true))
}
// Expose only a reviewed diagnostic vocabulary and fixture source line. Never publish error text,
// user data, raw assertions, working directories, or payloads.
const publicCodes=new Set(['PUBLISH_INVALID','NOT_FOUND','UPGRADE_BLOCKED','REVISION_CONFLICT','STORAGE_UNAVAILABLE','COMPOSITE_UPGRADE_ROLLED_BACK','OUTCOME_UNKNOWN','COST_CONFIRM_REQUIRED','INPUT_REQUIRED','INPUT_DEFAULT_INVALID','RESOURCE_BUSY','NODE_FAILED','INPUT_EXCLUSIVE_GROUP','INVALID_INPUT','INVALID_ARGUMENT','INVALID_REQUEST','INVALID_SCHEMA','BAD_REQUEST','TIMEOUT','EISDIR','EPERM','EACCES','ENOENT','EEXIST','ERR_ASSERTION'])
const publicOps=new Set(['node.execute','run.wait','run.get','project.create','project.open','node.type.get','composite.publish','composite.get','composite.draft.save','composite.validate','composite.upgrade.preview','composite.upgrade.apply','node.get','graph.get','graph.patch','media.import','composite.execute','composite.execute.wait','composite.run.get','composite.run.list','output.get'])
function safeCode(x){return typeof x==='string'&&publicCodes.has(x)?x:null}
function safeFailure(raw,phase,variant){
 const value=typeof raw==='string'?raw:'';
 const line=value.match(/(?:[\\/])(?:qa-supplement[\\/])?(?:e2|e3|v07)[\\/]native\.cjs:(\d{1,4}):(\d{1,4})/)||value.match(/(?:[\\/])native\.cjs:(\d{1,4}):(\d{1,4})/);
 const kind=/^AssertionError/m.test(value)?'assertion':/^(?:TimeoutError|Error: TIMEOUT)|(?:locator|page)\.[a-zA-Z]+: Timeout \d+ms exceeded/m.test(value)?'timeout':/^TypeError/m.test(value)?'type-error':/^Error/m.test(value)?'error':'unclassified';
 const codes=[...publicCodes].filter(c=>new RegExp('(?:^|[^A-Z0-9_])'+c+'(?:$|[^A-Z0-9_])').test(value));
 const safeVariant=typeof variant==='string'&&['added','changed','removed','crop','gui-crop','gui-contract-boundaries','asr-negative','startup','disk','stale','busy','success','running',...e3Measures].includes(variant)?variant:null;
 const safePhase=['check','scenario','entry','measurement'].includes(phase)?phase:'entry';
 const reasons=['NATIVE_ACTION_UNEXPECTED_POINTER_BLOCKER','NATIVE_ACTION_NOT_REVEALABLE_WITH_FOUR_ZOOM_STEPS','NATIVE_ACTION_CAMERA_NOT_STABLE','NATIVE_ACTION_ZOOM_CONTROL_MISSING','REOPEN_REVISION_MISMATCH','no same-project fresh storage diagnostic','failed upgrade must not add undo entry','visible canvas binding','read stable graph revision','RUN_TIMEOUT','unexpected duplicate upgrade persistence','exactly one actual main project.save.completed event','failure must preserve exact primary, backup, full SQLite row and commit token','uncertain outcome or success cannot prove rollback','CONTEXT_TARGET_DETACHED','CONTEXT_UNEXPECTED_POINTER_BLOCKER','CONTEXT_POINTER_NOT_STABLE','CONTEXT_POINTER_CHANGED_AFTER_HOVER','CONTEXT_POINTER_DIAGNOSTIC_EVALUATION_FAILED','CONTEXT_POINTER_DIAGNOSTIC_EVALUATION_UNAVAILABLE','GUI no legal focus for Ctrl+Z','GUI no visible blank canvas focus target','GUI undo unavailable after failed upgrade','GUI single undo latest view identity mismatch','GUI single undo public graph node DTO invalid','GUI single undo original sentinel must exist exactly once','GUI single undo latest title outside 24s','GUI single undo latest title not observed within 24s before save','single real Ctrl+Z must restore the live title before save','V07_HELD_FIXTURE_REJECTED_REQUEST','V07_LEDGER_TERMINAL_BEFORE_HOLD','V07_ACTUAL_HELD_REQUEST_AND_RUNNING_LEDGER'].filter(k=>value.includes(k));
 const match=value.match(/REOPEN_REVISION_MISMATCH:\{"stableBeforeClose":(\d{1,9}),"closedVersion":(\d{1,9}),"mountVersion":(\d{1,9}),"endVersion":(\d{1,9})\}/);
 const op=value.match(/^(?:Error: )?(graph\.patch|node\.execute|project\.get|graph\.get|run\.wait|node\.get):/m);
 const pointerActions=[['element is not stable','ACTIONABILITY_UNSTABLE'],['intercepts pointer events','ACTIONABILITY_INTERCEPTED'],['element was detached','ACTIONABILITY_DETACHED'],['Target page, context or browser has been closed','ACTIONABILITY_TARGET_CLOSED'],['element is not visible','ACTIONABILITY_INVISIBLE']].filter(([k])=>value.includes(k)).map(([,k])=>k);
 return {kind,pointerActions,phase:safePhase,variant:safeVariant,line:line?Number(line[1]):null,column:line?Number(line[2]):null,codes,reasons,operation:op?.[1]??null,...(match?{revisions:match.slice(1).map(Number)}:{})};
}
const safePointer=sample=>{if(!sample||typeof sample!=='object')return null;const flags=['centerInViewport','fullyInside','hitsTarget','dockBlocked','actionDisabled'];const result=Object.fromEntries(flags.filter(k=>typeof sample[k]==='boolean').map(k=>[k,sample[k]]));return result};
function safeRunningDiagnostic(row){
 const r=row.steps?.filter(s=>s.k==='running phase diagnostic').at(-1)?.v;if(!r||typeof r!=='object')return null;
 const integer=v=>Number.isSafeInteger(v)&&v>=0&&v<=100?v:null;
 const oneOf=(v,allowed)=>allowed.includes(v)?v:null;
 const statuses=['queued','accepted','running','waiting-input','completed','failed','cancelled','unknown','interrupted','skipped'];
 const classifications=['NO_INPUT','MODEL_NOT_BOUND','EMPTY_REPLY','NODE_AGENT_POLICY','NODE_CAPABILITY_DENIED','PROVIDER_CONFIGURATION','REQUIRED_INPUT','NETWORK_OR_TIMEOUT'];
 const fixture=Object.fromEntries(['validation','started','released','closedBeforeRelease','errors'].map(k=>[k,integer(r.fixture?.[k])]));fixture.rejected=Object.fromEntries(['remote','route','auth','payload','model','missingTag','sequence'].map(k=>[k,integer(r.fixture?.rejected?.[k])]));
 return {taskState:oneOf(r.taskState,statuses),ledgerCount:integer(r.ledgerCount),ledgerState:oneOf(r.ledgerState,statuses),errorCode:safeCode(r.errorCode),errorClass:oneOf(r.errorClass,classifications),steps:Array.isArray(r.steps)?r.steps.slice(0,8).map(s=>({nodeType:oneOf(s.nodeType,['text','image','ai-process']),status:oneOf(s.status,statuses),reason:oneOf(s.reason,classifications)})):[],fixture,held:r.held===true}
}
function safeGuiUndoDiagnostic(row){const read=k=>row.steps?.filter(s=>s.k===k).at(-1)?.v;const before=read('GUI undo focus before'),ready=read('GUI undo focus ready'),first=read('GUI single undo initial read'),single=read('GUI single undo live observation');const flags=(o,ks)=>o?Object.fromEntries(ks.map(k=>[k,o[k]===true])):null;const witness=o=>o?{restoredTitle:o.restoredTitle===true,unsaved:o.unsaved===true,elapsedMs:Number.isSafeInteger(o.elapsedMs)&&o.elapsedMs>=0&&o.elapsedMs<=24000?o.elapsedMs:null,readCount:Number.isSafeInteger(o.readCount)&&o.readCount>=1&&o.readCount<=1000?o.readCount:null}:null;return {before:flags(before,['canvasFocused','historyFocused','typing','modalOpen','undoEnabled']),ready:flags(ready,['canvasFocused','historyFocused','typing','modalOpen','restoredFocus']),first:witness(first),single:single?{...witness(single),beforeSave:single.beforeSave===true,keyboardPresses:single.keyboardPresses===1?1:null,toolbarClicks:single.toolbarClicks===0?0:null}:null}}
const contextCounters=['rafCallbacks','sampledFrames','lateRafFrames','insideFrames','hitFrames','outsideFrames','noHitFrames','dockFrames','cameraMaskFrames','foreignBlockerFrames','stationaryFrames','movingFrames','positionMovedFrames','sizeMovedFrames','shapeTransformChangedFrames','cameraTransformChangedFrames','activeAnimationFrames','maxStableFrames'];
function safeContextStability(event){
 const d=event?.diagnostic;if(!d||typeof d!=='object')return null
 const oneOf=(v,allowed)=>allowed.includes(v)?v:null
 const count=v=>Number.isSafeInteger(v)&&v>=0&&v<=1000?v:null
 const time=v=>Number.isSafeInteger(v)&&v>=0&&v<=120000?v:null
 const stage=oneOf(d.stage,['before-hover-stability','after-hover-check'])
 if(!stage)return null
 const facts={variant:oneOf(event.variant,['added','changed','removed']),target:oneOf(event.target,['bare','wired']),rehydrated:event.rehydrated===true,stage,outcome:oneOf(d.outcome,['observed','failed']),reason:oneOf(d.reason,['CONTEXT_POINTER_NOT_STABLE','CONTEXT_TARGET_DETACHED','CONTEXT_UNEXPECTED_POINTER_BLOCKER','CONTEXT_POINTER_CHANGED_AFTER_HOVER','CONTEXT_POINTER_DIAGNOSTIC_EVALUATION_FAILED','CONTEXT_POINTER_DIAGNOSTIC_EVALUATION_UNAVAILABLE']),category:oneOf(d.category,['stable-hit','raf-deadline','frame-after-deadline','sampling-after-deadline','rect-or-hit-not-stable','detached','foreign-blocker','hover-changed','evaluation-failed','evaluation-unavailable'])}
 if(stage==='after-hover-check')return {...facts,samePosition:d.samePosition===true,inside:d.inside===true,hit:d.hit===true}
 return {...facts,visibility:oneOf(d.visibility,['visible','hidden','prerender','unknown']),shapeFound:d.shapeFound===true,cameraFound:d.cameraFound===true,elapsedMs:time(d.elapsedMs),maxRafGapMs:time(d.maxRafGapMs),...Object.fromEntries(contextCounters.map(k=>[k,count(d[k])]))}
}
function diagnosticE2(rows){
 let last=null,pointer=null,ordinaryPointer=null,rehydratedPointer=null,contextStability=null;const list=[];

 for(const r of rows){
  if(['ordinary-context-pointer-proof','rehydrated-context-pointer-proof'].includes(r.event)){const p=r.proof,proof={variant:['added','changed','removed'].includes(r.variant)?r.variant:null,target:['bare','wired'].includes(r.target)?r.target:null,stableFrames:Number.isSafeInteger(p?.stableFrames)&&p.stableFrames>=0&&p.stableFrames<=100?p.stableFrames:null,samePosition:p?.samePosition===true,inside:p?.inside===true,hit:p?.hit===true};if(r.event==='ordinary-context-pointer-proof')ordinaryPointer=proof;else rehydratedPointer=proof}
  if(r.event==='context-stability-diagnostic')contextStability=safeContextStability(r)
  if(r.event==='native-pointer-samples')pointer=Array.isArray(r.samples)?r.samples.slice(0,5).map(safePointer).filter(Boolean):null;
  if(r.event==='operation')last=publicOps.has(r.op)?{operation:r.op,status:['completed','failed','accepted','running'].includes(r.receipt?.status)?r.receipt.status:null,code:safeCode(r.receipt?.error?.code)}:null;
  if(['CHECK_FAILED','scenario_failed','blocked_or_failure'].includes(r.event))list.push({...safeFailure(r.error,r.event==='CHECK_FAILED'?'check':r.event==='scenario_failed'?'scenario':'entry',r.variant),checkpoint:typeof r.label==='string'?require('node:crypto').createHash('sha256').update(r.label).digest('hex').slice(0,16):null,lastOperation:last,...(pointer?{pointer}: {}),...(ordinaryPointer?{ordinaryPointer}:{}),...(rehydratedPointer?{rehydratedPointer}:{}),...(contextStability?{contextStability}:{})});
 }
 return list;
}
module.exports={sameNames,e2Names,surfaces,e3Pairs,e3Measures,scenarios,completeE2,completeE3,completeV07,completeV07Running,v07Proof,safeFailure,diagnosticE2,safeRunningDiagnostic,safeGuiUndoDiagnostic,safeContextStability}
if(require.main===module) {
const [root,pub,temp,kind]=process.argv.slice(2); const cfg=require('./product.json'); const read=(p)=>JSON.parse(fs.readFileSync(p)); const sha=b=>crypto.createHash('sha256').update(b).digest('hex'); const h=p=>sha(fs.readFileSync(p));const git=(...a)=>cp.execFileSync('git',['-C',root,...a],{encoding:'utf8'}).trim()
const types=['e2-GUI','e2-CLI','e2-MCP','e3-all','v07-gui','v07-cli','v07-mcp','v07-running-gui','v07-running-cli','v07-running-mcp']; assert(types.includes(kind))
assert.equal(process.platform,'win32');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');assert.equal(process.env.CANVAS_V2_ISOLATED_RUNNING,'1')
const runningKind=/^v07-running-(gui|cli|mcp)$/.exec(kind),[work,entry]=runningKind?['v07',runningKind[1]]:kind.split('-'), pkg=path.join(__dirname,work,'native.cjs'), results=path.join(temp,'observations'), stamp=path.join(temp,'build')
const projection={version:1,kind,source:cfg.source,tree:cfg.tree,lock:cfg.lock_sha256,tooling:process.env.GITHUB_SHA,driver:h(pkg),formalAcceptance:false,paidServices:false,humanApproval:false,reported:[],status:'not-observed'}
if(kind==='e2-GUI')projection.guiContractDriver=h(path.join(__dirname,'e2','gui-negatives.cjs'))
function snap(){const o={};const visit=r=>{const n=path.join(root,r),st=fs.lstatSync(n);assert(!st.isSymbolicLink());if(st.isDirectory())for(const s of fs.readdirSync(n))visit(path.join(r,s));else if(st.isFile())o[r.split(path.sep).join('/')]=h(n)};visit('out');return o}
function identity(){assert.equal(git('rev-parse','HEAD'),cfg.source);assert.equal(git('rev-parse','HEAD^{tree}'),cfg.tree);assert.equal(git('status','--porcelain','--untracked-files=all'),'');assert.equal(h(path.join(root,'pnpm-lock.yaml')),cfg.lock_sha256)}
function run(script,args,log,extra={}){const f=fs.openSync(path.join(temp,log),'wx');try{return cp.spawnSync(process.execPath,[script,...args],{cwd:root,env:{...process.env,...extra},stdio:['ignore',f,f],windowsHide:true,timeout:90*60*1000}).status}finally{fs.closeSync(f)}}
function key(s){assert.equal(typeof s,'string');return sha(Buffer.from(s)).slice(0,16)}
let good=false
let stage='source-identity'
try{
 identity();stage='build'; assert.equal(run(path.join(__dirname,'e2','prepare-build.cjs'),[root,stamp,cfg.source,cfg.tree],'prepare-private.log'),0)
 stage='verify-build';const file=path.join(stamp,'BUILD.json'),st=read(file);assert.equal(st.head,cfg.source);assert.equal(st.tree,cfg.tree);assert.equal(st.sourceLock,cfg.lock_sha256);assert.equal(st.platform,process.platform);assert.equal(st.rawBuildLog,h(path.join(stamp,'build.log')));assert.deepEqual(snap(),st.files);projection.buildStamp=h(file)
 const args=work==='e2'?[root,results,entry,cfg.source,cfg.tree,file]:work==='e3'?[root,results,cfg.source,cfg.tree]:[root,results];
 stage='native-driver';const code=run(pkg,args,'probe-private.log',{V07_EXPECTED_HEAD:cfg.source,V07_EXPECTED_TREE:cfg.tree,...(work==='v07'?{V07_CHANNEL:entry,...(runningKind?{V07_SCENARIO:'running'}:{})}:{})});
 projection.driverExit=typeof code==='number'?code:null;stage='check-postrun-identity';identity();assert.deepEqual(snap(),st.files);stage='check-receipt'
 if(work==='e2'){
   const p=path.join(results,'observed.jsonl'),rows=fs.readFileSync(p,'utf8').trim().split(/\r?\n/).map(JSON.parse),connected=rows.some(r=>r.event==='connected'&&r.physical===true&&r.transport===entry),sameBuild=rows.some(r=>r.event==='candidate-build-verified'&&r.head===cfg.source&&r.tree===cfg.tree&&r.buildManifest===h(file));
   projection.rawDigest=h(p);projection.diagnostics=diagnosticE2(rows);const contexts=rows.filter(r=>r.event==='context-stability-diagnostic');projection.contextStability=contexts.slice(0,16).map(safeContextStability);projection.contextStabilityTruncated=contexts.length>16;projection.reported=rows.filter(r=>r.event==='CHECK_PASS'||r.event==='CHECK_FAILED').map(r=>({checkpoint:key(r.label),observed:r.event==='CHECK_PASS'}));if(entry==='GUI')projection.guiContractObservations=require('./e2/gui-negatives.cjs').safeProof(rows);good=connected&&sameBuild&&completeE2(rows,entry)&&(entry!=='GUI'||projection.guiContractObservations.every(v=>v.observed));
 }else if(work==='e3'){
   const p=path.join(results,'results.json'),o=read(p);assert.equal(o.source.sha,cfg.source);assert.equal(o.source.tree,cfg.tree);assert.equal(o.source.lock,cfg.lock_sha256);
   projection.rawDigest=h(p);projection.diagnostics=o.measurements.filter(r=>r.state!=='pass').map(r=>safeFailure(r.error,'measurement',r.name));projection.reported=o.measurements.map(r=>({checkpoint:key(r.name),observed:r.state==='pass'}));projection.fixtureRequests=Object.fromEntries(['text','image','validation'].map(k=>[k,Number.isSafeInteger(o.fixtureCounts?.[k])?o.fixtureCounts[k]:null]));good=completeE3(o);
 }else{
   const p=path.join(results,'report.json'),o=read(p);assert.equal(o.head,cfg.source);assert.equal(o.tree,cfg.tree);assert.equal(o.platform,'win32');assert.equal(o.nativePass,false)
   projection.rawDigest=h(p);projection.diagnostics=o.rows.filter(r=>r.status!=='observed'||Object.values(v07Proof(r)).some(v=>v===false)).map(r=>({...safeFailure(r.error,'scenario',r.scenario),diskRefusal:safeCode(r.steps?.find(x=>x.k==='disk failure')?.v?.code),running:safeRunningDiagnostic(r),guiUndo:safeGuiUndoDiagnostic(r),pointer:(r.steps?.filter(s=>s.k==='native-pointer-samples').at(-1)?.v||[]).slice(0,5).map(safePointer).filter(Boolean),lastBusinessCheckpoint:typeof r.steps?.filter(x=>x.k!=='screenshot').at(-1)?.k==='string'?key(r.steps.filter(x=>x.k!=='screenshot').at(-1).k):null,lastCheckpoint:typeof r.steps?.at(-1)?.k==='string'?key(r.steps.at(-1).k):null}));projection.reported=o.rows.map(r=>({checkpoint:key(r.channel+':'+r.scenario),observed:r.status==='observed',observations:r.steps.length}));projection.proofs=o.rows.map(v07Proof);good=runningKind?completeV07Running(o,entry):completeV07(o,entry);projection.limit=runningKind?'sustained-running-local-fixture-only-not-formal-acceptance':'waiting-input-not-sustained-running'
 }
 good=good&&code===0;projection.status=good?'targeted-observations-complete':'failed-or-incomplete'
}catch{good=false;projection.status='blocked-or-failed';projection.stoppedAt=stage}
finally{fs.writeFileSync(path.join(pub,'observations.json'),JSON.stringify(projection,null,2),{flag:'wx'});if(!good)process.exitCode=1}
}
