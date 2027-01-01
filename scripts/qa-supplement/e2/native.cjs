'use strict'
// External fixture. No project or CI mutation; real CLI process / MCP stdio / GUI.
// Scenario business writes are one-shot. Setup graph writes use a stable saved revision; ambiguous outcomes are never retried.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto')
const cp=require('node:child_process'),assert=require('node:assert/strict')
const {HEAD,TREE,versions,one}=require('./fixtures.cjs')
const source=path.resolve(process.argv[2]||'.'), out=path.resolve(process.argv[3]||'private-native-results')
const mode=process.argv[4], accepted=['CLI','MCP','GUI']
if(!accepted.includes(mode)) throw Error('Usage: node native.cjs CLEAN_SOURCE EMPTY_OUTPUT CLI|MCP|GUI')
const git=(...a)=>cp.execFileSync('git',['-C',source,...a],{encoding:'utf8'}).trim()
const exactHead=process.argv[5]||HEAD, exactTree=process.argv[6]||TREE
assert.equal(Boolean(process.argv[5]),Boolean(process.argv[6]),'expected full SHA and tree must be provided together')
assert(/^[0-9a-f]{40}$/.test(exactHead)&&/^[0-9a-f]{40}$/.test(exactTree))
assert.equal(git('rev-parse','HEAD'),exactHead);assert.equal(git('rev-parse','HEAD^{tree}'),exactTree)
if(exactHead!==HEAD)git('merge-base','--is-ancestor',HEAD,exactHead)
assert.equal(git('ls-files','--others','--exclude-standard','--','src','test','scripts','packages','tools'),'', 'untracked candidate source invalidates evidence')
assert.equal(git('status','--porcelain','--untracked-files=no'),'')
if(fs.existsSync(out)) throw Error('Refuse to overwrite earlier results; choose a new output directory')
fs.mkdirSync(out,{recursive:true})
const persist=(event)=>fs.appendFileSync(path.join(out,'observed.jsonl'),JSON.stringify({at:new Date().toISOString(),...event})+'\n')
persist({base:HEAD,head:exactHead,tree:exactTree,mode,platform:process.platform,physical:false,event:'preflight'})
if(process.platform!=='win32'){persist({event:'BLOCKED',reason:'requires native Windows Electron; no execution credited'});process.exit(3)}
for(const key of Object.keys(process.env)) if(/API_KEY|AUTH_TOKEN|GITHUB_TOKEN|OPENAI|PROVIDER_SECRET/i.test(key)) delete process.env[key]
const {launchApp,cli,startMcp,sleep}=require(path.join(source,'scripts/acceptance/lib/e2e-transport.cjs'))
const {revealNativeAction}=require(path.join(source,'scripts/acceptance/lib/reveal-native-action.cjs'))
const {physicalContextClick}=require('./physical-context-click.cjs')
const stampFile=process.argv[7]
assert(stampFile,'a freshly generated prepare-build.cjs BUILD.json is required')
const rawStamp=fs.readFileSync(stampFile),stamp=JSON.parse(rawStamp),digest=b=>crypto.createHash('sha256').update(b).digest('hex')
assert.equal(stamp.head,exactHead);assert.equal(stamp.tree,exactTree);assert.equal(stamp.platform,process.platform)
assert.equal(stamp.sourceLock,digest(fs.readFileSync(path.join(source,'pnpm-lock.yaml'))))
assert.equal(stamp.rawBuildLog,digest(fs.readFileSync(path.join(path.dirname(stampFile),'build.log'))))
const walked={}
function checkOutput(rel){const abs=path.join(source,rel),st=fs.lstatSync(abs);assert(!st.isSymbolicLink());if(st.isDirectory())for(const n of fs.readdirSync(abs))checkOutput(path.join(rel,n));else if(st.isFile())walked[rel.split(path.sep).join('/')]=digest(fs.readFileSync(abs))}
checkOutput('out');assert.deepEqual(walked,stamp.files);assert(walked['out/main/index.js']&&walked['out/main/local-agent.js'])
persist({event:'candidate-build-verified',head:stamp.head,tree:stamp.tree,buildManifest:digest(rawStamp),hashedOutputs:Object.keys(walked).length})
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'free-e2e5-'))
let app,mcp,projectId,callRaw,cmd,page
const checks=[],failures=[]
function subset(r){if(!r)return null;return {status:r.status,error:r.error&&{code:r.error.code,phase:r.error.phase,detail:r.error.detail},data:r.data}}
async function op(name,input){
 // Never issue provider calls or gain approval by proxy. Only pinned manifests authored here can execute.
 const r=await callRaw(name,input);persist({event:'operation',op:name,input_summary:{capabilityId:input.capabilityId||input.manifest?.capabilityId,runId:input.runId,nodeId:input.nodeId,projectId:input.projectId,version:input.version||input.manifest?.version},receipt:subset(r)})
 return r
}
async function ok(name,input){const r=await op(name,input);assert.equal(r?.status,'completed',JSON.stringify(r?.error));return r.data}
async function err(name,input,code){const r=await op(name,input);assert.equal(r?.error?.code,code,JSON.stringify(r?.error));return r.error}
async function milestone(label,action){
 try{await action();checks.push(label);persist({event:'CHECK_PASS',label})}catch(e){failures.push(label);persist({event:'CHECK_FAILED',label,error:e.stack});throw e}
}
const readGraph=()=>ok('graph.get',{projectId})
async function patch(ops){return require('./setup-patch.cjs').setupPatch({projectId,ops,sleep,
 read:view=>ok('graph.get',{projectId,view}),write:input=>op('graph.patch',input)})}
