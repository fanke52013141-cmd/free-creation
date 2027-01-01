'use strict'
// Controls for observation/wrapper only. Not a native GUI or license-gate pass.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm')
const {createHash}=require('node:crypto'),Module=require('node:module')
const {startupDomState,observeProjectOpen,projectOpenInstrument,smokeInstrument,parseStartup,prefix,observeComposerOpen,parseComposer,readFixtureFeature,featurePrefix,observeCancel,parseCancel,readCancelState,cancelPrefix,isCancelObservation,observeGhostRemoval,parseGhostRemoval,ghostPrefix}=require('./startup-probe.cjs')
const node=(label)=>({getClientRects:()=>[{}],getAttribute:()=>label})
function state({pathname,protocol='file:',license=false,fixture=false,list=false}){
 const doc={getElementById:id=>license&&['btn-export-request','btn-import-license'].includes(id)?node('synthetic'):null,
  querySelectorAll:s=>s==='button.project-home-card-open'&&fixture?[node('打开项目 D6 隔离验收')]:[],
  querySelector:s=>s==='.project-home'&&list?node('synthetic'):null}
 return vm.runInNewContext('('+startupDomState.toString()+')()',{
  location:{pathname,protocol},document:doc,getComputedStyle:()=>({visibility:'visible',display:'block'})})
}
test('authorization page needs actual fixed route and both visible license controls',()=>{
 assert.equal(state({pathname:'/test/private/license.html',license:true}),'AUTHORIZATION_PAGE_OBSERVED')
 assert.equal(state({pathname:'/test/private/license.html',license:false}),'UNCLASSIFIED')
 assert.equal(state({pathname:'/test/private/license.html',license:true,protocol:'https:'}),'UNCLASSIFIED')
})
test('project-list evidence preserves fixture absence distinction',()=>{
 assert.equal(state({pathname:'/runner/index.html',fixture:true,list:true}),'PROJECT_LIST_FIXTURE_VISIBLE')
 assert.equal(state({pathname:'/runner/index.html',list:true}),'PROJECT_LIST_WITHOUT_FIXTURE')
 assert.equal(state({pathname:'/runner/index.html'}),'MAIN_RENDERER_OTHER_STATE')
})
test('original click is dispatched once, failed action is rethrown exactly; no retry or approval',async()=>{
 const lines=[],error=new Error('never disclose private payload'),log=x=>lines.push(x)
 let clicked=0,read=0
 await assert.rejects(()=>observeProjectOpen({evaluate:async()=>{read++;return 'AUTHORIZATION_PAGE_OBSERVED'}},async()=>{clicked++;throw error},log),e=>e===error)
 assert.equal(clicked,1);assert.equal(read,1)
 assert.deepEqual(lines,[prefix+'AUTHORIZATION_PAGE_OBSERVED'])
})
test('success performs zero extra page reads, emits only actual successful action marker',async()=>{
 const lines=[];let clicked=0,read=0
 const out=await observeProjectOpen({evaluate:async()=>{read++;throw Error('unexpected')}},async()=>{clicked++;return 'result'},x=>lines.push(x))
 assert.equal(out,'result');assert.equal(clicked,1);assert.equal(read,0)
 assert.deepEqual(parseStartup(lines),{valid:true,state:'PROJECT_LIST_FIXTURE_BUTTON_CLICKED',observed:true})
})
test('unknown, duplicate and dynamic diagnostic strings never leave allowed enum',()=>{
 assert.deepEqual(parseStartup([]),{valid:true,state:'NOT_REACHED',observed:false})
 for(const x of [[prefix+'user-private-url'],[prefix+'UNCLASSIFIED',prefix+'AUTHORIZATION_PAGE_OBSERVED']])
  assert.deepEqual(parseStartup(x),{valid:false,state:'INVALID_RECORD',observed:false})
})
test('exact pinned original source and all assertions remain; wrapper observes only three original click lines and the original hidden wait',()=>{
 // Local independent audit may point to a separate exact pin snapshot. CI reads actual product root.
 const root=process.env.D6_REVIEW_PRODUCT_DIR??path.resolve(__dirname,'../..'),pin=require('./product-pin.json')
 const verify=rel=>{const b=fs.readFileSync(path.join(root,rel));assert.equal(createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex'),pin.blobs[rel]);return b.toString('utf8')}
 const native=verify('scripts/acceptance/agent-flow-plan-native.cjs'),after=projectOpenInstrument(native)
 const a=native.split('\n'),b=after.split('\n')
 assert.equal(a.length,b.length)
 assert.deepEqual(a.map((x,i)=>x===b[i]?null:i+1).filter(Boolean),[24,26,46,47])
 assert(b[23].includes("page.getByRole('button',{name:'打开项目 D6 隔离验收'}).click()"))
 assert(b[25].includes("page.getByRole('button',{name:'描述任务建流程'}).click()"))
 assert(b[45].includes(".flow-graph-preview-panel-item[data-plan-revision=\"2\"]"))
 assert(b[45].includes("getByRole('button',{name:'取消',exact:true}).click()"))
 assert(b[46].includes("item.waitFor({state:'hidden'})"))
 new vm.Script(Module.wrap(after))
 const smoke=verify('scripts/qa-d6-smoke.cjs'),modified=smokeInstrument(smoke)
 assert.equal(modified.replace("'scripts/qa-d6-native-diagnostic/startup-probe-entry.cjs'","'scripts/acceptance/agent-flow-plan-native.cjs'"),smoke)
 assert.throws(()=>projectOpenInstrument(native.replace("打开项目 D6 隔离验收","wrong fixture")),/ANCHOR_MISMATCH/)
})

test('actual feature probe maps only strictly observed booleans or fixed safe errors',async()=>{
 const state=async(r,has=true,throws=false)=>vm.runInNewContext('('+readFixtureFeature.toString()+')()',{
  window:{api:has?{flowStageFeature:async q=>{assert.equal(q.projectId,'d6-project');if(throws)throw Error('secret');return r}}:{}}
 })
 for(const code of ['WORKSPACE_FORBIDDEN','FLOW_PROJECT_INACTIVE','WORKSPACE_DISABLED','LICENSE_REQUIRED']){
  assert.equal(await state({ok:false,error:{code,message:'private'}}),code)
 }
 assert.equal(await state({ok:true,data:{enabled:true}}),'FEATURE_ENABLED')
 assert.equal(await state({ok:true,data:{enabled:false}}),'FEATURE_DISABLED')
 assert.equal(await state({ok:true,data:{enabled:'true'}}),'INVALID_RESPONSE')
 assert.equal(await state({ok:false,error:{code:'private_path'}}),'UNKNOWN_ERROR')
 assert.equal(await state(null,false),'API_UNAVAILABLE')
 assert.equal(await state(null,true,true),'IPC_REJECTED')
})
test('composer diagnostic runs only after the exact original failure, rethrows it without relaxation',async()=>{
 const error=Error('original action failed'),lines=[];let clicked=0,read=0
 await assert.rejects(observeComposerOpen({evaluate:async()=>{read++;return 'WORKSPACE_FORBIDDEN'}},async()=>{clicked++;throw error},x=>lines.push(x)),x=>x===error)
 assert.equal(clicked,1);assert.equal(read,1)
 assert.deepEqual(lines,[featurePrefix+'WORKSPACE_FORBIDDEN'])
 assert.deepEqual(parseComposer(lines),{valid:true,state:'WORKSPACE_FORBIDDEN',observed:true})
})
test('composer success never probes, duplicate or arbitrary diagnostics rejected',async()=>{
 const lines=[];let reads=0
 assert.equal(await observeComposerOpen({evaluate:async()=>{reads++;throw Error('unexpected')}},async()=>42,x=>lines.push(x)),42)
 assert.equal(reads,0)
 assert.deepEqual(parseComposer(lines),{valid:true,state:'COMPOSER_BUTTON_CLICKED',observed:true})
 for(const x of [[featurePrefix+'private_path'],[featurePrefix+'FEATURE_ENABLED',featurePrefix+'FEATURE_DISABLED']]){
  assert.deepEqual(parseComposer(x),{valid:false,state:'INVALID_RECORD',observed:false})
 }
})

const observedBase={kind:'observed',panels:1,v1Cards:0,v2Cards:1,v2Buttons:1,composerV2:true,sideVisible:true,
 buttonVisible:true,buttonDisabled:false,ariaBusy:false,buttonLabel:'CANCEL',hit:'TARGET',host:'OK',hostV1:'discarded',hostV2:'preview',sameScope:true}
test('cancel diagnosis is strict and refuses arbitrary diagnostic strings or keys',()=>{
 assert.equal(isCancelObservation(observedBase),true)
 for(const bad of [{...observedBase,hit:'private-url'},{...observedBase,privateId:'secret'},
  {...observedBase,v2Cards:4},{...observedBase,buttonLabel:'private'},{...observedBase,hostV2:'raw'}, {kind:'clicked',raw:'secret'}])
  assert.deepEqual(parseCancel([cancelPrefix+JSON.stringify(bad)]),{valid:false,kind:'invalid'})
 assert.deepEqual(parseCancel([cancelPrefix+JSON.stringify(observedBase)]),{valid:true,...observedBase})
 assert.deepEqual(parseCancel([cancelPrefix+'{}',cancelPrefix+'{}']),{valid:false,kind:'invalid'})
})
test('actual cancel wrapper probes once only AFTER failure, preserves exact error; success no read',async()=>{
 const error=Error('original cancel timeout'),lines=[];let clicked=0,reads=0
 await assert.rejects(observeCancel({evaluate:async()=>{reads++;return {...observedBase,hit:'SIDE_PANEL'}}},async()=>{clicked++;throw error},x=>lines.push(x)),x=>x===error)
 assert.equal(clicked,1);assert.equal(reads,1);assert.deepEqual(parseCancel(lines),{valid:true,...observedBase,hit:'SIDE_PANEL'})
 assert.equal(await observeCancel({evaluate:async()=>{reads++;throw Error('unexpected')}},async()=>42,x=>lines.push(x)),42)
 assert.equal(reads,1);assert.deepEqual(parseCancel(lines.slice(1)),{valid:true,kind:'clicked'})
})
test('actual bounded page observation identifies side-panel interception and distinct same-scope v1/v2',async()=>{
 const rect={x:10,y:10,width:100,height:40},attrs={'data-plan-revision':'2','aria-busy':'false'}
 const b={getBoundingClientRect:()=>rect,getAttribute:()=>null,disabled:false,contains:()=>false,textContent:'取消'}
 const card={getAttribute:k=>attrs[k],querySelectorAll:()=>[b]}
 const side={getBoundingClientRect:()=>rect,closest:sel=>sel.includes('.side-panel')?side:null}
 const title={textContent:'方案 v2 · 尚未执行',getBoundingClientRect:()=>rect}
 const doc={querySelectorAll:sel=>sel==='.flow-graph-preview-panel-item'?[card]:sel==='.fo-plan strong'?[title]:sel==='.side-panel'?[side]:[],elementFromPoint:()=>side}
 let requests=0
 const a=await vm.runInNewContext('('+readCancelState.toString()+')()',{
  document:doc,getComputedStyle:()=>({display:'block',visibility:'visible'}),setTimeout,clearTimeout,
  window:{innerWidth:800,innerHeight:600,api:{graphFlowAgent:async q=>{requests++;assert.equal(q.action,'list');assert.equal(q.projectId,'d6-project');return {ok:true,data:[
   {projectId:'d6-project',buildId:'private-id-1',state:'discarded',planRevision:{revision:1,scope:'private-scope'}},
   {projectId:'d6-project',buildId:'private-id-2',state:'preview',planRevision:{revision:2,scope:'private-scope'}}]}}}}
 })
 assert.equal(requests,1);assert.equal(isCancelObservation(a),true);assert.equal(a.hit,'SIDE_PANEL');assert.equal(a.buttonLabel,'CANCEL')
 assert.equal(a.sameScope,true);assert.equal(a.hostV1,'discarded');assert.equal(a.hostV2,'preview');assert(!JSON.stringify(a).includes('private'))
})

test('ghost removal diagnostic only after original hidden wait failure, one read and exact same exception',async()=>{
 const error=Error('original 15s hidden wait timed out'),lines=[];let waits=0,reads=0
 const page={evaluate:async()=>{reads++;return {...observedBase,hostV2:'discarded'}}}
 await assert.rejects(observeGhostRemoval(page,async()=>{waits++;throw error},x=>lines.push(x)),x=>x===error)
 assert.equal(waits,1);assert.equal(reads,1)
 assert.deepEqual(parseGhostRemoval(lines),{valid:true,...observedBase,hostV2:'discarded'})
 assert.equal(await observeGhostRemoval(page,async()=>{waits++;return 42},x=>lines.push(x)),42)
 assert.equal(waits,2);assert.equal(reads,1);assert.equal(lines.length,1)
 assert.deepEqual(parseGhostRemoval([]),{valid:true,kind:'not-observed'})
})
test('ghost removal evidence cannot invent a click or expose unknown data or duplicates',()=>{
 for(const x of [[ghostPrefix+JSON.stringify({kind:'clicked'})],[ghostPrefix+JSON.stringify({...observedBase,private:'secret'})],[ghostPrefix+'{}',ghostPrefix+'{}']]){
  const r=parseGhostRemoval(x)
  assert.deepEqual(r,{valid:false,kind:'invalid'})
  assert(!JSON.stringify(r).includes('secret'))
 }
})
