'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const {managedDraft,verifiedCurrent,pruneVerifiedDrafts,REPO,REF}=require('./release-retention.cjs')
const sha='f'.repeat(40), oldSha='a'.repeat(40), earlier='b'.repeat(40), unrelated='c'.repeat(40)
const expected=[0,1,2,3].map(i=>({name:`edition-${i}.zip`,size:i+100,sha256:String(i).repeat(64)}))
const assets=expected.map(e=>({name:e.name,size:e.size,digest:'sha256:'+e.sha256,state:'uploaded'}))
function draft(id,revision,patch={}){const short=revision.slice(0,12);return {id,draft:true,target_commitish:revision,tag_name:'lite-portable-'+short,name:'Free Creation Lite · '+short,body:'内测便携包（非公开草稿），来源提交：'+revision+'\n',assets:structuredClone(assets),...patch}}
function fixture(extra=[]){const state=[draft(1,sha),draft(2,oldSha),draft(3,earlier),...extra],deleted=[];let branch=sha
  const api={list:()=>structuredClone(state),get:id=>structuredClone(state.find(r=>r.id===id)),head:()=>branch,ancestor:(a,b)=>[oldSha,earlier].includes(a)&&b===sha,remove:id=>{deleted.push(id);state.splice(state.findIndex(r=>r.id===id),1)}}
  return {api,state,deleted,setHead:x=>branch=x,params:{repo:REPO,ref:REF,sha,event:'push',expected}}
}
test('keeps only the verified current branch draft, preserving public/foreign/non-ancestor releases',()=>{
  const x=fixture([draft(4,oldSha,{draft:false}),draft(5,unrelated),draft(6,oldSha,{name:'Another product'}),draft(7,oldSha,{body:'unverified manual release'})]);const r=pruneVerifiedDrafts(x.params,x.api)
  assert.deepEqual(r,{kept:1,removed:[2,3],remainingManaged:1});assert.deepEqual(x.state.map(q=>q.id),[1,4,5,6,7]);assert.deepEqual(x.deleted,[2,3])
})
test('never removes anything without exact repository and branch authorization',()=>{for(const patch of [{repo:'foreign/repo'},{ref:'refs/heads/main'},{ref:'refs/heads/lite/portable-other'},{event:'workflow_dispatch'}]){const x=fixture();assert.throws(()=>pruneVerifiedDrafts({...x.params,...patch},x.api),/outside authorized/);assert.deepEqual(x.deleted,[])}})
test('unverified or partial current draft prevents any removal',()=>{for(const mut of [r=>r.assets.pop(),r=>r.assets[0].size++,r=>r.assets[0].digest=null,r=>r.assets[0].state='starter',r=>r.assets[1].name=r.assets[0].name,r=>r.draft=false,r=>r.target_commitish=earlier]){const x=fixture();mut(x.state[0]);assert.throws(()=>pruneVerifiedDrafts(x.params,x.api),/uniquely verified/);assert.deepEqual(x.deleted,[])}})
test('duplicate exact revision is rejected, preserving backups',()=>{const x=fixture([draft(8,sha)]);assert.throws(()=>pruneVerifiedDrafts(x.params,x.api),/uniquely verified/);assert.deepEqual(x.deleted,[])})
test('branch changed during planning prevents deletion',()=>{const x=fixture();x.api.ancestor=(a,b)=>{x.setHead(unrelated);return a!==unrelated};assert.throws(()=>pruneVerifiedDrafts(x.params,x.api),/Branch advanced/);assert.deepEqual(x.deleted,[])})
test('rechecks both the new artifact and old draft identity before deleting',()=>{const x=fixture();x.api.get=id=>id===2?draft(2,oldSha,{draft:false}):draft(id,sha);assert.throws(()=>pruneVerifiedDrafts(x.params,x.api),/Old draft identity changed/);assert.deepEqual(x.deleted,[])})
test('rechecks uploaded asset checksum before every destructive step',()=>{const x=fixture();x.api.get=id=>{const r=draft(id,id===1?sha:oldSha);if(id===1)r.assets[0].digest='sha256:'+'9'.repeat(64);return r};assert.throws(()=>pruneVerifiedDrafts(x.params,x.api),/New draft changed/);assert.deepEqual(x.deleted,[])})
test('an API delete that reports success but changes nothing fails final readback',()=>{const x=fixture();x.api.remove=id=>x.deleted.push(id);assert.throws(()=>pruneVerifiedDrafts(x.params,x.api),/verification failed/);assert.deepEqual(x.deleted,[2,3])})
test('identity predicate cannot mistake a draft name or prefix for a managed release',()=>{assert.ok(managedDraft(draft(1,sha)));for(const p of [{tag_name:'lite-portable-other'},{body:'draft'},{target_commitish:'HEAD'},{name:'Free Creation Lite'},{draft:false}])assert.equal(managedDraft(draft(1,sha,p)),false);assert.equal(verifiedCurrent(draft(1,sha),sha,expected),true)})
