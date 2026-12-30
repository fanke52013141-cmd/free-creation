'use strict'
// Pure projection checker tests only: no Windows, UI, providers, actual data, or business evidence.
const test=require('node:test'),a=require('node:assert/strict'),{completeV07,completeV07Running,completeE2,e2Names}=require('./run.cjs')
const step=(k,v)=>({k,v})
function receipt(entry='cli'){
 const row=(scenario,steps)=>({channel:entry,scenario,status:'observed',steps})
 const disk=[step('exact physical rollback',{primaryUnchanged:true,backupUnchanged:true,indexAndTokenUnchanged:true,pendingCopies:0,version:5,explicitStorageRefusal:true,nonRetryable:entry==='gui'?null:true}),step('undo sentinel preserved',true),step('fresh storage failure',[{process:'main',phase:'write-tmp'}])]
 if(entry!=='gui')disk.push(step('disk failure',{code:'COMPOSITE_UPGRADE_ROLLED_BACK',phase:'patch-verify',retryable:false}))
 else disk.push(step('GUI undo focus ready',{canvasFocused:true,historyFocused:false,typing:false,modalOpen:false}),step('GUI single undo live observation',{restoredTitle:true,keyboardPresses:1,toolbarClicks:0}))
 return {nativePass:false,rows:[row('disk',disk),row('stale',[step('unmodified graph',true)]),row('busy',[step('real wait',{status:'waiting-input'}),step('no human response submitted',true)]),row('success',[step('exact upgrade writes',{from:5,to:6,mainCompleted:1,settled:true}),step('exact upgrade writes',{from:6,to:7,mainCompleted:1,settled:true})])]}
}
for(const who of ['cli','mcp','gui'])test('positive checker ONLY '+who,()=>a.equal(completeV07(receipt(who),who),true))
for(const [name,mutate] of [
 ['unknown',r=>{r.rows[0].steps.at(-1).v.code='OUTCOME_UNKNOWN'}],
 ['retryable failure',r=>{r.rows[0].steps.at(-1).v.retryable=true}],
 ['backup changed',r=>{r.rows[0].steps[0].v.backupUnchanged=false}],
 ['unsettled copy',r=>{r.rows[0].steps[0].v.pendingCopies=1}],
 ['no actual storage phase',r=>{r.rows[0].steps[2].v=[]}],
 ['added failed undo',r=>{r.rows[0].steps[1].v=false}],
 ['missing exact physical receipt',r=>{r.rows[0].steps.shift()}],
 ['duplicate physical receipt',r=>{r.rows[0].steps.push(r.rows[0].steps[0])}],
 ['second save',r=>{r.rows[3].steps[0].v.mainCompleted=2;r.rows[3].steps[0].v.to=7}],
 ['missing second positive control',r=>{r.rows[3].steps.pop()}],
 ['no real wait',r=>{r.rows[2].steps[0].v.status='completed'}],
 ['human response proxied',r=>{r.rows[2].steps[1].v=false}],
 ['false native signoff',r=>{r.nativePass=true}],
 ['omitted original scenario',r=>{r.rows.pop()}]
])test('reject '+name,()=>{const r=receipt();mutate(r);a.equal(completeV07(r,'cli'),false)})
test('old GUI checkpoints plus real competing writer are mandatory',()=>{const checks=e2Names('GUI'),end={event:'end',formalSigning:false,failures:[],checks};const proof={event:'rehydrated-context-pointer-proof',variant:'removed',proof:{stableFrames:4,samePosition:true,inside:true,hit:true}},rows=[proof,...checks.map(label=>({event:'CHECK_PASS',label})),end];a.equal(completeE2(rows,'GUI'),true);a.equal(completeE2(rows.filter(r=>r.label!=='E5/GUI/concurrent-wired-stale-preview'),'GUI'),false)})
function runningReceipt(entry='cli'){
 return {nativePass:false,rows:[{channel:entry,scenario:'running',status:'observed',steps:[
   step('synthetic localhost validated',{loopback:true,validationRequests:1,realCosts:false}),
   step('sustained running before rejection',{status:'running',modelStepRunning:true,requests:1,released:0}),
   step('running rejection while request still held',{status:'running',blocked:true,requests:1,released:0}),
   step('released running result',{status:'completed',version:'4.0',realOutput:true,requests:1,released:1,errors:0,closedBeforeRelease:0}),
   step('reopened running result',{status:'completed',version:'4.0',realOutput:true,requests:1,released:1,noUpgradeRun:true,noHumanApproval:true})]}]}
}
for(const who of ['gui','cli','mcp'])test('positive sustained checker ONLY '+who,()=>{a.equal(completeV07Running(runningReceipt(who),who),true);a.equal(completeV07(runningReceipt(who),who),false)})
for(const [name,mutate] of [
 ['nonlocal',r=>{r.rows[0].steps[0].v.loopback=false}],['paid',r=>{r.rows[0].steps[0].v.realCosts=true}],
 ['wait only',r=>{r.rows[0].steps[1].v.status='waiting-input'}],['no live model step',r=>{r.rows[0].steps[1].v.modelStepRunning=false}],
 ['early released',r=>{r.rows[0].steps[2].v.released=1}],['upgrade not rejected',r=>{r.rows[0].steps[2].v.blocked=false}],
 ['duplicate request',r=>{r.rows[0].steps[3].v.requests=2}],['early disconnect',r=>{r.rows[0].steps[3].v.closedBeforeRelease=1}],
 ['no actual output',r=>{r.rows[0].steps[3].v.realOutput=false}],['wrong persisted version',r=>{r.rows[0].steps[4].v.version='5.0'}],
 ['spawned new version',r=>{r.rows[0].steps[4].v.noUpgradeRun=false}],['human proxied',r=>{r.rows[0].steps[4].v.noHumanApproval=false}]
])test('reject running '+name,()=>{const r=runningReceipt();mutate(r);a.equal(completeV07Running(r,'cli'),false)})

