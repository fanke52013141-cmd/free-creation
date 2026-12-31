'use strict'
// Private supplemental verification driver; never part of checked-out product; no business response injection.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),assert=require('node:assert/strict'),cp=require('node:child_process')
const root=path.resolve(process.argv[2]||'.'),base=process.argv[3]&&path.resolve(process.argv[3])
if(!base||fs.existsSync(base))throw Error('Pass a NEW private receipt directory as argument 2')
fs.mkdirSync(base,{recursive:true})
const SHA=process.env.V07_EXPECTED_HEAD||'29a3dbb8c9c35401564eba68cf81b774de9b8033',TREE=process.env.V07_EXPECTED_TREE||'b6e951943d207c07f540e67694d7d4040554c8bb';assert(/^[0-9a-f]{40}$/.test(SHA)&&/^[0-9a-f]{40}$/.test(TREE));assert.equal(!!process.env.V07_EXPECTED_HEAD,!!process.env.V07_EXPECTED_TREE,'provide approved candidate commit AND tree as a pair')
const git=(...args)=>cp.execFileSync('git',['-C',root,...args],{encoding:'utf8'}).trim()
assert.equal(git('rev-parse','HEAD'),SHA); assert.equal(git('rev-parse','HEAD^{tree}'),TREE); assert.equal(git('status','--porcelain','--untracked-files=all'),'')
const {cli,ok,launchApp,startMcp,mcpOk,sleep}=require(path.join(root,'scripts/acceptance/lib/e2e-transport.cjs'))
const {revealNativeAction}=require(path.join(root,'scripts/acceptance/lib/reveal-native-action.cjs'))
const evidence={driverSha256:crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex'),runner:{id:process.env.GITHUB_RUN_ID||null,attempt:process.env.GITHUB_RUN_ATTEMPT||null},head:SHA,tree:TREE,platform:process.platform,arch:process.arch,started:new Date().toISOString(),rows:[],nativePass:false}
const build=require(path.join(root,'scripts/check-build-entries.cjs'));evidence.buildEntries=build.checkEntries(path.join(root,'out'),true);evidence.buildSha256=Object.fromEntries([...build.REQUIRED,...build.QA.map(x=>'main/'+x+'.js'),...fs.readdirSync(path.join(root,'out/renderer/assets')).filter(x=>/^index-.+\.js$/.test(x)).map(x=>'renderer/assets/'+x)].map(f=>[f,crypto.createHash('sha256').update(fs.readFileSync(path.join(root,'out',f))).digest('hex')]))
const dump=()=>fs.writeFileSync(path.join(base,'report.json'),JSON.stringify(evidence,null,2))
const digest=x=>crypto.createHash('sha256').update(x).digest('hex')
const record=(row,k,v)=>{row.steps.push({at:new Date().toISOString(),k,v});dump();return v}
async function poll(fn,predicate,label,ms=24000){const until=Date.now()+ms;let value;do{value=await fn();if(predicate(value))return value;await sleep(350)}while(Date.now()<until);throw Error(label+': '+JSON.stringify(value).slice(0,420))}
function permitSyntheticEnv(){for(const key of Object.keys(process.env)){if(/(^|_)(OPENAI|ANTHROPIC|AZURE_OPENAI|GEMINI|TOAPIS|GH|GITHUB|HF|DEEPSEEK|VOLC|ARK)_(API_)?(KEY|TOKEN|SECRET)/i.test(key))delete process.env[key]} delete process.env.CANVAS_DATA_DIR;delete process.env.ELECTRON_RENDERER_URL;delete process.env.CANVAS_AGENT_RENDERER_URL}
function manifest(cap,version,asset,wait){let item={id:'poster',label:'样图',type:'image',required:true,cardinality:'one',source:{nodeId:'i1',portId:'out-image'}}
let im={id:'i1',nodeType:'image',contractVersion:3,title:'隔离测试图片',dx:0,dy:0,w:340,h:260,mediaRefs:[{mediaId:asset.id,mediaPath:asset.path,mime:asset.mime}],ports:[{id:'out-image',name:'图片',dir:'out',type:'image',required:true,cardinality:'one'}]}
const d={schemaVersion:1,runtimeVersion:2,capabilityId:cap,version,name:cap,inputs:[],outputs:[item],graph:{nodes:[im],edges:[]},dependencies:[{kind:'node',id:'image',contractVersion:3}]}
if(wait){d.graph.nodes.push({id:'human',nodeType:'human-task',contractVersion:1,title:'不代签',dx:400,dy:0,w:340,h:260,config:JSON.stringify({schemaVersion:1,outputType:'text'}),ports:[{id:'in-text',name:'文本',dir:'in',type:'text',required:false,cardinality:'many'},{id:'out-text',name:'文本',dir:'out',type:'text',required:true,cardinality:'one'}]});d.dependencies.push({kind:'node',id:'human-task',contractVersion:1});d.outputs.push({id:'human',label:'待人工',type:'text',required:true,cardinality:'one',source:{nodeId:'human',portId:'out-text'}});d.executionPolicy={timeoutMs:120000,maxConcurrency:2,maxDepth:5,maxExpandedNodes:40,maxExpandedEdges:120,waitForInput:true,requiresManualGate:true}}
return d}
async function rowCase(channel,scenario){
const row={channel,scenario,status:'running',steps:[]};evidence.rows.push(row);dump()
const d=fs.mkdtempSync(path.join(os.tmpdir(),'canvas-v07-'+channel+'-')),cap='v-seven-'+channel+'-'+scenario
let ses=null,mcp=null,pid,id,aux,asset,oldRun,oldSig,oldEdges,oldAsset,oldReferenceCounts,anchor,beforeToken,shotNum=0,heldProvider=null,heldModelKey=null,heldTag=null
const cc=async(op,x)=>ok(await cli(d,op.split('.'),x),op)
const raw=async(op,x)=>channel==='mcp'?await mcp.call(op,x):(await cli(d,op.split('.'),x)).response
const read=async(op,x)=>channel==='mcp'?mcpOk(await mcp.call(op,x),op):await cc(op,x)
const graph=()=>cc('graph.get',{projectId:pid}),gv=async()=>(await graph()).graphVersion
const settled=async()=>{let previous=-1;return poll(async()=>{const l=await cc('graph.get',{projectId:pid,view:'latest'}),p=await cc('graph.get',{projectId:pid,view:'persisted'});assert.equal(l.projectId,pid);assert.equal(p.projectId,pid);assert.equal(l.view,'latest');assert.equal(p.view,'persisted');const ready=!l.unsaved&&l.graphVersion===p.graphVersion&&previous===p.graphVersion;previous=l.unsaved?-1:p.graphVersion;return ready?p.graphVersion:null},n=>Number.isSafeInteger(n),'read stable graph revision',12000)}
const projectFile=()=>path.join(d,'projects',pid,'project.json')
const diskWitness=async()=>{
 const main=projectFile(),primary=fs.readFileSync(main),backup=fs.readFileSync(main+'.bak'),raw=JSON.parse(primary.toString('utf8'))
 const index=await ses.app.evaluate(({app},{d,pid})=>{const req=process.getBuiltinModule('module').createRequire(app.getAppPath()+'/package.json'),db=new(req('better-sqlite3'))(d+'/app.db',{readonly:true,fileMustExist:true});try{return db.prepare('SELECT p.*, b.token AS rollback_commit_token FROM projects p LEFT JOIN project_batch_commits b ON b.project_id=p.id WHERE p.id=? AND p.deleted=0').get(pid)}finally{db.close()}},{d,pid});assert(index);assert.equal(index.graph_version,raw.meta.graphVersion)
 const pending=['.batch-rollback','.restore-tmp','.bak.restore-tmp','.batch-rollback.restore-tmp','.local-recovery','.local-recovery.tmp'].filter(suffix=>{try{fs.lstatSync(main+suffix);return true}catch(e){if(e.code==='ENOENT')return false;throw e}})
 return {primary:digest(primary),backup:digest(backup),index,version:raw.meta.graphVersion,pending}
}
const saveEvents=async(since)=>{const got=await cc('diagnostics.query',{since,limit:200});return got.events.filter(e=>e.projectId===pid&&e.process==='main'&&e.event==='project.save.completed')}

const node=async()=>(await cc('node.get',{projectId:pid,nodeId:id})).node
const out=async()=>(await cc('output.get',{projectId:pid,nodeId:id})).outputs
const runRows=()=>cc('composite.run.list',{projectId:pid,limit:60})
const ss=async(label)=>{if(channel==='gui'){const file=channel+'-'+scenario+'-'+String(++shotNum).padStart(2,'0')+'-'+label+'.png';await ses.page.screenshot({path:path.join(base,file)});record(row,'screenshot',file)}}
const start=async()=>{ses=await launchApp(d,'[TEST] V07 private '+channel+' '+scenario);if(channel==='mcp')mcp=await startMcp(d,ses,'full')}
const stop=async()=>{if(mcp){await mcp.close();mcp=null}if(ses){await ses.app.close();ses=null}}
const patch=async(ops)=>require('../e2/setup-patch.cjs').setupPatch({projectId:pid,ops,sleep,read:view=>cc('graph.get',{projectId:pid,view}),write:async input=>(await cli(d,['graph','patch'],input)).response})
const before=async()=>{const a=path.resolve(d,asset.path),p=path.relative(path.resolve(d,'projects',pid),a);assert(!p.startsWith('..')&&!path.isAbsolute(p));const bytes=fs.readFileSync(a);assert.equal(bytes.subarray(1,4).toString(),'PNG')
const dg=await graph(),arr=dg.edges.filter(e=>JSON.stringify(e).includes(id)&&JSON.stringify(e).includes(aux));assert.equal(arr.length,1)
const run=await cc('composite.run.get',{runId:oldRun});assert.equal(run.run.id,oldRun);assert.equal(run.run.status,'completed');const rawHist=await ses.app.evaluate(({app},{d,r,aid,cap,pid})=>{const req=process.getBuiltinModule('module').createRequire(app.getAppPath()+'/package.json'),db=new(req('better-sqlite3'))(d+'/app.db',{readonly:true,fileMustExist:true});try{return {registry:db.prepare('SELECT id,kind,mime,path,size_bytes FROM media WHERE id=?').all(aid),versions:db.prepare('SELECT version,content_hash,manifest FROM composite_versions WHERE capability_id=? ORDER BY version').all(cap),index:db.prepare('SELECT graph_version FROM projects WHERE id=?').get(pid),run:db.prepare('SELECT * FROM composite_runs WHERE id=?').get(r),steps:db.prepare('SELECT * FROM composite_run_steps WHERE run_id=? ORDER BY step_key').all(r)}}finally{db.close()}},{d,r:oldRun,aid:asset.id,cap,pid});assert(rawHist.steps.length>0);assert.equal(rawHist.run.instance_node_id,id);const rd=JSON.stringify({run:rawHist.run,steps:rawHist.steps});const hits=(v,needle)=>{if(Array.isArray(v))return v.reduce((n,e)=>n+hits(e,needle),0);if(v&&typeof v==='object')return Object.values(v).reduce((n,e)=>n+hits(e,needle),0);return v===needle?1:0};const rawGraph=JSON.parse(fs.readFileSync(path.join(d,'projects',pid,'project.json'),'utf8'));assert.equal(rawHist.index.graph_version,rawGraph.meta.graphVersion,'SQLite/file graph version diverged');const rawConfig=JSON.parse(rawGraph.nodes.find(n=>n.id===id).params.config);const ref=rawConfig.ref||rawConfig;const valid=rawHist.versions.find(r=>r.version===ref.version);assert.equal(ref.capabilityId,cap);assert.equal(ref.contentHash,valid?.content_hash,'bound content hash must match immutable target record');const historicalRefCount=hits(JSON.parse(rawHist.run.output_values_json||rawHist.run.output_values||'null'),asset.id);assert(historicalRefCount>0,'old frozen run is not tied to registered PNG');const manifestRefCount=rawHist.versions.reduce((n,v)=>n+hits(JSON.parse(v.manifest),asset.id),0);assert(manifestRefCount>=3,'published manifests must actually reference PNG');assert.equal(rawHist.registry.length,1);assert.equal(rawHist.registry[0].path,asset.path);assert.equal(rawHist.registry[0].size_bytes,bytes.length);const anchorRefCount=rawGraph.nodes.filter(n=>n.id===anchor&&n.content.kind==='media'&&n.content.mediaId===asset.id).length;assert.equal(anchorRefCount,1,'persisted anchor must retain its real asset reference');const refs={historicalRefCount,manifestRefCount,anchorRefCount,registryRows:rawHist.registry.length}
return {version:(await node()).config.version,binding:ref,refs,edges:arr,media:{id:asset.id,path:asset.path,sha256:digest(bytes)},historicalRun:oldRun,historicalDigest:digest(rd),historicalSteps:rawHist.steps.length,current:(await out()).map(o=>({portId:o.portId,mediaId:o.mediaId})),graphVersion:dg.graphVersion}}
const verify=async(expected,where)=>{const observed=await before();const shown=await poll(()=>ses.page.locator('.node-card-wrap[data-node-id="'+id+'"] .composite-body-version').textContent({timeout:10000}),t=>t==='v'+expected,'visible canvas binding');record(row,where,{...observed,visibleVersion:shown});assert.equal(observed.version,expected);assert.deepEqual(observed.edges,oldEdges);assert.deepEqual(observed.media,oldAsset);assert.deepEqual(observed.refs,oldReferenceCounts);assert.equal(observed.historicalDigest,oldSig);return observed}
const reopen=async(expected)=>{const prev=ses.instanceId;await stop();await start();assert.notEqual(ses.instanceId,prev);await cc('project.open',{projectId:pid});await verify(expected,'reopened with new host');await ss('reopened')}
const modal=()=>ses.page.locator('.modal-shell[aria-label="升级节点流"]')
const openModal=async(v)=>{const card=ses.page.locator('.node-card-wrap[data-node-id="'+id+'"]'),samples=[];try{await revealNativeAction(ses.page,card,{samples});await card.click({button:'right',timeout:16000})}finally{record(row,'native-pointer-samples',samples)};await ses.page.locator('.node-context-menu button:has-text("升级节点流")').click();const md=modal();await md.waitFor();await md.locator('select[aria-label="目标版本"]').selectOption(v);return md}
const preview=async(m)=>{const stableVersion=await settled(),x={projectId:pid,nodeId:id,nextManifest:m};if(channel==='gui'){await openModal(m.version);await modal().locator('.composite-modal-pass').waitFor();await ss('preview')}else{const r=await read('composite.upgrade.preview',x);assert.equal(r.ok,true);record(row,'preview',{ok:r.ok,previousVersion:r.previousVersion,impact:r.impact})}assert.equal(await settled(),stableVersion,'graph changed while reading upgrade preview');return stableVersion}
const apply=async(m,expectedGraphVersion)=>{if(channel==='gui'){await modal().getByRole('button',{name:'确认升级'}).click();return null}return await raw('composite.upgrade.apply',{projectId:pid,nodeId:id,nextManifest:m,expectedGraphVersion})}
const expectSaved=async(m,v)=>{
 const before=await diskWitness(),since=Date.now(),older=new Set((await saveEvents(since-3000)).map(e=>e.eventId));assert.equal(before.version,v)
 const ans=await apply(m,v);if(channel==='gui')await modal().waitFor({state:'detached'});else {record(row,'apply',{status:ans?.status,error:ans?.error,data:ans?.data});assert(ans&&!ans.error&&ans.data?.version===m.version)}
 await poll(node,n=>n.config?.version===m.version,'successful saved binding');assert.equal(await settled(),v+1,'exactly one durable upgrade revision')
 // Wait beyond the actual 800 ms document save debounce; a second ordinary
 // write is a genuine regression even if the same content happens to survive.
 await sleep(1600);assert.equal(await settled(),v+1,'unexpected duplicate upgrade persistence')
 const after=await diskWitness();assert.equal(after.version,v+1);assert.notEqual(after.primary,before.primary);assert.deepEqual(after.pending,[])
 const events=(await saveEvents(since)).filter(e=>!older.has(e.eventId));assert.equal(events.length,1,'exactly one actual main project.save.completed event');assert.equal(events[0].attributes?.graphVersion,v+1)
 record(row,'exact upgrade writes',{from:v,to:after.version,mainCompleted:events.length,settled:true})
}
const undo=async()=>{if(channel==='gui'){await ses.page.keyboard.press('Control+z');await ses.page.keyboard.press('Control+s')}else{const z=await read('canvas.history',{projectId:pid,expectedGraphVersion:await gv(),direction:'undo'});assert.equal(z.saved,true);assert.equal(z.direction,'undo')}}
try{await start();
if(scenario==='running'){
 // Settings must be persisted BEFORE normal CanvasEditor mount. The native
 // driver uses the real settings IPC, not the UI's store-refresh callback;
 // configuring after mount gave three MODEL_NOT_BOUND/zero-business-HTTP reds.
 await ses.page.getByRole('button',{name:'新建项目',exact:true}).waitFor()
 // Real local synthetic model service only, under the hosted firewall. The
 // validation call uses no real key/provider, no real charge or human gate.
 const {heldLocalProvider,TAG}=require('./held-local-provider.cjs');heldProvider=await heldLocalProvider();heldTag=TAG
 const endpoint=new URL(heldProvider.baseURL);assert.equal(endpoint.protocol,'http:');assert.equal(endpoint.hostname,'127.0.0.1')
 const saved=await ses.page.evaluate(input=>window.api.gateway.saveProvider(input),{name:'QA held localhost',specId:'relay',baseURL:heldProvider.baseURL,apiKey:heldProvider.apiKey,models:[{id:'gpt-4o-mini',name:'gpt-4o-mini',modality:'text'}]});assert(saved.ok);assert.equal(saved.data.baseURL,heldProvider.baseURL)
 const defs=await ses.page.evaluate(providerId=>window.api.models.listDefinitions(providerId),'legacy-'+saved.data.id);assert(defs.ok);const definition=defs.data.find(x=>x.modelId==='gpt-4o-mini');assert(definition)
 const validated=await ses.page.evaluate(input=>window.api.models.validate(input),{connectionId:definition.connectionId,modelDefinitionId:definition.id,operation:'text.generate',allowCost:true});assert(validated.ok);assert.equal(validated.data.status,'verified')
 const binding=await ses.page.evaluate(input=>window.api.models.saveBinding(input),{featureKey:'text.process',connectionId:definition.connectionId,modelDefinitionId:definition.id,operation:'text.generate'});assert(binding.ok)
 assert(heldProvider.counts().validation>0);assert.equal(heldProvider.counts().started,0);assert.equal(heldProvider.counts().errors,0);heldProvider.sealValidation()
 heldModelKey=saved.data.id+'::gpt-4o-mini'
 record(row,'synthetic localhost validated',{loopback:true,validationRequests:heldProvider.counts().validation,realCosts:false})
}
pid=(await cc('project.create',{name:'[TEST] V07 '+channel+' '+scenario})).meta.id;await cc('project.open',{projectId:pid});record(row,'synthetic project',pid)
asset=await ses.page.evaluate(async pid=>{const c=document.createElement('canvas');c.width=c.height=16;const ctx=c.getContext('2d');ctx.fillStyle='#225588';ctx.fillRect(0,0,16,16);const blob=await new Promise(r=>c.toBlob(r,'image/png'));const ret=await window.api.importMediaBuffer({projectId:pid,name:'synthetic-v07.png',mime:'image/png',data:new Uint8Array(await blob.arrayBuffer())});if(!ret.ok)throw Error('media import failed');return ret.data},pid)
const one=manifest(cap,'1.0',asset,false),two=manifest(cap,'2.0',asset,false),three=manifest(cap,'3.0',asset,false),wait=manifest(cap,'4.0',asset,true),waitNext=manifest(cap,'5.0',asset,true)
let runningManifest=null,runningNext=null
if(scenario==='running'){
 const toNode=(spec,type,nid,x,extra)=>({id:nid,nodeType:type,contractVersion:spec.contractVersion,title:'QA '+nid,dx:x,dy:0,w:340,h:260,...extra,ports:[...spec.ports.in,...spec.ports.out].map(({id,name,dir,type,required,cardinality,schema})=>({id,name:name||id,dir,type,required,cardinality,...(schema?{schemaRef:{id:schema.split('@')[0],version:Number(schema.split('@')[1])}}:{})}))})
 const txt=await cc('node.type.get',{typeId:'text',includeInputContracts:true}),ai=await cc('node.type.get',{typeId:'ai-process',includeInputContracts:true})
 runningManifest=manifest(cap,'4.0',asset,false)
 runningManifest.graph.nodes.push(toNode(txt,'text','held-input',400,{text:heldTag}),toNode(ai,'ai-process','held-ai',800,{config:JSON.stringify({modelKey:heldModelKey,system:'Return the synthetic local response.',mode:'text'})}))
 runningManifest.graph.edges.push({from:{nodeId:'held-input',portId:'out-text'},to:{nodeId:'held-ai',portId:'in-text'}})
 runningManifest.outputs.push({id:'response',label:'Held response',type:'text',required:true,cardinality:'one',source:{nodeId:'held-ai',portId:'out-text'}})
 runningManifest.dependencies.push({kind:'node',id:'text',contractVersion:txt.contractVersion},{kind:'node',id:'ai-process',contractVersion:ai.contractVersion})
 runningManifest.executionPolicy={timeoutMs:120000,maxConcurrency:2,maxDepth:5,maxExpandedNodes:40,maxExpandedEdges:120}
 runningNext={...structuredClone(runningManifest),version:'5.0'}
}
for(const m of [one,two,three,...(scenario==='busy'?[wait,waitNext]:scenario==='running'?[runningManifest,runningNext]:[])])await cc('composite.publish',{manifest:m})
const created=await patch([{action:'node.create',ref:'src',nodeType:'composite',title:'V07 原实例',x:80,y:110,config:{capabilityId:cap,version:'1.0'}},{action:'node.create',ref:'sink',nodeType:'image-crop',title:'V07 下游',x:470,y:110,config:{mode:'rect',rect:{x:0,y:0,width:1,height:1}}},{action:'node.create',ref:'anchor',nodeType:'image',title:'V07 原资源引用',x:80,y:560,media:{mediaId:asset.id}},{action:'edge.create',from:{nodeId:'src',portId:'out-poster'},to:{nodeId:'sink',portId:'in-image'}}]);id=created.created.find(o=>o.ref==='src').nodeId;aux=created.created.find(o=>o.ref==='sink').nodeId;anchor=created.created.find(o=>o.ref==='anchor').nodeId
const exec=async()=>await cc('node.execute',{projectId:pid,nodeIds:[id],mode:'single',expectedGraphVersion:await gv()})
const t=await exec();assert.equal((await cc('run.wait',{projectId:pid,taskId:t.taskId,timeoutMs:60000})).state,'completed')
await poll(out,x=>x.some(o=>o.portId==='out-poster'&&o.mediaId===asset.id),'no old actual asset output')
oldRun=(await poll(runRows,x=>x.some(o=>o.instanceNodeId===id&&o.status==='completed'),'no old history')).find(o=>o.instanceNodeId===id&&o.status==='completed').id
const initial=await before();assert.equal(initial.version,'1.0');oldAsset=initial.media;oldEdges=initial.edges;oldSig=initial.historicalDigest;oldReferenceCounts=initial.refs;record(row,'baseline',initial);await ss('baseline')
async function guiReject(text){const m=modal();await m.getByText(text).first().waitFor();await ss('rejection');await m.getByRole('button',{name:'取消',exact:true}).click()}
const cliUpgrade=async(m)=>await cc('composite.upgrade.apply',{projectId:pid,nodeId:id,nextManifest:m,expectedGraphVersion:await gv()})
if(scenario==='disk'){
// Control change is the undo sentinel: a failed upgrade must not leave an additional undo entry.
const origTitle=(await cc('node.get',{projectId:pid,nodeId:aux})).node.title
await patch([{action:'node.update',nodeId:aux,title:'保留改名'}])
beforeToken=await preview(two);assert.equal(await settled(),beforeToken);const originalDisk=await diskWitness();assert.equal(originalDisk.version,beforeToken);assert.deepEqual(originalDisk.pending,[]);const deny=projectFile()+'.tmp'
const faultSince=Date.now();fs.mkdirSync(deny);assert(fs.statSync(deny).isDirectory());record(row,'real write obstruction',{path:'project.json.tmp',isDirectory:true})
try{const result=await apply(two,beforeToken);if(channel==='gui')await guiReject('升级未保存，已恢复画布中的原版本。请重试。')
else{record(row,'disk failure',result?.error);assert.equal(result?.status,'failed','uncertain outcome or success cannot prove rollback');assert.equal(result?.error?.code,'COMPOSITE_UPGRADE_ROLLED_BACK');assert.equal(result.error.phase,'patch-verify');assert.equal(result.error.retryable,false)}
const events=await poll(()=>cc('diagnostics.query',{since:faultSince,limit:200}),v=>v.events.some(e=>e.projectId===pid&&e.event==='project.save.failed'&&e.process==='main'&&e.attributes?.phase==='write-tmp'),'no same-project fresh storage diagnostic',15000);record(row,'fresh storage failure',events.events.filter(e=>e.projectId===pid&&e.event==='project.save.failed').map(e=>({eventId:e.eventId,traceId:e.traceId,phase:e.attributes?.phase,storage:e.attributes,error:e.error,process:e.process})))
const rejectedDisk=await diskWitness();assert.deepEqual(rejectedDisk,originalDisk,'failure must preserve exact primary, backup, full SQLite row and commit token');assert(fs.statSync(deny).isDirectory())
record(row,'exact physical rollback',{primaryUnchanged:true,backupUnchanged:true,indexAndTokenUnchanged:true,pendingCopies:rejectedDisk.pending.length,version:rejectedDisk.version,explicitStorageRefusal:true,nonRetryable:channel==='gui'?null:result.error.retryable===false})
}
finally{fs.rmdirSync(deny)}
const latest=await cc('graph.get',{projectId:pid,view:'latest'});assert.equal(latest.view,'latest');assert.deepEqual(latest.edges.filter(e=>e.from.nodeId===id&&e.to.nodeId===aux),oldEdges);record(row,'live-vs-saved wire after refusal',{unsaved:latest.unsaved,edges:latest.edges});if(channel==='gui'){await openModal('2.0');await modal().getByText(/当前 v1\.0/).first().waitFor();await ss('live-original-binding');await modal().getByRole('button',{name:'取消',exact:true}).click()}const b=await verify('1.0','after disk failure');assert(b.current.some(x=>x.mediaId===asset.id));assert.equal((await cc('node.get',{projectId:pid,nodeId:aux})).node.title,'保留改名')
if(channel==='gui'){
 // A cancelled modal may restore focus outside the canvas, where Ctrl+Z is
 // intentionally not captured. Observe actual focus, restore it as a user
 // would by one genuine blank-canvas click if necessary, then Ctrl+Z ONCE.
 // Neither invoke an internal editor method nor try a second undo action.
 await modal().waitFor({state:'detached'});
 const focusSample=()=>ses.page.evaluate(()=>{const active=document.activeElement,c=document.querySelector('.tl-container');return {canvasFocused:!!c&&!!active&&c.contains(active),historyFocused:!!active?.closest('.undo-redo-group'),typing:!!active&&(active.matches('input,textarea,select')||active.isContentEditable),modalOpen:!!document.querySelector('[aria-modal="true"]')}})
 const initialFocus=await focusSample();assert.equal(initialFocus.modalOpen,false)
 const button=ses.page.locator('.undo-redo-group').getByRole('button',{name:'撤销',exact:true});await button.waitFor({state:'visible'});assert(await button.isEnabled(),'GUI undo unavailable after failed upgrade')
 record(row,'GUI undo focus before',{...initialFocus,undoEnabled:true})
 let restoredFocus=false
 if(!initialFocus.canvasFocused&&!initialFocus.historyFocused||initialFocus.typing){
  const prior=await cc('graph.get',{projectId:pid,view:'latest'})
  const point=await ses.page.evaluate(()=>{const canvas=document.querySelector('.tl-canvas');if(!canvas)return null;const b=canvas.getBoundingClientRect(),reject='.node-card-wrap,.tl-shape,.tl-shape-indicator,.tl-handle,.tl-selection,.node-context-menu,button,input,textarea,select,[role="dialog"],.canvas-dock,.dock-controls';for(let y=Math.max(20,b.top+20);y<Math.min(innerHeight-20,b.bottom-20);y+=45)for(let x=Math.max(20,b.left+20);x<Math.min(innerWidth-20,b.right-20);x+=45){const hit=document.elementFromPoint(x,y);if(hit&&(hit===canvas||canvas.contains(hit))&&!hit.closest(reject)&&!hit.matches('.tl-hit-test-blocker:not(.tl-hit-test-blocker__hidden)'))return{x,y}}return null});assert(point,'GUI no visible blank canvas focus target')
  await ses.page.mouse.click(point.x,point.y);restoredFocus=true
  const after=await cc('graph.get',{projectId:pid,view:'latest'});assert.equal(after.graphVersion,prior.graphVersion);assert.deepEqual(after.nodes,prior.nodes);assert.deepEqual(after.edges,prior.edges)
 }
 const ready=await focusSample();record(row,'GUI undo focus ready',{...ready,restoredFocus});assert(!ready.modalOpen&&!ready.typing&&(ready.canvasFocused||ready.historyFocused),'GUI no legal focus for Ctrl+Z')
 await ses.page.keyboard.press('Control+z')
 // The Electron-to-access-service projection may lag the one real key press.
 // Check the actual latest view read-only within the existing 24-second
 // observation budget, BEFORE Ctrl+S or any other write. No undo retry.
 const {observeLatestUndo}=require('./undo-live-witness.cjs')
 const live=await observeLatestUndo({read:()=>cc('graph.get',{projectId:pid,view:'latest'}),projectId:pid,nodeId:aux,originalTitle:origTitle,sleep,onFirst:sample=>record(row,'GUI single undo initial read',sample)})
 record(row,'GUI single undo live observation',{...live,keyboardPresses:1,toolbarClicks:0,beforeSave:true})
 assert.equal(live.restoredTitle,true,'single real Ctrl+Z must restore the live title before save')
 await ses.page.keyboard.press('Control+s')
}else await undo()
await poll(()=>cc('node.get',{projectId:pid,nodeId:aux}),n=>n.node.title===origTitle,'failed upgrade must not add undo entry');record(row,'undo sentinel preserved',true)
await reopen('1.0')
}else if(scenario==='stale'){
// 1: sibling edit after preview, 2: winning writer changes the instance binding.
for(const mutation of ['sibling','binding']){
const token=await preview(two)
if(mutation==='sibling')await patch([{action:'node.update',nodeId:aux,title:'后到编辑'}]);else await cliUpgrade(three)
assert((await gv())>token,'preview stale must actually change graph revision');const ans=await apply(two,token)
if(channel==='gui')await guiReject(/画布或目标版本已变化|版本已变化|重新预检/);else{record(row,'stale-'+mutation,ans?.error);assert.equal(ans?.error?.code,'REVISION_CONFLICT')}
await verify(mutation==='sibling'?'1.0':'3.0','retained '+mutation);assert.equal((await cc('node.get',{projectId:pid,nodeId:aux})).node.title,'后到编辑')
}
await reopen('3.0')
}else if(scenario==='busy'){
await cliUpgrade(wait);await verify('4.0','before waiting for human')
const earlyBusyToken=await preview(waitNext);const submitted=await exec();record(row,'deterministic wait task',{taskId:submitted.taskId})
const active=(await poll(runRows,rs=>rs.some(o=>o.instanceNodeId===id&&o.status==='waiting-input'),'must reach actual persisted human wait',60000)).find(o=>o.instanceNodeId===id&&o.status==='waiting-input')
record(row,'real wait',{id:active.id,status:active.status,version:active.capabilityVersion})
if(channel==='gui'){await apply(waitNext,earlyBusyToken);await guiReject(/画布或目标版本已变化|仍在运行|等待人工|版本已变化/);await openModal('5.0');const m=modal();const issue=m.locator('.composite-issue-list.is-blocking');await issue.waitFor();assert(/运行|等待|忙碌/.test(await issue.innerText()));assert(await m.getByRole('button',{name:'确认升级'}).isDisabled());await ss('waiting-blocked');await m.getByRole('button',{name:'取消',exact:true}).click()}
else{const oldApproved=await apply(waitNext,earlyBusyToken);record(row,'became busy AFTER successful preview',oldApproved?.error);assert.equal(oldApproved?.error?.code,'UPGRADE_BLOCKED');assert(JSON.stringify(oldApproved.error).includes('RESOURCE_BUSY'));const r=await read('composite.upgrade.preview',{projectId:pid,nodeId:id,nextManifest:waitNext});assert.equal(r.ok,false);assert(r.issues.some(i=>i.code==='RESOURCE_BUSY'));const ans=await apply(waitNext,await gv());record(row,'busy refusal',ans?.error);assert.equal(ans?.error?.code,'UPGRADE_BLOCKED');assert(JSON.stringify(ans.error).includes('RESOURCE_BUSY'))}
await verify('4.0','after waiting refusal')
assert.equal((await cc('composite.run.get',{runId:active.id})).run.status,'waiting-input')
record(row,'no human response submitted',true);await reopen('4.0')
}else if(scenario==='running'){
await cliUpgrade(runningManifest);await verify('4.0','before sustained running')
const token=await preview(runningNext),submitted=await exec();assert(submitted.taskId);record(row,'running task accepted',{accepted:true})
const terminalStates=new Set(['completed','failed','cancelled','unknown','interrupted','waiting-input'])
const generationRows=async()=>(await runRows()).filter(r=>r.instanceNodeId===id&&r.capabilityVersion==='4.0')
function reasonClass(reason){const v=typeof reason==='string'?reason:'';for(const [pattern,tag] of [[/没有输入文本|没有输入 JSON/,'NO_INPUT'],[/尚未绑定已验证文本模型|未选择可用文本模型/,'MODEL_NOT_BOUND'],[/模型返回为空/,'EMPTY_REPLY'],[/节点 Agent 输入不符合执行策略/,'NODE_AGENT_POLICY'],[/无法启用节点能力/,'NODE_CAPABILITY_DENIED'],[/PROVIDER_NOT_FOUND|PROVIDER_NO_KEY|PROVIDER_NO_URL/,'PROVIDER_CONFIGURATION'],[/INPUT_REQUIRED|REQUIRED_INPUT/,'REQUIRED_INPUT'],[/HTTP|请求失败|网络|超时/,'NETWORK_OR_TIMEOUT']])if(pattern.test(v))return tag;return null}
const diagnostic=async()=>{
 const rows=await generationRows(),candidate=rows[0],detailed=candidate?await cc('composite.run.get',{runId:candidate.id}):null,task=await cc('run.get',{projectId:pid,taskId:submitted.taskId})
 const step=(detailed?.steps||[]).map(s=>({nodeType:['text','image','ai-process'].includes(s.nodeType)?s.nodeType:null,status:['running','completed','failed','skipped','cancelled'].includes(s.status)?s.status:null,reason:reasonClass(s.reason)}))
 const proof={taskState:task.state,ledgerCount:rows.length,ledgerState:detailed?.run.status??null,errorCode:detailed?.run.errorCode??null,errorClass:reasonClass(detailed?.run.errorMessage),steps:step,fixture:heldProvider.counts(),held:heldProvider.isHolding()};record(row,'running phase diagnostic',proof);return proof
}
let active
try{
 active=await poll(async()=>{
  const rows=await generationRows();assert(rows.length<=1,'multiple active/terminal generation rows for one fixed binding');const candidate=rows[0]
  if(heldProvider.counts().errors>0)throw Error('V07_HELD_FIXTURE_REJECTED_REQUEST')
  if(candidate&&terminalStates.has(candidate.status))throw Error('V07_LEDGER_TERMINAL_BEFORE_HOLD')
  if(candidate?.status==='running'&&heldProvider.isHolding())return candidate
  return null
 },Boolean,'V07_ACTUAL_HELD_REQUEST_AND_RUNNING_LEDGER',60000)
}catch(e){await diagnostic().catch(()=>record(row,'running phase diagnostic',{fixture:heldProvider.counts(),held:heldProvider.isHolding()}));throw e}
assert(active);assert(heldProvider.isHolding());assert.equal(heldProvider.counts().started,1);assert.equal(heldProvider.counts().released,0)
const ongoing=await cc('composite.run.get',{runId:active.id});assert.equal(ongoing.run.status,'running');assert(ongoing.steps.some(s=>s.nodeType==='ai-process'&&s.status==='running'),'must be the actual model step, not an unrelated wait')
record(row,'sustained running before rejection',{status:ongoing.run.status,modelStepRunning:true,requests:heldProvider.counts().started,released:heldProvider.counts().released})
if(channel==='gui'){
 await apply(runningNext,token);await guiReject(/画布或目标版本已变化|仍在运行|等待人工|版本已变化/);await openModal('5.0');const m=modal(),issue=m.locator('.composite-issue-list.is-blocking');await issue.waitFor();assert(/运行|等待|忙碌/.test(await issue.innerText()));assert(await m.getByRole('button',{name:'确认升级'}).isDisabled());await ss('running-blocked');await m.getByRole('button',{name:'取消',exact:true}).click()
}else{
 const oldApproved=await apply(runningNext,token);record(row,'became running after preview',oldApproved?.error);assert.equal(oldApproved?.status,'failed');assert.equal(oldApproved?.error?.code,'UPGRADE_BLOCKED');assert(JSON.stringify(oldApproved.error).includes('RESOURCE_BUSY'))
 const r=await read('composite.upgrade.preview',{projectId:pid,nodeId:id,nextManifest:runningNext});assert.equal(r.ok,false);assert(r.issues.some(i=>i.code==='RESOURCE_BUSY'))
 const ans=await apply(runningNext,await gv());record(row,'running refusal',ans?.error);assert.equal(ans?.status,'failed');assert.equal(ans?.error?.code,'UPGRADE_BLOCKED');assert(JSON.stringify(ans.error).includes('RESOURCE_BUSY'))
}
await verify('4.0','after held running refusal');assert.equal((await cc('composite.run.get',{runId:active.id})).run.status,'running');assert(heldProvider.isHolding());assert.equal(heldProvider.counts().started,1);assert.equal(heldProvider.counts().released,0)
assert(!(await runRows()).some(r=>r.instanceNodeId===id&&r.capabilityVersion==='5.0'))
record(row,'running rejection while request still held',{status:'running',blocked:true,requests:1,released:0})
heldProvider.release()
assert.equal((await cc('run.wait',{projectId:pid,taskId:submitted.taskId,timeoutMs:60000})).state,'completed')
const finished=await cc('composite.run.get',{runId:active.id}),{RESULT}=require('./held-local-provider.cjs');assert.equal(finished.run.status,'completed');assert.equal(finished.run.capabilityVersion,'4.0');assert(finished.steps.some(s=>s.nodeType==='ai-process'&&s.status==='completed'));assert.deepEqual(finished.run.outputValues['out-response'],{kind:'text',text:RESULT})
const counts=heldProvider.counts();assert.equal(counts.started,1);assert.equal(counts.released,1);assert.equal(counts.closedBeforeRelease,0);assert.equal(counts.errors,0)
record(row,'released running result',{status:'completed',version:'4.0',realOutput:true,requests:counts.started,released:counts.released,errors:counts.errors,closedBeforeRelease:counts.closedBeforeRelease})
await reopen('4.0');const reread=await cc('composite.run.get',{runId:active.id});assert.equal(reread.run.status,'completed');assert.deepEqual(reread.run.outputValues['out-response'],{kind:'text',text:RESULT});assert(!(await runRows()).some(r=>r.instanceNodeId===id&&r.capabilityVersion==='5.0'));assert.deepEqual(heldProvider.counts(),counts)
record(row,'reopened running result',{status:'completed',version:'4.0',realOutput:true,requests:counts.started,released:counts.released,noUpgradeRun:true,noHumanApproval:true})
}else if(scenario==='success'){
await expectSaved(two,await preview(two))
let b=await verify('2.0','upgraded before executing new version');assert(!b.current.some(o=>o.mediaId===asset.id),'old result was exposed as new');await ses.page.locator('.node-card-wrap[data-node-id="'+id+'"]').getByText('版本已更新。请运行此节点以生成新版本的输出。').waitFor()
assert(!(await runRows()).some(o=>o.instanceNodeId===id&&o.capabilityVersion==='2.0'),'upgrade must not execute new version')
await ss('saved');await undo();await poll(node,n=>n.config?.version==='1.0','one and only one undo');await reopen('1.0')
await expectSaved(two,await preview(two));await reopen('2.0');b=await verify('2.0','successful reopen before execution');assert(!b.current.some(o=>o.mediaId===asset.id));await ses.page.locator('.node-card-wrap[data-node-id="'+id+'"]').getByText('版本已更新。请运行此节点以生成新版本的输出。').waitFor()
}else throw Error('unsupported scenario')
row.status='observed';row.scope=scenario==='running'?'actual persisted running state during held synthetic localhost request; no human or paid service':scenario==='busy'?'actual waiting-input; sustained running barrier not exercised':'targeted source-bound fixture; independent adjudication required'
}catch(e){row.status='failed-or-blocked';row.error=String(e?.stack||e).slice(0,3200);if(heldProvider&&!row.steps.some(x=>x.k==='running phase diagnostic'))record(row,'running phase diagnostic',{fixture:heldProvider.counts(),held:heldProvider.isHolding()});if(ses?.page&&!ses.page.isClosed())await ss('failure').catch(()=>{});throw e}
finally{await stop().catch(()=>{});await heldProvider?.close().catch(()=>{});dump()}
}
;(async()=>{permitSyntheticEnv();dump()
if(process.platform!=='win32')throw Error('WINDOWS_NATIVE_REQUIRED; refusing to call Chromium/Linux a Windows desktop test')
const channels=process.env.V07_CHANNEL?[process.env.V07_CHANNEL]:['gui','cli','mcp'],scenarios=process.env.V07_SCENARIO?[process.env.V07_SCENARIO]:['disk','stale','busy','success']
assert(channels.every(x=>['gui','cli','mcp'].includes(x)));assert(scenarios.every(x=>['disk','stale','busy','success','running'].includes(x)))
for(const c of channels)for(const s of scenarios){try{await rowCase(c,s)}catch(e){console.error(c,s,String(e.message));process.exitCode=1}}
evidence.nativePass=false; // separate targeted running/waiting observations are not the full native or human signoff.
evidence.observedCount=evidence.rows.filter(r=>r.status==='observed').length;evidence.finished=new Date().toISOString();dump()
})().catch(e=>{evidence.blocker=String(e?.message||e);dump();process.exitCode=1;console.error(evidence.blocker)})
