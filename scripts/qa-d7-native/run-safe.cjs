'use strict'
// Hosted Windows, exact isolated synthetic QA; publish only fixed counters and SHA-256.
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto'),assert=require('node:assert/strict')
const sha=b=>crypto.createHash('sha256').update(b).digest('hex')
const exactJournal='a genuine unfinished batch journal appearing after the method selection refuses admission without reconciling either primary or backup'
const filteredJournalNames=['starts two independent pinned runs on same saved graph, historical replay never rebuilds or dispatches again','holds a real SQLite writer reservation from final build pin check through scope creation and releases it before dispatch','a published project-version change after initial method selection rejects the start without reconciling, ledger or scope writes','feature-off blocks new method starts/replays without hiding history or disabling the ordinary legacy coordinator start']
const allowedPhases=["source-feature-readiness","target-feature-readiness","disabled-feature-readiness","source-canvas-readiness","target-canvas-readiness","disabled-canvas-readiness","runner-start", "pin-verified", "out-allocated", "build-start", "build-complete", "bundle-start", "bundle-complete", "native-main", "native-return", "done", "seed", "app-launch", "mcp-start", "source-open", "export-cli", "export-mcp", "binding-build", "source-close", "target-open", "cli-invalid", "cli-preview", "cli-replay", "cli-discard", "cli-cancelled-replay", "cli-fresh-intent", "mcp-invalid", "mcp-preview", "mcp-replay", "mcp-discard", "mcp-cancelled-replay", "mcp-fresh-intent", "gui-panel-open", "gui-open-overview", "gui-open-method-summary", "disabled-gui-open-overview", "gui-file-load", "gui-bindings", "gui-preview-click", "gui-preview-read", "gui-preview-visible", "gui-cancel", "target-close", "disabled-open", "old-scope-replay", "disabled-cli", "disabled-mcp", "disabled-gui", "native-process-close", "sqlite-reopen", "native-complete"]
const allowedErrors=["ASSERTION_OR_RUNTIME_FAILURE", "AssertionError", "TimeoutError", "TypeError", "ReferenceError", "D7_FIXTURE_seed_FAILED", "D7_FIXTURE_verify_FAILED", "AGENT_ACCESS_CONNECTION_TIMEOUT_OR_STALE", "MCP_CONNECTION_INSTANCE_MISMATCH", "FLOW_PROJECT_INACTIVE", "WORKSPACE_DISABLED", "METHOD_TARGET_BINDING_UNAVAILABLE", "REQUEST_ID_CONFLICT", "INVALID_INPUT", "METHOD_PACKAGE_INVALID", "MODEL_UNAVAILABLE", "ETIMEDOUT", "ENOENT", "ERR_MODULE_NOT_FOUND", "ERR_DLOPEN_FAILED", "ERR_ASSERTION"]
const closeCodes=['RESOURCE_BUSY','ACTIVE_PROJECT_REQUIRED','DESKTOP_UNAVAILABLE','DESKTOP_OPERATION_FAILED','DESKTOP_TIMEOUT','DESKTOP_LOST','DESKTOP_CHANGED','CLOSE_FAILED','STORAGE_UNAVAILABLE','OUTCOME_UNKNOWN','INVALID_INPUT','IDEMPOTENCY_CONFLICT','REQUEST_ID_CONFLICT','FORBIDDEN','UNSUPPORTED_OPERATION','NOT_FOUND','REVISION_CONFLICT','AUTH_REQUIRED','CONNECTION_UNAVAILABLE','TRANSPORT_ERROR','HOST_NOT_READY','FLOW_PROJECT_INACTIVE','NONE','UNLISTED_ERROR']
const closePhases=['preflight','scope','input','validation','idempotency','recovery-ownership','task-occupancy','desktop','desktop-handshake','storage','receipt','dispatch','authorization','transport','connection','NONE','UNLISTED_PHASE']
const nativeIds=['CLI and MCP exported the same source version','cli target rebind, one preview on replay, cancel','mcp target rebind, one preview on replay, cancel','GUI rebound target fields and cancelled through real controls','Disabled project did not expose UI or accept CLI/MCP preview','Reopened actual SQLite after process exit']
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)
// MethodPackage.contentHash is the production semantic identifier, not a raw
// file SHA. Keep the canonical prefix strict; only project its digest part
// to the previously named portablePackageSha256 field after validation.
const methodContentHash=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x)
const postStages=['output-pointer','native-terminal-marker','build-manifest-read','build-manifest-contract','native-result-read','native-result-contract','screenshot-read','screenshot-contract','final-source-verification','receipt-write']
function projectPostFailure(stage,hashes){
 const out={phase:postStages.includes(stage)?stage:'POST_STAGE_UNAVAILABLE'}
 for(const k of ['rawResultSha256','buildManifestSha256','screenshotSha256'])if(hash(hashes?.[k]))out[k]=hashes[k]
 return out
}
function projectJournal(raw,root){
 const v=JSON.parse(raw);assert.equal(v.success,true);assert.equal(v.numPassedTests,1);assert.equal(v.numTotalTests,5);assert.equal(v.numFailedTests,0);assert.equal(v.numPendingTests,4);assert.equal(v.numTodoTests,0)
 assert.equal(v.testResults.length,1);const row=v.testResults[0];assert.equal(path.relative(root,row.name).split(path.sep).join('/'),'test/flow-method-start.test.ts')
 assert.equal(row.status,'passed');const passed=row.assertionResults.filter(x=>x.status==='passed');assert.equal(passed.length,1);assert.equal(passed[0].title,exactJournal);assert.deepEqual(passed[0].failureMessages,[])
 const filtered=row.assertionResults.filter(x=>x.status==='skipped');assert.equal(filtered.length,4);assert.deepEqual(filtered.map(x=>x.title).sort(),filteredJournalNames.slice().sort());for(const x of filtered)assert.deepEqual(x.failureMessages,[])
 return {passed:1,failed:0,intentionallyFiltered:4,namedObservation:'real unfinished journal blocks before reconciliation or new task/command/request'}
}
const scopeOrder=['source','target','disabled']
function safeCloseWitness(row){
 assert(row&&typeof row==='object')
 assert(['source','target'].includes(row.scope));assert(['completed','failed','unknown','NO_TYPED_RESPONSE'].includes(row.status))
 assert(row.cliExit===null||(Number.isInteger(row.cliExit)&&row.cliExit>=0&&row.cliExit<=255))
 assert(closeCodes.includes(row.errorCode)&&closePhases.includes(row.errorPhase))
 assert.equal(typeof row.closed,'boolean');assert.equal(typeof row.matchedProject,'boolean')
 return {scope:row.scope,cliExit:row.cliExit,status:row.status,errorCode:row.errorCode,errorPhase:row.errorPhase,closed:row.closed,matchedProject:row.matchedProject}
}
function safeReadiness(row){
 assert(row&&typeof row==='object'&&scopeOrder.includes(row.scope));assert.equal(row.savePaused,false);assert.equal(row.visibleNodes,0);assert.equal(row.selectionEmpty,true);assert.equal(row.ignoredCount,0);assert.equal(row.projectSaved,true)
 for(const k of ['blankNodes','blankEdges','blankGroups'])assert.equal(row[k],0)
 assert.equal(row.featureEnabled,row.scope!=='disabled')
 for(const k of ['selectionGraphVersion','savedGraphVersion'])assert(Number.isSafeInteger(row[k])&&row[k]>=0)
 return {scope:row.scope,savePaused:false,visibleNodes:0,selectionEmpty:true,savedBlank:true,featureEnabled:row.featureEnabled,selectionGraphVersion:row.selectionGraphVersion,savedGraphVersion:row.savedGraphVersion}
}
const featureCodes=['FEATURE_ENABLED','FEATURE_DISABLED','PORT_MISSING','IPC_REJECTED','INVALID_ENVELOPE','UNLISTED_ERROR','READ_TIMEOUT','FLOW_PROJECT_INACTIVE','WORKSPACE_FORBIDDEN','INVALID_INPUT','STORAGE_UNAVAILABLE','LICENSE_REQUIRED']
const panelSteps=['gui-open-overview','gui-open-method-summary','disabled-gui-open-overview']
function projectPanelFailure(row,phase){
 assert(row&&typeof row==='object'&&panelSteps.includes(phase)&&row.step===phase)
 const names=['observed','buttonPresent','buttonVisible','buttonEnabled','buttonHit','sidePanel','flowOverview','methodDetails','methodSummary','summaryVisible','summaryHit','detailsOpen','previewPanel','modal']
 for(const k of names)assert.equal(typeof row[k],'boolean')
 assert(featureCodes.includes(row.featureCode))
 assert.equal(row.featureState,row.featureCode==='FEATURE_ENABLED'?'enabled':row.featureCode==='FEATURE_DISABLED'?'disabled':'unknown')
 if(!row.observed){for(const k of names)assert.equal(row[k],false);assert.equal(row.featureCode,'READ_TIMEOUT')}
 return {step:phase,...Object.fromEntries(names.map(k=>[k,row[k]])),featureState:row.featureState,featureCode:row.featureCode}
}
function projectFeature(row){
 assert(row&&typeof row==='object'&&scopeOrder.includes(row.scope))
 assert(featureCodes.includes(row.code))
 assert.equal(row.expected,row.scope==='disabled'?'FEATURE_DISABLED':'FEATURE_ENABLED')
 assert(Number.isSafeInteger(row.attempts)&&row.attempts>=1&&row.attempts<=201)
 assert.equal(row.matched,row.code===row.expected)
 return {scope:row.scope,code:row.code,expected:row.expected,attempts:row.attempts,matched:row.matched}
}
function verifyReadinessAndClose(v){
 assert.deepEqual(v.canvasReadiness.map(x=>x.scope),scopeOrder)
 assert.deepEqual(v.featureReadiness.map(x=>x.scope),scopeOrder)
 const featureReadiness=v.featureReadiness.map(projectFeature);assert(featureReadiness.every(x=>x.matched===true))
 assert.deepEqual(v.closeWitness.map(x=>x.scope),scopeOrder.slice(0,2))
 const canvasReadiness=v.canvasReadiness.map(safeReadiness),closeWitness=v.closeWitness.map(safeCloseWitness)
 for(const row of closeWitness)assert.deepEqual(row,{scope:row.scope,cliExit:0,status:'completed',errorCode:'NONE',errorPhase:'NONE',closed:true,matchedProject:true})
 return {canvasReadiness,featureReadiness,closeWitness}
}
function projectNative(raw,pin,head,builtHash){
 const v=JSON.parse(raw)
 assert.equal(v.kind,'D7-Windows-method-preview-L3');assert.deepEqual(v.product,{commit:pin.commit,tree:pin.tree,qaHead:head})
 assert.equal(v.sourceBuiltOutput,builtHash);assert(hash(builtHash));assert.equal(v.arch,'x64');assert(!Object.hasOwn(v,'panelFailure'))
 assert.equal(v.testDirectoryScope,'new per-run synthetic fixture');assert.equal(v.humanApproval,'not performed');assert.equal(v.liveProvider,'not used');assert.equal(v.outcome,'passed');assert.equal(v.modelRequests,0);assert(!Object.hasOwn(v,'error'))
 const readinessAndClose=verifyReadinessAndClose(v)
 assert.deepEqual(v.checks.map(x=>x.id),nativeIds);const [e,c,m,g,off,disk]=v.checks.map(x=>x.evidence)
 assert(methodContentHash(e.hash));assert.equal(e.slots,40)
 for(const x of [c,m]){assert.equal(typeof x.id,'string');assert.equal(x.invalidBinding,'METHOD_TARGET_BINDING_UNAVAILABLE');assert.equal(x.nodes,10);assert.equal(x.sameOuterReplay,'discarded');assert.equal(x.freshOuterSameIntent,'discarded')}
 assert.equal(g.slots,40);assert.equal(g.canvasNodes,0);assert.equal(typeof g.id,'string');assert.equal(new Set([c.id,m.id,g.id]).size,3)
 assert.deepEqual(off,{guiVisible:false,guiOverviewVisible:true,cli:'WORKSPACE_DISABLED',mcp:'WORKSPACE_DISABLED',formerTargetReceipt:'FLOW_PROJECT_INACTIVE'})
 const expect={targetPreviews:3,discarded:3,targetNewNodes:0,formalTargetDefinitions:0,duplicateNodeIds:0,commands:0,runs:0,modelRequests:0};assert.deepEqual(disk,expect);assert(hash(v.screenshotSha256))
 // No random internal build IDs, native raw text, endpoint values, or filesystem details leave.
 return {...readinessAndClose,observations:6,portablePackageContentHash:e.hash,portablePackageSha256:e.hash.slice(7),slots:e.slots,distinctPreviewCount:3,invalidBinding:'METHOD_TARGET_BINDING_UNAVAILABLE',wireSameAndFreshReplaysDiscarded:2,featureDisabledRejected:2,disabledGuiHidden:true,disabledOverviewVisible:true,formerScopeRejected:true,nativeGuiReal:true,...expect,screenshotSha256:v.screenshotSha256}
}
function verifyBuild(raw,pin,head){
 const v=JSON.parse(raw);assert.equal(v.head,head);assert.equal(v.product,pin.commit);assert.equal(v.tree,pin.tree);assert(Object.keys(v.files).length>=3)
 for(const k of ['out/main/index.js','out/main/local-agent.js','out/renderer/index.html'])assert(hash(v.files[k]))
 assert(Object.values(v.files).every(hash));const nativePaths=['scripts/qa-d7-method-native.cjs','scripts/acceptance/agent-flow-method-native.cjs','scripts/acceptance/agent-flow-method-native-seed.ts'];assert.deepEqual(Object.keys(v.qaFiles).sort(),nativePaths.sort())
 for(const k of nativePaths)assert.equal(v.qaFiles[k],pin.qaContentSha256[k])
 return sha(Buffer.from(JSON.stringify(v.files)))
}
const startupPairs={READY:'ready',ACCESS_START_FAILED:'startup',ACCESS_LISTEN_DENIED:'listen',WINDOWS_DESCRIPTOR_ACL_TIMEOUT:'descriptor-acl',WINDOWS_DESCRIPTOR_ACL_SPAWN:'descriptor-acl',WINDOWS_DESCRIPTOR_ACL_APPLY:'descriptor-acl',WINDOWS_DESCRIPTOR_ACL_PROCESS:'descriptor-acl',UNCLASSIFIED:'unclassified',NOT_OBSERVED:'unknown',UNAVAILABLE:'unknown'}
function strictlyProjectStartup(v){
  const tri=x=>typeof x==='boolean'?x:null, code=typeof v?.code==='string'&&Object.hasOwn(startupPairs,v.code)&&v.phase===startupPairs[v.code]?v.code:'UNAVAILABLE'
  return {descriptorPresent:tri(v?.descriptorPresent),instanceValid:tri(v?.instanceValid),instanceFresh:tri(v?.instanceFresh),pidMatches:tri(v?.pidMatches),phase:startupPairs[code],code}
}
function projectFailureDiagnostic(phaseName,raw,spawnCode){
 const out={phase:allowedPhases.includes(phaseName)?phaseName:'NO_APPROVED_PHASE',errorKind:'ASSERTION_OR_RUNTIME_FAILURE',completedChecks:[]}
 if(allowedErrors.includes(spawnCode))out.errorKind=spawnCode
 if(raw){
  const v=JSON.parse(raw)
  if(allowedErrors.includes(v.errorName))out.errorKind=v.errorName
  if(typeof v.error==='string'){
   const fixed=allowedErrors.find(code=>!['AssertionError','TimeoutError','TypeError','ReferenceError','ASSERTION_OR_RUNTIME_FAILURE'].includes(code)&&new RegExp('(?:^|[^A-Z0-9_])'+code+'(?:$|[^A-Z0-9_])').test(v.error))
   if(fixed)out.errorKind=fixed
  }
  if(out.phase==='app-launch'&&out.errorKind==='AGENT_ACCESS_CONNECTION_TIMEOUT_OR_STALE'&&Object.hasOwn(v,'startupReadiness'))out.startupReadiness=strictlyProjectStartup(v.startupReadiness)
  const feature=Array.isArray(v.featureReadiness)?v.featureReadiness:[]
  if(feature.length>0&&feature.length<=scopeOrder.length&&feature.every((r,i)=>r.scope===scopeOrder[i]))out.featureReadiness=feature.map(projectFeature)
  const ready=Array.isArray(v.canvasReadiness)?v.canvasReadiness:[]
  if(ready.length>0&&ready.length<=scopeOrder.length&&ready.every((q,i)=>q.scope===scopeOrder[i]))out.priorReadiness=ready.map(safeReadiness)
  const close=Array.isArray(v.closeWitness)?v.closeWitness:[]
  if(close.length>0&&close.length<=2&&close.every((q,i)=>q.scope===scopeOrder[i]))out.closeWitness=close.map(safeCloseWitness)
  if(Object.hasOwn(v,'panelFailure')&&panelSteps.includes(out.phase))out.panelFailure=projectPanelFailure(v.panelFailure,out.phase)
  const done=Array.isArray(v.checks)?v.checks.map(c=>c.id):[]
  if(done.length<=nativeIds.length&&done.every((id,i)=>id===nativeIds[i]))out.completedChecks=done
 }
 return out
}
function main(){
 const root=process.cwd(),pub=path.resolve(process.argv[2]),iso=path.resolve(process.argv[3]),git=(...a)=>cp.execFileSync('git',a,{cwd:root,encoding:'utf8'}).trim(),pin=JSON.parse(fs.readFileSync(path.join(__dirname,'product-pin.json'),'utf8')),head=process.env.GITHUB_SHA
 assert.equal(pin.schema,1);assert.equal(Object.keys(pin.productBlobs).length,46);assert.equal(Object.keys(pin.qaContentSha256).length,6)
 assert.equal(process.platform,'win32');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');assert.equal(process.env.CANVAS_V2_ISOLATED_RUNNING,'1');assert.equal(process.env.GITHUB_REF,'refs/heads/qa/d7-native-method-post-integrity-'+pin.commit);assert(!process.env.CANVAS_AGENT_USE_REAL_MODELS)
 assert.equal(fs.realpathSync(process.env.CANVAS_DATA_DIR),fs.realpathSync(path.join(iso,'data')))
 const qaPaths=['.github/workflows/qa-d7-native-method.yml','scripts/qa-d7-method-native.cjs','scripts/acceptance/agent-flow-method-native.cjs','scripts/acceptance/agent-flow-method-native-seed.ts','scripts/qa-d7-native/run-safe.cjs','scripts/qa-d7-native/product-pin.json','scripts/qa-d7-native/isolate.ps1']
 function verify(){
  assert.equal(git('rev-parse','HEAD'),head);assert.deepEqual(git('rev-list','--parents','-1','HEAD').split(/\s+/),[head,pin.commit]);assert.equal(git('rev-parse',pin.commit+'^{tree}'),pin.tree)
  assert.equal(git('status','--porcelain','-uall'),'');assert.deepEqual(git('diff','--name-status',pin.commit,head).split('\n').sort(),qaPaths.map(x=>'A\t'+x).sort())
  for(const [p,b] of Object.entries(pin.productBlobs))assert.equal(git('rev-parse','HEAD:'+p),b)
  for(const [p,h] of Object.entries(pin.qaContentSha256))assert.equal(sha(fs.readFileSync(path.join(root,p))),h)
 }
 verify()
 const isolation=JSON.parse(fs.readFileSync(path.join(pub,'isolation.json'),'utf8').replace(/^\uFEFF/,''));assert.equal(isolation.sha,head);assert.equal(isolation.status,'active')
 const dir=fs.mkdtempSync(path.join(iso,'d7-private-'));const publicFile=path.join(pub,'d7-native-method.json');assert(!fs.existsSync(publicFile))
 const record={schema:1,product:pin.commit,tree:pin.tree,qa:head,realProvider:false,fixtureOnly:true,humanApproval:'not-performed',installedPackage:false,status:'failed',checks:{}}
 const write=()=>{const t=publicFile+'.tmp';fs.writeFileSync(t,JSON.stringify(record,null,2)+'\n',{flag:'wx'});fs.renameSync(t,publicFile)}
 function run(gate,args,env,timeout,allowNonzero=false){
  const result=cp.spawnSync(process.execPath,args,{cwd:root,env:{...process.env,...env},encoding:'utf8',windowsHide:true,timeout,maxBuffer:64<<20})
  const out=result.stdout||'',err=result.stderr||'';fs.writeFileSync(path.join(dir,gate+'.stdout'),out);fs.writeFileSync(path.join(dir,gate+'.stderr'),err)
  record.checks[gate]={exit:Number.isSafeInteger(result.status)?result.status:null,stdoutSha256:sha(out),stderrSha256:sha(err),status:'failed'};write()
  if(!allowNonzero){assert.equal(result.error,undefined);assert.equal(result.status,0)}
  return {meta:record.checks[gate],result}
 }
 let postStage='POST_STAGE_UNAVAILABLE',postActive=false
 const postHashes={}
 try {
  const raw=path.join(dir,'journal.json')
  const {meta:q}=run('journal-negative',['scripts/run-vitest.cjs','run','--maxWorkers=1','--minWorkers=1','--reporter=json','--outputFile='+raw,'test/flow-method-start.test.ts','-t',exactJournal],{},180000)
  const jr=fs.readFileSync(raw);Object.assign(q,{rawSha256:sha(jr),...projectJournal(jr,root),status:'passed'});verify();write()
  const pointer=path.join(dir,'private-output-pointer')
  const phaseFile=path.join(dir,'native-phase.txt')
  const {meta:native,result}=run('native-e2e',['scripts/qa-d7-method-native.cjs',pin.commit],{D7_EVIDENCE_PATH_FILE:pointer,D7_NATIVE_PHASE_FILE:phaseFile},900000,true)
  postActive=!result.error&&result.status===0
  postStage='output-pointer'
  let out=null
  if(fs.existsSync(pointer)){
   out=fs.realpathSync(fs.readFileSync(pointer,'utf8'));assert(path.relative(fs.realpathSync(iso),out)&&!path.relative(fs.realpathSync(iso),out).startsWith('..')&&!path.isAbsolute(path.relative(fs.realpathSync(iso),out)))
  }
  if(result.error||result.status!==0){
   const stage=fs.existsSync(phaseFile)?fs.readFileSync(phaseFile,'utf8').trim():''
   const failurePath=out&&path.join(out,'D7-native-results.json')
   const raw=failurePath&&fs.existsSync(failurePath)?fs.readFileSync(failurePath):null
   if(raw)native.nativeFailureResultSha256=sha(raw)
   try{native.diagnostic=projectFailureDiagnostic(stage,raw,result.error?.code)}catch{native.diagnostic=projectFailureDiagnostic(stage,null,result.error?.code)}
   write();throw Error('D7_NATIVE_PROCESS_FAILED')
  }
  assert(out);postStage='native-terminal-marker';assert.equal(fs.readFileSync(phaseFile,'utf8'),'done')
  postStage='build-manifest-read'
  const buildRaw=fs.readFileSync(path.join(out,'D7-build-files.json'));postHashes.buildManifestSha256=sha(buildRaw)
  postStage='build-manifest-contract';const built=verifyBuild(buildRaw,pin,head)
  postStage='native-result-read'
  const rr=fs.readFileSync(path.join(out,'D7-native-results.json'));postHashes.rawResultSha256=sha(rr)
  postStage='native-result-contract';const projected=projectNative(rr,pin,head,built)
  postStage='screenshot-read';const shot=fs.readFileSync(path.join(out,'D7-native-target-preview.png'));postHashes.screenshotSha256=sha(shot)
  postStage='screenshot-contract'
  assert(shot.length>1024);assert.equal(shot.subarray(0,8).toString('hex'),'89504e470d0a1a0a');assert.equal(shot.subarray(12,16).toString('ascii'),'IHDR');assert.equal(shot.subarray(shot.length-8,shot.length-4).toString('ascii'),'IEND');assert.equal(sha(shot),projected.screenshotSha256)
  // Public artifact intentionally contains only SHA/dimensions, no image bytes.
  postStage='final-source-verification';verify()
  Object.assign(native,{...projected,status:'passed',resultSha256:sha(rr),buildManifestSha256:sha(buildRaw),screenshotBytes:shot.length,screenshotDimensions:[shot.readUInt32BE(16),shot.readUInt32BE(20)]})
  postStage='receipt-write';record.status='passed';write()
 }catch{
  // Never report a native pass if the mandatory parent checks or final receipt fail.
  // Retain only fixed phase and hashes already read within the validated isolated path.
  if(postActive&&record.checks['native-e2e']){
    record.checks['native-e2e'].status='failed'
    record.checks['native-e2e'].postValidationFailure=projectPostFailure(postStage,postHashes)
  }
  record.status='failed';record.errorCode='D7_JOURNAL_OR_NATIVE_ASSERTION_FAILED';write();process.exitCode=1
 }
}
module.exports={projectJournal,projectNative,verifyBuild,projectFailureDiagnostic,projectPostFailure}
if(require.main===module){try{main()}catch{console.error('D7 isolated source or privacy projection refused.');process.exitCode=1}}