test('E5 new physical proof omitted is rejected',()=>{const checks=e2Names('GUI');a.equal(completeE2([...checks.map(label=>({event:'CHECK_PASS',label})),{event:'end',formalSigning:false,failures:[],checks}],'GUI'),false)})
test('GUI toolbar-only, wrong focus, or two Undo attempts cannot prove the original keyboard path',()=>{for(const mutate of [r=>r.rows[0].steps.at(-1).v.toolbarClicks=1,r=>r.rows[0].steps.at(-1).v.keyboardPresses=2,r=>r.rows[0].steps.at(-1).v.restoredTitle=false,r=>r.rows[0].steps.at(-2).v.canvasFocused=false,r=>r.rows[0].steps.at(-2).v.typing=true]){const r=receipt('gui');mutate(r);a.equal(completeV07(r,'gui'),false)}})
test('running diagnostic cannot expose arbitrary error, fake path, response text or private values',()=>{const {safeRunningDiagnostic}=require('./run.cjs');const d=safeRunningDiagnostic({steps:[{k:'running phase diagnostic',v:{taskState:'private-task',ledgerCount:1,ledgerState:'failed',errorCode:'secret-token',errorClass:'private prompt',steps:[{nodeType:'ai-process',status:'failed',reason:'NO_INPUT',text:'private'}],fixture:{validation:1,started:0,errors:1,rejected:{missingTag:1,raw:'private'}}}}]});a.equal(d.taskState,null);a.equal(d.ledgerState,'failed');a.equal(d.errorCode,null);a.equal(d.errorClass,null);a.deepEqual(d.steps,[{nodeType:'ai-process',status:'failed',reason:'NO_INPUT'}]);a.equal(d.fixture.rejected.missingTag,1);a.equal(JSON.stringify(d).includes('private'),false)})
