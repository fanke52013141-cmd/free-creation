'use strict'
// Pure projection checker tests only: no Windows, UI, providers, actual data, or business evidence.
const test=require('node:test'),a=require('node:assert/strict'),{completeV07,completeE2,e2Names}=require('./run.cjs')
const step=(k,v)=>({k,v})
function receipt(entry='cli'){
 const row=(scenario,steps)=>({channel:entry,scenario,status:'observed',steps})
 const disk=[step('exact physical rollback',{primaryUnchanged:true,backupUnchanged:true,indexAndTokenUnchanged:true,pendingCopies:0,version:5,explicitStorageRefusal:true,nonRetryable:entry==='gui'?null:true}),step('undo sentinel preserved',true),step('fresh storage failure',[{process:'main',phase:'write-tmp'}])]
 if(entry!=='gui')disk.push(step('disk failure',{code:'COMPOSITE_UPGRADE_ROLLED_BACK',phase:'patch-verify',retryable:false}))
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
test('old GUI checkpoints plus real competing writer are mandatory',()=>{const checks=e2Names('GUI'),end={event:'end',formalSigning:false,failures:[],checks};const rows=[...checks.map(label=>({event:'CHECK_PASS',label})),end];a.equal(completeE2(rows,'GUI'),true);a.equal(completeE2(rows.filter(r=>r.label!=='E5/GUI/concurrent-wired-stale-preview'),'GUI'),false)})
