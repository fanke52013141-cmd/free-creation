'use strict'
// Pure projection checker tests only: no Windows, UI, providers, actual data, or business evidence.
const test=require('node:test'),a=require('node:assert/strict'),{completeV07,completeV07Running,completeE2,e2Names}=require('./run.cjs')
const step=(k,v)=>({k,v})
function receipt(entry='cli'){
 const row=(scenario,steps)=>({channel:entry,scenario,status:'observed',steps})
 const disk=[step('exact physical rollback',{primaryUnchanged:true,backupUnchanged:true,indexAndTokenUnchanged:true,pendingCopies:0,version:5,explicitStorageRefusal:true,nonRetryable:entry==='gui'?null:true}),step('undo sentinel preserved',true),step('fresh storage failure',[{process:'main',phase:'write-tmp'}])]
 if(entry!=='gui')disk.push(step('disk failure',{code:'COMPOSITE_UPGRADE_ROLLED_BACK',phase:'patch-verify',retryable:false}))
 else disk.push(step('GUI undo focus ready',{canvasFocused:true,historyFocused:false,typing:false,modalOpen:false}),step('GUI single undo initial read',{restoredTitle:false,elapsedMs:12,readCount:1}),step('GUI single undo live observation',{restoredTitle:true,keyboardPresses:1,toolbarClicks:0,beforeSave:true,elapsedMs:400,readCount:2}))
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
const pointerReceipts=()=>[
 ...[['added','bare'],['changed','bare'],['removed','bare'],['removed','wired']].map(([variant,target])=>({event:'ordinary-context-pointer-proof',variant,target,proof:{stableFrames:4,samePosition:true,inside:true,hit:true}})),
 {event:'rehydrated-context-pointer-proof',variant:'removed',target:'wired',proof:{stableFrames:4,samePosition:true,inside:true,hit:true}}
]
const e2GuiReceipt=()=>{const checks=e2Names('GUI');return [...pointerReceipts(),...checks.map(label=>({event:'CHECK_PASS',label})),{event:'end',formalSigning:false,failures:[],checks}]}
test('old GUI checkpoints plus real competing writer are mandatory',()=>{const rows=e2GuiReceipt();a.equal(completeE2(rows,'GUI'),true);a.equal(completeE2(rows.filter(r=>r.label!=='E5/GUI/concurrent-wired-stale-preview'),'GUI'),false)})
test('all four ordinary physical context proofs and original rehydrated proof are mandatory',()=>{for(const mutate of [r=>r.shift(),r=>r.splice(1,1,structuredClone(r[0])),r=>r[1].proof.stableFrames=3,r=>r[2].proof.hit=false,r=>r[3].proof.samePosition=false,r=>r.splice(4,1),r=>r[4].proof.inside=false,r=>r[4].target='bare']){const r=e2GuiReceipt();mutate(r);a.equal(completeE2(r,'GUI'),false)}})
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
const guiStep=(r,k)=>r.rows[0].steps.find(s=>s.k===k).v
const singleGui=r=>guiStep(r,'GUI single undo live observation'),focusGui=r=>guiStep(r,'GUI undo focus ready'),firstGui=r=>guiStep(r,'GUI single undo initial read')
test('GUI toolbar-only, wrong focus, or two Undo attempts cannot prove the original keyboard path',()=>{for(const mutate of [r=>singleGui(r).toolbarClicks=1,r=>singleGui(r).keyboardPresses=2,r=>singleGui(r).restoredTitle=false,r=>focusGui(r).canvasFocused=false,r=>focusGui(r).typing=true]){const r=receipt('gui');mutate(r);a.equal(completeV07(r,'gui'),false)}})
test('GUI original latest read and restored title before save inside 24s cannot be omitted or fabricated',()=>{for(const mutate of [r=>r.rows[0].steps.splice(r.rows[0].steps.findIndex(s=>s.k==='GUI single undo initial read'),1),r=>singleGui(r).beforeSave=false,r=>singleGui(r).elapsedMs=24001,r=>singleGui(r).readCount=1,r=>firstGui(r).readCount=2,r=>firstGui(r).restoredTitle=true,r=>singleGui(r).elapsedMs=0]){const r=receipt('gui');mutate(r);a.equal(completeV07(r,'gui'),false)}})
test('GUI already restored on the first read is valid only with one observed read',()=>{const r=receipt('gui');firstGui(r).restoredTitle=true;singleGui(r).readCount=1;singleGui(r).elapsedMs=firstGui(r).elapsedMs;a.equal(completeV07(r,'gui'),true)})
test('running diagnostic cannot expose arbitrary error, fake path, response text or private values',()=>{const {safeRunningDiagnostic}=require('./run.cjs');const d=safeRunningDiagnostic({steps:[{k:'running phase diagnostic',v:{taskState:'private-task',ledgerCount:1,ledgerState:'failed',errorCode:'secret-token',errorClass:'private prompt',steps:[{nodeType:'ai-process',status:'failed',reason:'NO_INPUT',text:'private'}],fixture:{validation:1,started:0,errors:1,rejected:{missingTag:1,raw:'private'}}}}]});a.equal(d.taskState,null);a.equal(d.ledgerState,'failed');a.equal(d.errorCode,null);a.equal(d.errorClass,null);a.deepEqual(d.steps,[{nodeType:'ai-process',status:'failed',reason:'NO_INPUT'}]);a.equal(d.fixture.rejected.missingTag,1);a.equal(JSON.stringify(d).includes('private'),false)})

// Actual helper code with synthetic, deterministic DOM/time and mouse controls.
// This is controller qualification only; native pointer observations still
// must come from the original hosted Windows Electron fixture.
const {physicalContextClick}=require('./e2/physical-context-click.cjs')
async function withPointerFixture(options,check){
 let time=0,frames=0,moved=false;const actions=[],proofs=[],diagnostics=[]
 const names=['performance','requestAnimationFrame','cancelAnimationFrame','document','innerWidth','innerHeight'],prior=names.map(n=>[n,Object.getOwnPropertyDescriptor(globalThis,n)])
 const blocker={closest:selector=>Boolean(options.dock&&selector.includes('.canvas-dock')),matches:selector=>Boolean(options.cameraMask&&selector.includes('.tl-hit-test-blocker'))}
 const shape={style:{get transform(){return options.shapeMotion?String(frames%2):'fixed'}}},camera={style:{get transform(){return options.cameraMotion?String(frames%2):'fixed'}}}
 const cardEl={
  isConnected:!options.detached,
  contains:hit=>hit===cardEl,
  closest:selector=>selector==='.tl-shape'?shape:selector==='.tl-shapes'?camera:null,
  getAnimations:()=>options.animation?[{playState:'running'}]:[],
  getBoundingClientRect:()=>{if(options.throwLayout&&frames>=3)throw Error('SYNTHETIC_LAYOUT_ERROR');const left=options.outside?-6:100+(options.jitter?frames%2:0)+(options.hoverShift&&moved?10:0);const width=120+(options.resizeJitter?frames%2:0);return {left,top:100,right:left+width,bottom:180,width,height:80}}
 }
 const values={performance:{now:()=>time},requestAnimationFrame:fn=>{if(options.noRaf)return 1;time+=options.frameMs||16;frames++;fn(time);return frames},cancelAnimationFrame:id=>{},document:{visibilityState:options.hidden?'hidden':'visible',elementFromPoint:()=>options.foreign||options.dock||options.cameraMask||options.hoverForeign&&moved?blocker:cardEl},innerWidth:900,innerHeight:700}
 for(const n of names)Object.defineProperty(globalThis,n,{configurable:true,writable:true,value:values[n]})
 const card={evaluate:(fn,arg)=>{if(options.throwTransport||options.throwHover&&moved)throw Error('SYNTHETIC_TRANSPORT_ERROR');return Promise.resolve(fn(cardEl,arg))}}
 const page={mouse:{move:async(x,y)=>{moved=true;actions.push({action:'move',x,y})},click:async(x,y,opts)=>actions.push({action:'click',x,y,button:opts.button})}}
 try{await check(()=>physicalContextClick(page,card,p=>proofs.push(p),d=>diagnostics.push(d)),actions,proofs,()=>({time,frames}),diagnostics)}
 finally{for(const [n,desc] of prior){if(desc)Object.defineProperty(globalThis,n,desc);else delete globalThis[n]}}
}
test('physical context helper qualifies actual code with a stable hit and one real-pointer-shaped right-click',async()=>withPointerFixture({},async(invoke,actions,proofs,clock)=>{await invoke();a.equal(actions.length,2);a.deepEqual(actions.map(x=>x.action),['move','click']);a.equal(actions[1].button,'right');a.equal(actions[0].x,actions[1].x);a.equal(actions[0].y,actions[1].y);a.equal(proofs.length,1);a.ok(proofs[0].stableFrames>=4);a.ok(proofs[0].samePosition&&proofs[0].inside&&proofs[0].hit);a.ok(clock().time<=2000)}))
for(const [name,options,message] of [
 ['detached target',{detached:true},/CONTEXT_TARGET_DETACHED/],
 ['foreign blocker',{foreign:true},/CONTEXT_UNEXPECTED_POINTER_BLOCKER/],
 ['unstable target',{jitter:true,frameMs:100},/CONTEXT_POINTER_NOT_STABLE/],
 ['out of viewport',{outside:true,frameMs:100},/CONTEXT_POINTER_NOT_STABLE/],
 ['fourth stable transition after 2 seconds',{frameMs:450},/CONTEXT_POINTER_NOT_STABLE/],
 ['moved target after hover',{hoverShift:true},/CONTEXT_POINTER_CHANGED_AFTER_HOVER/],
 ['foreign hover hit',{hoverForeign:true},/CONTEXT_POINTER_CHANGED_AFTER_HOVER/]
])test('physical context controller rejects '+name+' without clicking',async()=>withPointerFixture(options,async(invoke,actions)=>{await a.rejects(invoke,message);a.equal(actions.filter(x=>x.action==='click').length,0)}))
const {observeLatestUndo,BUDGET_MS}=require('./v07/undo-live-witness.cjs')
function undoSamples(titles,options={}){
 let now=0,reads=0;const first=[]
 // Shape of the strict public graph.get result: graphNodeDto exposes nodeId,
 // not the underlying source object's id. Include its real required fields.
 const read=async()=>{const index=reads++;now+=options.readMs||0;const title=titles[Math.min(index,titles.length-1)];
  const node={nodeId:'sentinel',type:'text',contractVersion:3,title,x:240,y:160,w:340,h:260,ports:[{id:'out-text',dir:'out',type:'text',required:true,cardinality:'one',name:'文本'}],contentKind:'text'}
  if(options.onlyId){delete node.nodeId;node.id='sentinel'}
  const nodes=options.missing?[]:options.duplicate?[node,structuredClone(node)]:[node]
  const pg=total=>({total,offset:0,nextOffset:null})
  return {projectId:options.wrongProject?'other':'project',view:options.wrongView?'persisted':'latest',graphVersion:8,unsaved:true,total:nodes.length,offset:0,nodes,edges:[],groups:[],backdrops:[],pages:{nodes:pg(nodes.length),edges:pg(0),groups:pg(0),backdrops:pg(0)}}}
 const run=()=>observeLatestUndo({read,projectId:'project',nodeId:'sentinel',originalTitle:'original',now:()=>now,sleep:async ms=>{now+=ms},onFirst:p=>first.push(p)})
 return {run,first,counts:()=>({now,reads})}
}
test('single undo witness polls only actual latest reads, first not restored then restored before save',async()=>{const f=undoSamples(['renamed','original'],{readMs:5});const got=await f.run();a.equal(f.first.length,1);a.equal(f.first[0].restoredTitle,false);a.equal(f.first[0].readCount,1);a.equal(got.restoredTitle,true);a.equal(got.readCount,2);a.ok(got.elapsedMs<=BUDGET_MS)})
test('single undo witness recognizes strict public nodeId; the old raw-id predicate would miss it',async()=>{const f=undoSamples(['original']);const got=await f.run();a.equal(got.restoredTitle,true);a.equal(got.readCount,1);a.equal(f.first[0].restoredTitle,true);a.equal([{nodeId:'sentinel',title:'original'}].some(n=>n.id==='sentinel'&&n.title==='original'),false)})
test('single undo witness rejects unchanged latest within original 24s',async()=>{const f=undoSamples(['renamed']);await a.rejects(f.run,/not observed within 24s/);a.equal(f.counts().now,BUDGET_MS);a.equal(f.first.length,1)})
for(const [name,options,message] of [['persisted instead of latest',{wrongView:true},/identity mismatch/],['wrong project',{wrongProject:true},/identity mismatch/],['missing original sentinel',{missing:true},/must exist exactly once/],['old id-only shape despite correct title',{onlyId:true},/public graph node DTO invalid/],['duplicated public nodeId',{duplicate:true},/must exist exactly once/],['true title after deadline',{readMs:BUDGET_MS+1},/outside 24s/]])test('single undo witness rejects '+name,async()=>{const f=undoSamples(['original'],options);await a.rejects(f.run,message)})

test('new ordinary context diagnostic never emits arbitrary hit names or raw private error values',()=>{const {diagnosticE2}=require('./run.cjs'),marker='UNTRUSTED_PRIVATE_DETAIL_FIXTURE';const rows=[{event:'ordinary-context-pointer-proof',variant:'removed',target:marker,proof:{samePosition:false,inside:true,hit:true,stableFrames:4,raw:marker}},{event:'CHECK_FAILED',label:marker,error:'Error: '+marker}];const d=diagnosticE2(rows);a.equal(d.length,1);a.deepEqual(d[0].ordinaryPointer,{variant:'removed',target:null,stableFrames:4,samePosition:false,inside:true,hit:true});a.equal(JSON.stringify(d).includes(marker),false)})
test('new first/final undo witness projection exposes only bounded anonymous flags and timing',()=>{const {safeGuiUndoDiagnostic}=require('./run.cjs'),marker='UNTRUSTED_PRIVATE_DETAIL_FIXTURE';const r=receipt('gui').rows[0];r.steps.find(s=>s.k==='GUI single undo initial read').v.secret=marker;r.steps.find(s=>s.k==='GUI single undo live observation').v.title=marker;const d=safeGuiUndoDiagnostic(r);a.deepEqual(d.first,{restoredTitle:false,unsaved:false,elapsedMs:12,readCount:1});a.equal(d.single.beforeSave,true);a.equal(d.single.keyboardPresses,1);a.equal(JSON.stringify(d).includes(marker),false)})

test('pointer aggregate distinguishes stable success from post-hover outcome without recording any coordinates',async()=>withPointerFixture({},async(invoke,actions,proofs,clock,ds)=>{await invoke();a.equal(ds.length,2);a.equal(ds[0].stage,'before-hover-stability');a.equal(ds[0].category,'stable-hit');a.equal(ds[0].outcome,'observed');a.equal(ds[0].maxStableFrames,4);a.equal(ds[0].sampledFrames,ds[0].insideFrames);a.equal(ds[0].sampledFrames,ds[0].hitFrames);a.equal(ds[0].movingFrames,0);a.equal(ds[1].stage,'after-hover-check');a.equal(ds[1].outcome,'observed');a.equal(Object.hasOwn(ds[0],'x'),false);a.equal(Object.hasOwn(ds[0],'shapeTransform'),false)}))
test('pointer aggregate proves moving position or shape/camera transforms despite inside/hit, never clicks',async()=>withPointerFixture({jitter:true,shapeMotion:true,cameraMotion:true,animation:true,frameMs:100},async(invoke,actions,proofs,clock,ds)=>{await a.rejects(invoke,/CONTEXT_POINTER_NOT_STABLE/);const d=ds[0];a.equal(d.outcome,'failed');a.equal(d.insideFrames,d.sampledFrames);a.equal(d.hitFrames,d.sampledFrames);a.ok(d.positionMovedFrames>0);a.equal(d.sizeMovedFrames,0);a.ok(d.movingFrames>0&&d.shapeTransformChangedFrames>0&&d.cameraTransformChangedFrames>0&&d.activeAnimationFrames>0);a.ok(d.maxStableFrames<4);a.equal(actions.length,0)}))
test('pointer aggregate distinguishes layout resize from stationary position',async()=>withPointerFixture({resizeJitter:true,frameMs:100},async(invoke,actions,proofs,clock,ds)=>{await a.rejects(invoke,/CONTEXT_POINTER_NOT_STABLE/);const d=ds[0];a.equal(d.positionMovedFrames,0);a.ok(d.sizeMovedFrames>0);a.ok(d.movingFrames>0);a.equal(d.hitFrames,d.sampledFrames);a.equal(actions.length,0)}))
test('pointer aggregate identifies RAF delay versus card jitter and never accepts a late stable frame',async()=>withPointerFixture({frameMs:450},async(invoke,actions,proofs,clock,ds)=>{await a.rejects(invoke,/CONTEXT_POINTER_NOT_STABLE/);const d=ds[0];a.equal(d.category,'frame-after-deadline');a.equal(d.rafCallbacks,5);a.equal(d.lateRafFrames,1);a.equal(d.sampledFrames,4);a.equal(d.maxRafGapMs,450);a.equal(d.maxStableFrames,3);a.equal(d.movingFrames,0);a.equal(actions.length,0)}))
test('pointer aggregate no RAF callback fails at original timed wait, not an unbounded frame wait',async()=>withPointerFixture({noRaf:true,hidden:true},async(invoke,actions,proofs,clock,ds)=>{await a.rejects(invoke,/CONTEXT_POINTER_NOT_STABLE/);const d=ds[0];a.equal(d.category,'raf-deadline');a.equal(d.rafCallbacks,0);a.equal(d.sampledFrames,0);a.equal(d.maxStableFrames,0);a.equal(d.visibility,'hidden');a.equal(actions.length,0)}))
for(const [name,options,count] of [['fixed dock',{dock:true,frameMs:100},'dockFrames'],['camera mask',{cameraMask:true,frameMs:100},'cameraMaskFrames'],['foreign blocker',{foreign:true},'foreignBlockerFrames']])test('pointer aggregate classifies '+name+' without force clicking',async()=>withPointerFixture(options,async(invoke,actions,proofs,clock,ds)=>{await a.rejects(invoke,/CONTEXT_(POINTER_NOT_STABLE|UNEXPECTED_POINTER_BLOCKER)/);const d=ds[0];a.ok(d[count]>0);a.equal(d.hitFrames,0);a.equal(actions.length,0)}))
test('hover change aggregate names fixed phase and rejects actual changed target',async()=>withPointerFixture({hoverShift:true},async(invoke,actions,proofs,clock,ds)=>{await a.rejects(invoke,/CONTEXT_POINTER_CHANGED_AFTER_HOVER/);a.equal(ds[0].outcome,'observed');a.equal(ds[1].stage,'after-hover-check');a.equal(ds[1].category,'hover-changed');a.equal(ds[1].samePosition,false);a.equal(actions.filter(x=>x.action==='click').length,0)}))
test('pointer diagnostic redaction emits only fixed stage, bounded counts and allowed reason, never private text, raw coordinates or transforms',()=>{const {safeContextStability,diagnosticE2}=require('./run.cjs'),marker='UNTRUSTED_POINTER_PRIVATE_FIXTURE';const e={event:'context-stability-diagnostic',variant:'removed',target:'wired',rehydrated:false,diagnostic:{stage:'before-hover-stability',outcome:'failed',category:'rect-or-hit-not-stable',reason:'CONTEXT_POINTER_NOT_STABLE',visibility:'visible',rafCallbacks:30,maxStableFrames:2,insideFrames:29,hitFrames:28,movingFrames:12,positionMovedFrames:11,sizeMovedFrames:0,elapsedMs:2000,shapeTransform:marker,actualBounds:{x:99,title:marker},cameraTransform:marker,maxRafGapMs:999999999,foo:marker}};const d=safeContextStability(e);a.equal(d.stage,'before-hover-stability');a.equal(d.maxStableFrames,2);a.equal(d.maxRafGapMs,null);a.equal(d.reason,'CONTEXT_POINTER_NOT_STABLE');a.equal(d.rafCallbacks,30);a.equal(Object.hasOwn(d,'actualBounds'),false);a.equal(JSON.stringify(d).includes(marker),false);const failed=diagnosticE2([e,{event:'CHECK_FAILED',label:marker,error:'Error: CONTEXT_POINTER_NOT_STABLE'}]);a.deepEqual(failed[0].contextStability,d);a.equal(JSON.stringify(failed).includes(marker),false)})

test('pointer aggregate is emitted from renderer failure with already measured frames before rethrowing a fixed rejection',async()=>withPointerFixture({throwLayout:true},async(invoke,actions,proofs,clock,ds)=>{await a.rejects(invoke,/CONTEXT_POINTER_DIAGNOSTIC_EVALUATION_FAILED/);a.equal(ds.length,1);a.equal(ds[0].category,'evaluation-failed');a.equal(ds[0].rafCallbacks,3);a.equal(ds[0].sampledFrames,2);a.equal(actions.length,0)}))
test('pointer transport unavailable records fixed failed stage and never invents measured counts',async()=>withPointerFixture({throwTransport:true},async(invoke,actions,proofs,clock,ds)=>{await a.rejects(invoke,/SYNTHETIC_TRANSPORT_ERROR/);a.deepEqual(ds,[{stage:'before-hover-stability',outcome:'failed',reason:'CONTEXT_POINTER_DIAGNOSTIC_EVALUATION_UNAVAILABLE',category:'evaluation-unavailable'}]);a.equal(actions.length,0)}))
test('pointer post-hover evaluation unavailable keeps pre-hover aggregate and fails with no click',async()=>withPointerFixture({throwHover:true},async(invoke,actions,proofs,clock,ds)=>{await a.rejects(invoke,/SYNTHETIC_TRANSPORT_ERROR/);a.equal(ds.length,2);a.equal(ds[0].maxStableFrames,4);a.deepEqual(ds[1],{stage:'after-hover-check',outcome:'failed',reason:'CONTEXT_POINTER_DIAGNOSTIC_EVALUATION_UNAVAILABLE',category:'evaluation-unavailable'});a.equal(actions.filter(x=>x.action==='click').length,0)}))
