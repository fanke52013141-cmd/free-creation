// Real native Electron widgets, two separate CLI/MCP child transports. No approve, commit, run or authorization operation.
const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), os=require('node:os')
const {createServer}=require('node:http'), {spawnSync}=require('node:child_process'),{createHash,randomUUID}=require('node:crypto')
const {root,launchApp,cli,ok,startMcp,mcpOk}=require('./lib/e2e-transport.cjs')
const src='d7-source',dst='d7-target',off='d7-disabled',marker='SYNTHETIC_D7_SRC_784'
const appLabels={[src]:'D7 来源',[dst]:'D7 目标',[off]:'D7 关闭'}
const maskError=(error)=>String(error?.message||error).replace(/[\r\n]+/g,' ').slice(0,350)
const phase=name=>{if(process.env.D7_NATIVE_PHASE_FILE)fs.writeFileSync(process.env.D7_NATIVE_PHASE_FILE,name)}
function verifyStrings(value){const str=JSON.stringify(value);for(const forbidden of [marker,'d7-source','d7-method','http://127.0.0.1'])assert.ok(!str.includes(forbidden),'source data in portable projection')}
const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex')
// The common CLI helper creates a new outer key each call. For this receipt
// control invoke the same installed entry/transport with an explicit identical key.
function cliWithKey(dir,op,input,idempotencyKey){
  const request=path.join(dir,'qa-d7-input-'+randomUUID()+'.json')
  fs.writeFileSync(request,JSON.stringify({input,idempotencyKey}),{mode:0o600})
  try{
    const r=spawnSync(require('electron'),[path.join(root,'out','main','local-agent.js'),...op.split('.'),'--data-dir',dir,'--input-file',request],{
      env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8',windowsHide:true,timeout:90000
    })
    if(r.error)throw r.error
    const reply=JSON.parse(r.stdout)
    assert.ok(['completed','failed','unknown'].includes(reply?.status),'child CLI must return typed operation response')
    return reply
  }finally{fs.unlinkSync(request)}
}