async function bound(id,wire){
 const ops=[{action:'node.create',ref:'inst',nodeType:'composite',title:id,x:wire?520:80,y:80,config:{capabilityId:id,version:'1.0'}}]
 if(wire)ops.push({action:'node.create',ref:'src',nodeType:'text',title:'绑定输入',x:80,y:440,text:'explicit'})
 const {created}=await patch(ops),inst=created.find(x=>x.ref==='inst').nodeId
 if(wire) await patch([{action:'edge.create',from:{nodeId:created.find(x=>x.ref==='src').nodeId,portId:'out-text'},to:{nodeId:inst,portId:'in-x'}}])
 return inst
}
async function ref(nodeId){const n=(await ok('node.get',{projectId,nodeId})).node;return n.config?.ref||n.config}
async function run(m,inputs){
 assert(m.graph.nodes.length===1&&['text','json','image-crop'].includes(m.graph.nodes[0].nodeType)&&m.dependencies.length===1&&m.dependencies[0].id===m.graph.nodes[0].nodeType)
 const {runId}=await ok('composite.execute',{capabilityId:m.capabilityId,version:m.version,inputs,confirmCost:true})
 const result=await ok('composite.execute.wait',{runId,timeoutMs:20000})
 const ledger=await ok('composite.run.get',{runId});return {result,ledger}
}
async function setup(name){
 projectId=(await ok('project.create',{name:'[TEST] '+name})).meta.id;await ok('project.open',{projectId})
}
const rid=(kind,variant)=>kind+'-'+mode.toLowerCase()+'-'+variant
async function flushVersion(id,expected){
 for(let i=0;i<10;i++){await page.keyboard.press('Control+s');await sleep(250);if((await ref(id)).version===expected)return}
 throw Error('PERSISTED_BINDING_DID_NOT_BECOME_'+expected)
}
async function guiRun(id,manifest){
 const prev=new Set((await ok('composite.run.list',{projectId,limit:100})).map(r=>r.id))
 const card=page.locator('.node-card-wrap[data-node-id="'+id+'"]')
 await card.hover();await card.locator('.node-run-btn').click()
 for(let i=0;i<80;i++){
   const r=(await ok('composite.run.list',{projectId,limit:100})).find(r=>!prev.has(r.id)&&r.capabilityId===manifest.capabilityId&&r.capabilityVersion===manifest.version&&r.instanceNodeId===id)
   if(r && ['completed','failed','cancelled','unknown','interrupted'].includes(r.status))return (await ok('composite.run.get',{runId:r.id}))
   await sleep(300)
 }
 throw Error('NO_TERMINAL_GUI_RUN')
}
async function versionCases(change){
 const type=change==='removed'?'text':'json';const contract=await ok('node.type.get',{typeId:type,includeInputContracts:true})
 const {old,next}=versions(rid('v2',change),type,contract,change)
 await setup(old.capabilityId);await ok('composite.publish',{manifest:old})
 const bare=await bound(old.capabilityId,false), wired=change==='removed'?await bound(old.capabilityId,true):null
 const peek=(nodeId,m=next)=>ok('composite.upgrade.preview',{projectId,nodeId,nextManifest:m,includeInputContracts:true})
 const apply=(nodeId,expectedGraphVersion,m=next)=>({projectId,nodeId,nextManifest:m,expectedGraphVersion})
 if(change==='removed'&&mode!=='GUI'){
   await milestone('E5/删默认: drafts cannot mutate published 1.0 or publish minor',async()=>{
    const minor={...structuredClone(next),version:'1.1'};await ok('composite.draft.save',{manifest:minor})
    const first=await ok('composite.get',{capabilityId:old.capabilityId,version:'1.0'})
    assert.equal(first.manifest.inputs[0].defaultValue,'fallback');const diff=await peek(wired,minor)
    assert.equal(diff.impact.defaultChanged[0].change,'removed');await err('composite.publish',{manifest:minor},'PUBLISH_INVALID')
    await err('composite.get',{capabilityId:old.capabilityId,version:'1.1'},'NOT_FOUND')
    assert.equal((await ok('composite.get',{capabilityId:old.capabilityId,version:'1.0'})).contentHash,first.contentHash)
   })
   await milestone('E5/不可应用候选: unpublished, invalid and same-version content; busy is not implied',async()=>{
    const g=await readGraph(), fixed=await ref(wired)
    assert.equal((await peek(wired)).application,'candidate-only')
    await err('composite.upgrade.apply',apply(wired,g.graphVersion),'NOT_FOUND')
    const bad=structuredClone(next);bad.inputs[0].defaultValue=' \t ';const invalid=await peek(wired,bad)
    assert(invalid.issues.some(i=>i.code==='INPUT_DEFAULT_INVALID'));await err('composite.upgrade.apply',apply(wired,g.graphVersion,bad),'UPGRADE_BLOCKED')
    const altered={...structuredClone(old),name:'altered'};assert.equal((await peek(wired,altered)).ok,false)
    await err('composite.upgrade.apply',apply(wired,g.graphVersion,altered),'UPGRADE_BLOCKED')
    assert.deepEqual(await ref(wired),fixed)
   })
 }
 await ok('composite.publish',{manifest:next})
 if(mode==='GUI'){
   const open=async(id,v,rehydratedPhysical=false)=>{
    const card=page.locator('.node-card-wrap[data-node-id="'+id+'"]');const samples=[]
    // Native pointer access is part of this check. Only normal zoom controls may
    // reveal an offscreen/dock-covered card; unexpected independent blockers
    // still fail. No force, DOM clicks, synthetic event or coordinate mutation.
    try{
      await revealNativeAction(page,card,{samples})
      // Use the same actual stationary-target pointer path both before and
      // after a real project reopen. Playwright locator actionability can
      // continually report animation instability despite the real target hit.
      // The physical helper still requires 4 stable frames within 2 seconds,
      // revalidates after hover, and performs ONE ordinary right-click.
      const target=id===bare?'bare':id===wired?'wired':null;assert(target)
      await physicalContextClick(page,card,proof=>persist({event:rehydratedPhysical?'rehydrated-context-pointer-proof':'ordinary-context-pointer-proof',variant:change,target,proof}),diagnostic=>persist({event:'context-stability-diagnostic',variant:change,target,rehydrated:rehydratedPhysical,diagnostic}))
    }
    finally{persist({event:'native-pointer-samples',variant:change,samples})}
    const menu=page.locator('.node-context-menu button:has-text("升级节点流")');await menu.waitFor({state:'visible'});await menu.click()
    const d=page.locator('.modal-shell[aria-label="升级节点流"]')
    await d.locator('select[aria-label="目标版本"]').selectOption(v)
    await d.locator('.composite-modal-pass,.composite-issue-list.is-blocking').waitFor({timeout:20000});return d
   }
   await milestone('GUI/'+change+'/preview-and-binding',async()=>{
    const diag=await open(bare,next.version),body=await diag.innerText()
    assert(body.includes(({added:'新增',changed:'替换',removed:'移除'})[change]+'默认值'));assert(!body.includes('old-local-only')&&!body.includes('new-local-only'))
    const confirm=diag.getByRole('button',{name:'确认升级',exact:true})
    assert.equal(await confirm.isEnabled(),change!=='removed')
    await diag.screenshot({path:path.join(out,change+'-preview.png')})
    if(change==='removed')await diag.getByRole('button',{name:'取消',exact:true}).click()
    else await confirm.click()
    await diag.waitFor({state:'detached'});await flushVersion(bare,change==='removed'?'1.0':next.version)
    if(change==='removed'){const d=await open(wired,next.version);await d.getByRole('button',{name:'确认升级',exact:true}).click();await d.waitFor({state:'detached'});await flushVersion(wired,next.version)}
   })
   if(change==='removed'){
    await milestone('E5/GUI/one-undo-reopen-after-wired-upgrade',async()=>{
     const before=(await readGraph()).edges
     await page.keyboard.press('Control+z');await flushVersion(wired,'1.0')
     const project=projectId
     const temporary=(await ok('project.create',{name:'[TEST] reopen witness'})).meta.id
     await ok('project.open',{projectId:temporary});await ok('project.open',{projectId:project})
     assert.equal((await ref(wired)).version,'1.0');assert.equal((await ref(bare)).version,'1.0');assert.deepEqual((await readGraph()).edges,before)
    })
    await milestone('E5/GUI/concurrent-wired-stale-preview',async()=>{
     const d=await open(wired,next.version,true),confirm=d.getByRole('button',{name:'确认升级',exact:true})
     assert(await confirm.isEnabled());const fixed=await ref(wired),g=await readGraph()
     // A legitimate competing writer AFTER the actual GUI preview; never refresh the stale preview/retry.
     const winning=await patch([{action:'node.create',ref:'concurrent',nodeType:'text',title:'并发编辑',x:1050,y:480}])
     const winner=winning.created.find(n=>n.ref==='concurrent').nodeId
     assert((await readGraph()).graphVersion>g.graphVersion)
     await confirm.click();await d.getByText(/画布或目标版本已变化|版本已变化|重新预检/).first().waitFor()
     assert.deepEqual(await ref(wired),fixed);assert.equal((await ref(bare)).version,'1.0')
     const after=await readGraph();assert.deepEqual(after.edges,g.edges)
     assert.equal((await ok('node.get',{projectId,nodeId:winner})).node.title,'并发编辑')
     await d.getByRole('button',{name:'取消',exact:true}).click();await d.waitFor({state:'detached'})
    })
   }else{
    await milestone('V05/GUI/'+change+'/execute-omitted-explicit',async()=>{
     const omitted=await guiRun(bare,next);assert.equal(omitted.run.status,'completed');assert.deepEqual(omitted.run.outputValues['out-y'],{kind:'json',data:'new-local-only'});assert.equal(omitted.steps.filter(s=>s.status==='completed').length,1)
     const explicit={mode:'override-X'}
     const created=await patch([{action:'node.create',ref:'json-src',nodeType:'json',title:'手工供值',x:540,y:70,text:JSON.stringify(explicit)}])
     const src=created.created.find(v=>v.ref==='json-src').nodeId,card=page.locator('.node-card-wrap[data-node-id="'+src+'"]')
     await card.hover();await card.locator('.node-run-btn').click()
     let has=false
     for(let i=0;i<30&&!has;i++){
      await page.keyboard.press('Control+s');await sleep(350)
      const o=await ok('output.get',{projectId,nodeId:src});has=o.outputs.some(v=>v.portId==='out-json'&&v.kind==='json')
     }
     assert(has,'source GUI execution must produce out-json before wiring')
     await patch([{action:'edge.create',from:{nodeId:src,portId:'out-json'},to:{nodeId:bare,portId:'in-x'}}])
     const changed=await guiRun(bare,next);assert.equal(changed.run.status,'completed');assert.deepEqual(changed.run.outputValues['out-y'],{kind:'json',data:explicit});assert.equal(changed.steps.filter(s=>s.status==='completed').length,1)
     assert.equal((await ref(bare)).version,next.version)
    })
   }
   return
 }
 if(change==='removed'){
  await milestone('E5/新主版空实例',async()=>{
   const before=await ref(bare),r=await peek(bare);assert.equal(r.application,'blocked');assert.equal(r.ok,false)
   await err('composite.upgrade.apply',apply(bare,(await readGraph()).graphVersion),'UPGRADE_BLOCKED');assert.deepEqual(await ref(bare),before)
  })
  await milestone('E5/并发改图',async()=>{
   const before=await ref(wired),g=await readGraph();assert.equal((await peek(wired)).application,'eligible')
   await patch([{action:'node.create',nodeType:'text',title:'合法的并发修改',x:1100,y:120}])
   await err('composite.upgrade.apply',apply(wired,g.graphVersion),'REVISION_CONFLICT');assert.deepEqual(await ref(wired),before)
  })
  await milestone('E5/连线实例',async()=>{
   const g=await readGraph(),ready=await peek(wired);assert.equal(ready.ok,true);assert.equal(ready.impact.defaultChanged[0].connections.length,1)
   await ok('composite.upgrade.apply',apply(wired,g.graphVersion));assert.equal((await ref(wired)).version,'2.0')
   const live=await readGraph();assert.deepEqual(live.edges,g.edges);assert.equal((await ref(bare)).version,'1.0')
  })
 }else{
  await milestone('V05/'+change+'/redaction-real-fallback-override',async()=>{
   const r=await peek(bare);assert.equal(r.impact.defaultChanged[0].change,change);assert.equal(r.impact.defaultChanged[0].callerMustProvide,false)
   assert(!JSON.stringify(r).includes('old-local-only')&&!JSON.stringify(r).includes('new-local-only'))
   for(const [input,wanted] of [[[],'new-local-only'],[[{portId:'in-x',value:{kind:'json',data:'override-X'}}],'override-X']]){
    const {result,ledger}=await run(next,input);assert.equal(result.status,'completed');assert.deepEqual(result.outputs['out-y'],{kind:'json',data:wanted});assert.equal(ledger.steps.filter(s=>s.status==='completed').length,1)
   }
  })
 }
}
async function crop(){
 await setup(rid('e2','crop'));const id=rid('crop','probe'),spec=await ok('node.type.get',{typeId:'image-crop',includeInputContracts:true}),m=one(id,'image-crop',spec);m.inputs[0].required=false
 await milestone('E2/弱化发布: validate,publish,not-stored',async()=>{
  const v=await ok('composite.validate',{manifest:m});assert(v.issues.some(i=>i.code==='REQUIRED_INPUT_UNBOUND'));await err('composite.publish',{manifest:m},'PUBLISH_INVALID')
  await err('composite.get',{capabilityId:id,version:'1.0'},'NOT_FOUND')
 })
 m.inputs[0].required=true;await ok('composite.publish',{manifest:m})
 await milestone('E2/缺图: zero steps',async()=>{
  const {result,ledger}=await run(m,[]);assert.equal(result.status,'failed');assert.equal(result.failure.code,'INPUT_REQUIRED');assert.equal(ledger.steps.length,0)
 })
 await milestone('E2/合法图: local image transform + input byte preservation',async()=>{
  const dst=path.join(dir,'agent-exports','image.png');fs.mkdirSync(path.dirname(dst),{recursive:true});fs.copyFileSync(path.join(source,'qa-fixtures/media/images/I-A.png'),dst)
  const asset=await ok('media.import',{projectId,filePath:dst,name:'local-image.png'});assert.equal(asset.kind,'image')
  const {result,ledger}=await run(m,[{portId:'in-x',value:{kind:'media',mediaId:asset.mediaId}}])
  assert.equal(result.status,'completed');const picture=result.outputs['out-y'];assert.equal(picture.kind,'image');assert.notEqual(picture.mediaId,asset.mediaId)
  assert.equal(ledger.steps.filter(s=>s.status==='completed').length,1)
  const contained=(rel)=>{const p=path.resolve(dir,rel);assert(p.startsWith(path.resolve(dir)+path.sep));return p}
  assert.deepEqual(fs.readFileSync(contained(asset.path)),fs.readFileSync(dst))
  const bytes=fs.readFileSync(contained(picture.mediaPath));assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a')
  persist({event:'artifact',runId:result.runId,bytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex')})
 })
}
async function guiCrop(){
 await setup(rid('e2','gui-crop'))
 const m=one(rid('crop','gui-runtime'),'image-crop',await ok('node.type.get',{typeId:'image-crop',includeInputContracts:true}))
 await ok('composite.publish',{manifest:m})
 const target=await bound(m.capabilityId,false)
 // On an unconnected published required input, the GUI stops before dispatch at
 // its actual input dialog; CLI/MCP directly submit and check failed INPUT_REQUIRED
 // ledgers with zero steps. This GUI observation is not that runtime observation.
 await milestone('E2/GUI/缺图: required image dialog blocks dispatch and leaves no run',async()=>{
  const ids=async()=>(await ok('composite.run.list',{projectId,limit:100})).map(r=>r.id).sort()
  const before=await ids(),card=page.locator('.node-card-wrap[data-node-id="'+target+'"]')
  await card.hover();await card.locator('.node-run-btn').click()
  const form=page.getByRole('dialog',{name:'补充运行输入',exact:true});await form.waitFor()
  const group=form.locator('.workflow-inputs-row').filter({has:page.locator('input[type="file"][accept="image/*"]')})
  assert.equal(await group.count(),1);assert.equal(await group.locator('.is-required').innerText(),'必填')
  const submit=form.getByRole('button',{name:'开始运行',exact:true});assert.equal(await submit.isDisabled(),true)
  assert.deepEqual(await ids(),before);await form.getByRole('button',{name:'取消运行',exact:true}).click()
  await form.waitFor({state:'hidden'});await card.locator('.node-run-btn:not(:disabled)').waitFor()
  assert.deepEqual(await ids(),before)
 })
 await milestone('E2/GUI/合法图: actual second run with wired image and real output PNG',async()=>{
  const file=path.join(dir,'agent-exports','gui-input.png');fs.mkdirSync(path.dirname(file),{recursive:true});fs.copyFileSync(path.join(source,'qa-fixtures/media/images/I-A.png'),file)
  const asset=await ok('media.import',{projectId,filePath:file})
  const added=await patch([{action:'node.create',ref:'img',nodeType:'image',title:'测试参考图',media:{mediaId:asset.mediaId},x:540,y:80}])
  const image=added.created.find(a=>a.ref==='img').nodeId
  await patch([{action:'edge.create',from:{nodeId:image,portId:'out-image'},to:{nodeId:target,portId:'in-x'}}])
  const record=await guiRun(target,m)
  assert.equal(record.run.status,'completed');assert.equal(record.steps.filter(s=>s.status==='completed').length,1)
  const v=record.run.outputValues['out-y'];assert.equal(v.kind,'image');assert.notEqual(v.mediaId,asset.mediaId)
  function leaf(rel){const x=path.resolve(dir,rel);assert(x.startsWith(path.resolve(dir,'projects',projectId,'media')+path.sep));return x}
  const bytes=fs.readFileSync(leaf(v.mediaPath));assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');assert.deepEqual(fs.readFileSync(leaf(asset.path)),fs.readFileSync(file))
  await page.screenshot({path:path.join(out,'gui-crop-output.png')});persist({event:'artifact',nodeId:target,runId:record.run.id,bytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex')})
 })
}
async function asrNegative(){
 await setup(rid('e2','asr'))
 const spec=await ok('node.type.get',{typeId:'asr-subtitle',includeInputContracts:true})
 const m=one(rid('e2','asr-pair'),'asr-subtitle',spec),model=m.graph.nodes[0]
 m.graph.nodes=['first','second'].map(id=>({...structuredClone(model),id,config:JSON.stringify({backend:'local'})}))
 m.inputs=['audio','video'].map(type=>({id:type,label:type,type,required:false,cardinality:'one',targets:type==='audio'?[{nodeId:'first',portId:'in-audio'},{nodeId:'second',portId:'in-audio'}]:[{nodeId:'second',portId:'in-video'}]}))
 m.outputs=[{id:'caption',label:'caption',type:'text',required:true,cardinality:'one',source:{nodeId:'first',portId:'out-text'}}]
 await ok('composite.publish',{manifest:m})
 const media=[]
 for(const [kind,file] of [['audio','A-SPEECH.wav'],['video','V-AV.mp4']]){
  const dst=path.join(dir,'agent-exports',file);fs.mkdirSync(path.dirname(dst),{recursive:true})
  fs.copyFileSync(path.join(source,'qa-fixtures/media',kind,file),dst)
  const asset=await ok('media.import',{projectId,filePath:dst,name:file});assert.equal(asset.kind,kind)
  media.push({portId:'in-'+kind,value:{kind:'media',mediaId:asset.mediaId}})
 }
 await milestone('E2/ASR互斥: only second has both; zero started/recorded steps',async()=>{
  assert(m.graph.nodes.every(n=>n.nodeType==='asr-subtitle'&&JSON.parse(n.config).backend==='local'))
  const {runId}=await ok('composite.execute',{capabilityId:m.capabilityId,version:m.version,inputs:media,confirmCost:true})
  const r=await ok('composite.execute.wait',{runId,timeoutMs:20000}),ledger=await ok('composite.run.get',{runId})
  assert.equal(r.status,'failed');assert.equal(r.failure.code,'INPUT_EXCLUSIVE_GROUP');assert.equal(r.failure.nodeId,'second');assert.equal(ledger.steps.length,0)
 })
 // No ASR model download, remote inference or proxying a human. Positive physical branch stays open without an installed offline model.
}
async function main(){
 try{
  const session=await launchApp(dir,'[TEST] E2 E5 V05 - no human approval');app=session.app;page=session.page
  callRaw=async(op,input)=>(await cli(dir,op.split('.'),input)).response
  if(mode==='MCP'){mcp=await startMcp(dir,{instanceId:session.instanceId,pid:session.pid},'full');callRaw=(op,input)=>mcp.call(op,input)}
  persist({event:'connected',transport:mode,physical:true,newProfile:true,paidServices:false})
  for(const variant of ['added','changed','removed'])try{await versionCases(variant)}catch(e){failures.push(variant);persist({event:'scenario_failed',variant,error:e.stack})}
  for(const [name,test] of mode==='GUI'?[['gui-crop',guiCrop],['gui-contract-boundaries',()=>require('./gui-negatives.cjs').checkGUI({page,rid,setup,one,ok,bound,patch,guiRun,readGraph,project:()=>projectId,source,dir,milestone,persist,reveal:revealNativeAction})]]:[['crop',crop],['asr-negative',asrNegative]])try{await test()}catch(e){failures.push(name);persist({event:'scenario_failed',variant:name,error:e.stack})}
 } catch(e){failures.push('startup');persist({event:'blocked_or_failure',error:e.stack})}
 finally{await mcp?.close();await app?.close();persist({event:'end',checks,failures,formalSigning:false});if(failures.length)process.exitCode=1}
}
main().catch(e=>{console.error(e);process.exitCode=1})