const closeCodes=['RESOURCE_BUSY','ACTIVE_PROJECT_REQUIRED','DESKTOP_UNAVAILABLE','DESKTOP_OPERATION_FAILED','DESKTOP_TIMEOUT','DESKTOP_LOST','DESKTOP_CHANGED','CLOSE_FAILED','STORAGE_UNAVAILABLE','OUTCOME_UNKNOWN','INVALID_INPUT','IDEMPOTENCY_CONFLICT','REQUEST_ID_CONFLICT','FORBIDDEN','UNSUPPORTED_OPERATION','NOT_FOUND','REVISION_CONFLICT','AUTH_REQUIRED','CONNECTION_UNAVAILABLE','TRANSPORT_ERROR','HOST_NOT_READY','FLOW_PROJECT_INACTIVE']
const closePhases=['preflight','scope','input','validation','idempotency','recovery-ownership','task-occupancy','desktop','desktop-handshake','storage','receipt','dispatch','authorization','transport','connection']
const closeStatus=['completed','failed','unknown']
const scopeName=id=>id===src?'source':id===dst?'target':'disabled'
const featureCodes=['FEATURE_ENABLED','FEATURE_DISABLED','PORT_MISSING','IPC_REJECTED','INVALID_ENVELOPE','UNLISTED_ERROR','READ_TIMEOUT','FLOW_PROJECT_INACTIVE','WORKSPACE_FORBIDDEN','INVALID_INPUT','STORAGE_UNAVAILABLE','LICENSE_REQUIRED']
// The exact product preload call is read-only. Never treat an async Promise as
// a truthy predicate: Playwright's waitForFunction can resolve a false Promise.
async function featureReplyInRenderer(id){
 if(typeof window.api?.flowStageFeature!=='function')return 'PORT_MISSING'
 try{
  const r=await window.api.flowStageFeature({projectId:id})
  if(r?.ok===true)return r.data?.enabled===true?'FEATURE_ENABLED':r.data?.enabled===false?'FEATURE_DISABLED':'INVALID_ENVELOPE'
  if(r?.ok===false)return ['FLOW_PROJECT_INACTIVE','WORKSPACE_FORBIDDEN','INVALID_INPUT','STORAGE_UNAVAILABLE','LICENSE_REQUIRED'].includes(r.error?.code)?r.error.code:'UNLISTED_ERROR'
  return 'INVALID_ENVELOPE'
 }catch{return 'IPC_REJECTED'}
}
async function readActualFeature(page,id,remainingMs){
 if(remainingMs<=0)return 'READ_TIMEOUT'
 let timer
 try{
   const value=await Promise.race([page.evaluate(featureReplyInRenderer,id),new Promise(resolve=>{timer=setTimeout(()=>resolve('READ_TIMEOUT'),remainingMs)})])
   return featureCodes.includes(value)?value:'INVALID_ENVELOPE'
 }catch{return 'IPC_REJECTED'}
 finally{clearTimeout(timer)}
}
async function requireActualFeature(page,id,budgetMs=20000){
 const start=Date.now(),expected=id!==off?'FEATURE_ENABLED':'FEATURE_DISABLED'
 const end=start+budgetMs
 let attempts=0,code='READ_TIMEOUT'
 do{
  code=await readActualFeature(page,id,end-Date.now());attempts++
  if(code===expected||code==='READ_TIMEOUT')break
  const remaining=end-Date.now()
  if(remaining<=0)break
  await new Promise(r=>setTimeout(r,Math.min(100,remaining)))
 }while(Date.now()<end)
 return {scope:scopeName(id),code,expected,attempts,matched:code===expected}
}
// Diagnostic observation ONLY after the original Playwright action fails.
// Fixed booleans and the existing read-only feature status; never raw DOM,
// URL, file path, request contents, screenshots or a substitute click.
async function observePanelFailure(page,id,step) {
 const fallback={step,observed:false,buttonPresent:false,buttonVisible:false,buttonEnabled:false,buttonHit:false,sidePanel:false,flowOverview:false,methodDetails:false,methodSummary:false,summaryVisible:false,summaryHit:false,detailsOpen:false,previewPanel:false,modal:false,featureState:'unknown',featureCode:'READ_TIMEOUT'}
 let timer
 try {
   const probe=page.evaluate(async id=>{
     const visible=el=>{if(!el)return false;const r=el.getBoundingClientRect(),s=getComputedStyle(el);return !!(r.width&&r.height&&s.display!=='none'&&s.visibility!=='hidden')}
     const hit=el=>{if(!visible(el))return false;const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;if(x<0||y<0||x>=innerWidth||y>=innerHeight)return false;return el.contains(document.elementFromPoint(x,y))}
     const button=document.querySelector('button[aria-label="打开流程总览"]')
     const side=document.querySelector('.side-panel--flow'),overview=side?.querySelector('.flow-overview'),details=overview?.querySelector('details.fo-method-transfer'),summary=details?.querySelector('summary')
     const out={buttonPresent:!!button,buttonVisible:visible(button),buttonEnabled:!!button&&!button.disabled&&button.getAttribute('aria-disabled')!=='true',buttonHit:hit(button),sidePanel:!!side,flowOverview:!!overview,methodDetails:!!details,methodSummary:!!summary,summaryVisible:visible(summary),summaryHit:hit(summary),detailsOpen:details?.open===true,previewPanel:!!document.querySelector('.flow-graph-preview-panel'),modal:!!document.querySelector('.modal-shell-overlay,[role="dialog"],[role="alertdialog"]')}
     let featureCode='PORT_MISSING'
     if(typeof window.api?.flowStageFeature==='function'){
       try{
        const r=await window.api.flowStageFeature({projectId:id})
        if(r?.ok===true)featureCode=r.data?.enabled===true?'FEATURE_ENABLED':r.data?.enabled===false?'FEATURE_DISABLED':'INVALID_ENVELOPE'
        else if(r?.ok===false)featureCode=['FLOW_PROJECT_INACTIVE','WORKSPACE_FORBIDDEN','INVALID_INPUT','STORAGE_UNAVAILABLE','LICENSE_REQUIRED'].includes(r.error?.code)?r.error.code:'UNLISTED_ERROR'
        else featureCode='INVALID_ENVELOPE'
       }catch{featureCode='IPC_REJECTED'}
     }
     return {...out,featureCode,featureState:featureCode==='FEATURE_ENABLED'?'enabled':featureCode==='FEATURE_DISABLED'?'disabled':'unknown'}
   },id)
   const v=await Promise.race([probe,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),1200)})])
   if(!v)return fallback
   for(const k of Object.keys(fallback).filter(k=>typeof fallback[k]==='boolean'&&k!=='observed'))if(typeof v[k]!=='boolean')return fallback
   if(!featureCodes.includes(v.featureCode))return fallback
   if(v.featureState!==(v.featureCode==='FEATURE_ENABLED'?'enabled':v.featureCode==='FEATURE_DISABLED'?'disabled':'unknown'))return fallback
   return {...fallback,...Object.fromEntries(Object.keys(fallback).filter(k=>typeof fallback[k]==='boolean'&&k!=='observed').map(k=>[k,v[k]])),observed:true,featureState:v.featureState,featureCode:v.featureCode}
 } catch {return fallback} finally {clearTimeout(timer)}
}
async function panelAction(page,result,id,step,action){
 phase(step)
 try{return await action()}catch(e){
   try{result.panelFailure=await observePanelFailure(page,id,step)}catch{/* original error unchanged */}
   throw e
 }
}
function closeReplyWitness(raw,id){
 const response=raw?.response,e=response?.error
 return {scope:scopeName(id),cliExit:Number.isInteger(raw?.code)&&raw.code>=0&&raw.code<=255?raw.code:null,status:closeStatus.includes(response?.status)?response.status:'NO_TYPED_RESPONSE',errorCode:e?(closeCodes.includes(e.code)?e.code:'UNLISTED_ERROR'):'NONE',errorPhase:e?(closePhases.includes(e.phase)?e.phase:'UNLISTED_PHASE'):'NONE',closed:response?.data?.closed===true,matchedProject:response?.data?.projectId===id}
}
const startupPairs={READY:'ready',ACCESS_START_FAILED:'startup',ACCESS_LISTEN_DENIED:'listen',WINDOWS_DESCRIPTOR_ACL_TIMEOUT:'descriptor-acl',WINDOWS_DESCRIPTOR_ACL_SPAWN:'descriptor-acl',WINDOWS_DESCRIPTOR_ACL_APPLY:'descriptor-acl',WINDOWS_DESCRIPTOR_ACL_PROCESS:'descriptor-acl',UNCLASSIFIED:'unclassified',NOT_OBSERVED:'unknown',UNAVAILABLE:'unknown'}
function strictlyProjectStartup(v){
  const tri=x=>typeof x==='boolean'?x:null, code=typeof v?.code==='string'&&Object.hasOwn(startupPairs,v.code)&&v.phase===startupPairs[v.code]?v.code:'UNAVAILABLE'
  return {descriptorPresent:tri(v?.descriptorPresent),instanceValid:tri(v?.instanceValid),instanceFresh:tri(v?.instanceFresh),pidMatches:tri(v?.pidMatches),phase:startupPairs[code],code}
}
function observeDescriptor(dir){
  const p=path.join(dir,'agent-access','connection.json')
  try{
    // The fixture lives in a newly allocated temp directory. Reject redirected or oversized files.
    const d=path.dirname(p)
    if(!fs.existsSync(d))return {present:false}
    if(fs.realpathSync(d)!==path.join(fs.realpathSync(dir),'agent-access'))return {present:null}
    const s=fs.lstatSync(p)
    if(s.isSymbolicLink()||!s.isFile()||s.size>8192)return {present:null}
    try{const j=JSON.parse(fs.readFileSync(p,'utf8'));return {present:true,instance:typeof j?.instanceId==='string'?j.instanceId:null,pid:Number.isSafeInteger(j?.pid)?j.pid:null}}
    catch{return {present:true,instance:null,pid:null}}
  }catch(e){return {present:e?.code==='ENOENT'?false:null}}
}
async function diagnoseStartup(app,dir,previous,since){
  const after=observeDescriptor(dir), tri={descriptorPresent:after.present,instanceValid:after.present===true?typeof after.instance==='string':null,instanceFresh:typeof after.instance==='string'&&(previous.present===false||typeof previous.instance==='string')?after.instance!==previous.instance:null,pidMatches:null}
  let timer
  // The original 150x200ms handshake has ALREADY failed; diagnostics never extend or retry it.
  const read=async()=>{
    const pid=await app.evaluate(()=>process.pid)
    if(Number.isSafeInteger(pid)&&Number.isSafeInteger(after.pid))tri.pidMatches=after.pid===pid
    const page=app.windows()[0];if(!page)return strictlyProjectStartup(tri)
    const observed=await page.evaluate(async ({since,pairs})=>{
      // A synthetic scope only; read through the existing diagnostic API. Return no free text.
      const r=await window.api.queryDiagnostics({since,limit:2000})
      if(r?.ok!==true||!Array.isArray(r.data?.events)||r.data.truncated!==false)return {phase:'unknown',code:'UNAVAILABLE'}
      const rows=r.data.events.filter(e=>e?.process==='main'&&(e.event==='agent.access.server_ready'||e.event==='agent.access.server_failed'))
      if(!rows.length)return r.data.truncated?{phase:'unknown',code:'UNAVAILABLE'}:{phase:'unknown',code:'NOT_OBSERVED'}
      if(rows.length!==1)return {phase:'unclassified',code:'UNCLASSIFIED'}
      const e=rows[0]
      if(e.event==='agent.access.server_ready')return {phase:'ready',code:'READY'}
      const c=e.attributes?.code,p=e.attributes?.phase
      const allowed=['ACCESS_START_FAILED','ACCESS_LISTEN_DENIED','WINDOWS_DESCRIPTOR_ACL_TIMEOUT','WINDOWS_DESCRIPTOR_ACL_SPAWN','WINDOWS_DESCRIPTOR_ACL_APPLY','WINDOWS_DESCRIPTOR_ACL_PROCESS']
      return allowed.includes(c)&&pairs[c]===p?{phase:p,code:c}:{phase:'unclassified',code:'UNCLASSIFIED'}
    },{since,pairs:startupPairs})
    return strictlyProjectStartup({...tri,...observed})
  }
  try{return await Promise.race([read().catch(()=>strictlyProjectStartup(tri)),new Promise(r=>{timer=setTimeout(()=>r(strictlyProjectStartup(tri)),1500)})])}
  finally{clearTimeout(timer)}
}
async function main(seed,out,product,build){
  assert.equal(process.platform,'win32');assert.equal(process.arch,'x64')
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fc-d7-native-')), checks=[],ids=[]
  let received=0,app,mcp
  const server=createServer((_req,res)=>{received++;res.writeHead(400);res.end()})
  await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r)})
  const ctl=(phase)=>{
    const child=spawnSync(require('electron'),[seed,dir,phase,'http://127.0.0.1:'+server.address().port],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1',CANVAS_DATA_DIR:dir},stdio:'inherit',timeout:45000})
    if(child.error||child.status!==0)throw Error('D7_FIXTURE_'+phase+'_FAILED')
  }
  const record=(id,evidence)=>{checks.push({id,evidence});console.log('PASS:',id)}
  const result={kind:'D7-Windows-method-preview-L3',product,sourceBuiltOutput:build,windows:os.release(),arch:process.arch,checks,
    testDirectoryScope:'new per-run synthetic fixture',canvasReadiness:[],featureReadiness:[],closeWitness:[],humanApproval:'not performed',liveProvider:'not used',outcome:'failed'}
  try{
    phase('seed')
    ctl('seed')
    const target=JSON.parse(fs.readFileSync(path.join(dir,'d7-synthetic-selection.json'),'utf8'))
    phase('app-launch')
    const previous=observeDescriptor(dir),since=Date.now();let session
    try{session=await launchApp(dir,'[QA] D7 method preview only',undefined,{onLaunched:instance=>{app=instance}});app=session.app}
    catch(err){
      if(err?.message==='AGENT_ACCESS_CONNECTION_TIMEOUT_OR_STALE'&&app){
        try{result.startupReadiness=await diagnoseStartup(app,dir,previous,since)}catch{result.startupReadiness=strictlyProjectStartup(null)}
      }
      throw err
    }
    phase('mcp-start')
    mcp=await startMcp(dir,session,'full')
    const page=session.page;page.setDefaultTimeout(20000)
    const cliRaw=(op,input)=>cli(dir,op.split('.'),input)
    const go=async(id)=>{
      await page.getByRole('button',{name:'打开项目 '+appLabels[id],exact:true}).click()
      await page.getByRole('button',{name:'打开流程总览'}).waitFor()
      // Observing the same public preload read proves active + saved before
      // a wire operation, rather than sleeping or forging a project attachment.
      phase(scopeName(id)+'-feature-readiness')
      const actualFeature=await requireActualFeature(page,id,20000)
      result.featureReadiness.push(actualFeature)
      assert.equal(actualFeature.matched,true,'The actual typed feature IPC must match the current project flag')
      assert.equal(actualFeature.code,id!==off?'FEATURE_ENABLED':'FEATURE_DISABLED')
      phase(scopeName(id)+'-canvas-readiness')
      await page.locator('.tl-canvas').waitFor({state:'visible'})
      // Actual new project first open: the product renderer, not a synthetic
      // store, creates the document. No paused restore and no editable nodes.
      const paused=await page.locator('.save-paused-banner').count()
      assert.equal(paused,0,'new legitimate blank project must not enter save-paused recovery')
      assert.equal(await page.locator('.node-card-wrap').count(),0)
      const selected=await cliRaw('canvas.selection.get',{projectId:id})
      assert.equal(selected.response?.status,'completed','actual renderer selection route must be ready')
      const selection=ok(selected,'readiness-selection')
      assert.equal(selection.projectId,id);assert.deepEqual(selection.items,[]);assert.equal(selection.ignoredCount,0)
      assert(Number.isSafeInteger(selection.graphVersion)&&selection.graphVersion>=0)
      const blankRaw=await cliRaw('project.get',{projectId:id})
      assert.equal(blankRaw.response?.status,'completed')
      const blank=ok(blankRaw,'readiness-saved-blank')
      assert.equal(blank.meta.id,id);assert.equal(blank.saved,true);assert.equal(blank.nodeCount,0);assert.equal(blank.edgeCount,0);assert.equal(blank.groupCount,0)
      result.canvasReadiness.push({scope:scopeName(id),savePaused:false,visibleNodes:0,selectionEmpty:true,ignoredCount:0,projectSaved:true,blankNodes:0,blankEdges:0,blankGroups:0,featureEnabled:actualFeature.code==='FEATURE_ENABLED',selectionGraphVersion:selection.graphVersion,savedGraphVersion:blank.meta.graphVersion})
    }
    const close=async(id)=>{
      // Keep the original actual CLI command, no UI/back-button fallback and no retry.
      const raw=await cliRaw('project.close',{projectId:id})
      result.closeWitness.push(closeReplyWitness(raw,id))
      const r=ok(raw,'close-'+id);assert.equal(r.closed,true);assert.equal(r.projectId,id);assert.equal(raw.response.status,'completed')
    }
    const has=(v,path)=>path.split('.').reduce((m,k)=>m[k],v)
    phase('source-open')
    await go(src)
    phase('export-cli')
    const c=ok(await cliRaw('flowMethod.export',target.selector),'cli-export')
    phase('export-mcp')
    const m=mcpOk(await mcp.call('flowMethod.export',target.selector),'mcp-export')
    assert.deepEqual(c,m);assert.equal(c.methodPackage.format,'method-package-v1');verifyStrings(c.methodPackage)
    record('CLI and MCP exported the same source version', {hash:c.methodPackage.contentHash,slots:c.methodPackage.slots.length})
    phase('binding-build')
    const pkg=c.methodPackage,bindings=Object.fromEntries(pkg.slots.map(s=>[s.id,has(target.target,s.field)]))
    const badSlot=pkg.slots.find(s=>s.kind==='model'&&s.field.endsWith('expectedModelKey'));assert.ok(badSlot)
    const query=(id,tag)=>({projectId:id,requestId:'isolated-'+tag,methodPackage:pkg,bindings})
    phase('source-close');await close(src);phase('target-open');await go(dst)
    const oldReceipts=[]
    const doWire=async(surface)=>{
      const raw=async(op,input,k)=>surface==='cli'?(k?cliWithKey(dir,op,input,k):(await cliRaw(op,input)).response):await mcp.call(op,input,k)
      const exactOuterKey=Date.now()+':'+randomUUID()
      phase(surface+'-invalid')
      const q=query(dst,surface),bad=await raw('flowMethod.importPreview',{...q,requestId:q.requestId+'-bad',bindings:{...bindings,[badSlot.id]:'old::unavailable'}})
      assert.equal(bad?.status,'failed');assert.equal(bad.error.code,'METHOD_TARGET_BINDING_UNAVAILABLE')
      phase(surface+'-preview')
      const first=mcpOk(await raw('flowMethod.importPreview',q,exactOuterKey),surface+'-import').preview
      phase(surface+'-replay')
      const again=mcpOk(await raw('flowMethod.importPreview',q,exactOuterKey),surface+'-replay').preview
      assert.equal(first.state,'preview');assert.equal(first.buildId,again.buildId);assert.ok(!ids.includes(first.buildId));ids.push(first.buildId)
      assert.equal(first.nodes.length,10);verifyStrings(first)
      phase(surface+'-discard')
      const stopped=mcpOk(await raw('flowGraph.discard',{projectId:dst,buildId:first.buildId}),surface+'-discard').preview
      assert.equal(stopped.state,'discarded')
      phase(surface+'-cancelled-replay')
      const replayAfterCancel=mcpOk(await raw('flowMethod.importPreview',q,exactOuterKey),surface+'-cancelled-receipt').preview
      assert.equal(replayAfterCancel.buildId,first.buildId);assert.equal(replayAfterCancel.state,'discarded')
      phase(surface+'-fresh-intent')
      const freshKeySameIntent=mcpOk(await raw('flowMethod.importPreview',q),surface+'-discarded-intent').preview
      assert.equal(freshKeySameIntent.buildId,first.buildId);assert.equal(freshKeySameIntent.state,'discarded')
      oldReceipts.push({surface,q,exactOuterKey})
      record(surface+' target rebind, one preview on replay, cancel',{id:first.buildId,invalidBinding:bad.error.code,nodes:first.nodes.length,sameOuterReplay:'discarded',freshOuterSameIntent:'discarded'})
    }
    await doWire('cli');await doWire('mcp')
    await panelAction(page,result,dst,'gui-open-overview',()=>page.getByRole('button',{name:'打开流程总览'}).click())
    const details=page.locator('details.fo-method-transfer')
    await panelAction(page,result,dst,'gui-open-method-summary',()=>details.locator('summary').click())
    phase('gui-file-load')
    await details.locator('input[type=file]').setInputFiles({name:'approved-source-structure-only.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(pkg))})
    const button=details.getByRole('button',{name:'生成建图预览',exact:true})
    await button.waitFor();assert.ok(await button.isDisabled())
    phase('gui-bindings')
    for(const [i,s] of pkg.slots.entries()){
      if(i&&i%12===0)await details.getByRole('button',{name:'下一页'}).click()
      const field=details.getByRole(['model','feature','method'].includes(s.kind)?'combobox':'textbox',{name:s.field,exact:true})
      const v=bindings[s.id]
      if(['model','feature'].includes(s.kind))await field.selectOption(v)
      else if(s.kind==='field' && v==='')await field.locator('..').getByRole('button',{name:'使用根字段'}).click()
      else {assert.ok(typeof v==='string','non-string slot in this fixed fixture');await field.fill(v)}
    }
    phase('gui-preview-click')
    assert.ok(await button.isEnabled());await button.click()
    await details.getByText(/方法已生成建图预览/).waitFor()
    phase('gui-preview-read')
    const pending=ok(await cliRaw('flowGraph.list',{projectId:dst}),'read-gui-preview').previews.filter(p=>p.state==='preview')
    assert.equal(pending.length,1);ids.push(pending[0].buildId);assert.equal(new Set(ids).size,3)
    await page.getByRole('button',{name:'关闭面板',exact:true}).click()
    const nativePreview=page.locator('.flow-graph-preview-panel-item').filter({hasText:'新题目：星图'})
    phase('gui-preview-visible')
    await nativePreview.waitFor()
    // Never click Confirm and never dispatch a forged mouse event. Only a visible cancel is exercised.
    await page.screenshot({path:path.join(out,'D7-native-target-preview.png')})
    phase('gui-cancel')
    await nativePreview.getByRole('button',{name:'取消',exact:true}).click()
    await nativePreview.waitFor({state:'hidden'})
    assert.equal(await page.locator('.node-card-wrap').count(),0)
    record('GUI rebound target fields and cancelled through real controls',{id:pending[0].buildId,slots:pkg.slots.length,canvasNodes:0})
    phase('target-close');await close(dst);phase('disabled-open');await go(off)
    phase('old-scope-replay')
    for(const {surface,q,exactOuterKey} of oldReceipts){
      const wrong=surface==='cli'?cliWithKey(dir,'flowMethod.importPreview',q,exactOuterKey):await mcp.call('flowMethod.importPreview',q,exactOuterKey)
      assert.equal(wrong.error?.code,'FLOW_PROJECT_INACTIVE')
    }
    phase('disabled-cli')
    const rawOff=await cliRaw('flowMethod.importPreview',query(off,'off-cli'))
    assert.equal(rawOff.response?.error?.code,'WORKSPACE_DISABLED')
    phase('disabled-mcp')
    const mOff=await mcp.call('flowMethod.importPreview',query(off,'off-mcp'))
    assert.equal(mOff.error?.code,'WORKSPACE_DISABLED')
    await panelAction(page,result,off,'disabled-gui-open-overview',()=>page.getByRole('button',{name:'打开流程总览'}).click())
    phase('disabled-gui')
    await page.locator('.side-panel--flow .flow-overview').waitFor({state:'visible'})
    const flag=await page.evaluate(id=>window.api.flowStageFeature({projectId:id}),off)
    assert.equal(flag?.ok,true);assert.equal(flag.data.enabled,false)
    assert.equal(await page.locator('details.fo-method-transfer').count(),0)
    record('Disabled project did not expose UI or accept CLI/MCP preview',{guiVisible:false,guiOverviewVisible:true,cli:rawOff.response.error.code,mcp:mOff.error.code,formerTargetReceipt:'FLOW_PROJECT_INACTIVE'})
    fs.writeFileSync(path.join(dir,'d7-native-expected.json'),JSON.stringify({ids}))
    phase('native-process-close')
    await mcp.close();mcp=null;await app.close();app=null
    phase('sqlite-reopen')
    ctl('verify');assert.equal(received,0)
    record('Reopened actual SQLite after process exit',{targetPreviews:3,discarded:3,targetNewNodes:0,formalTargetDefinitions:0,duplicateNodeIds:0,commands:0,runs:0,modelRequests:received})
    phase('native-complete')
    result.outcome='passed'
  }catch(e){result.error=maskError(e);result.errorName=String(e?.name||'Error');throw e}
  finally{
    if(mcp)await mcp.close().catch(()=>{});if(app)await app.close().catch(()=>{})
    await new Promise(r=>server.close(r))
    const screen=path.join(out,'D7-native-target-preview.png')
    if(fs.existsSync(screen))result.screenshotSha256=sha(screen)
    result.modelRequests=received
    fs.writeFileSync(path.join(out,'D7-native-results.json'),JSON.stringify(result,null,2))
  }
}
module.exports={main}
