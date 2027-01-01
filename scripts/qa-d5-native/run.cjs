'use strict'
// The published projection cannot include freeform strings, raw DBs, photos, profiles or owner decisions.
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),assert=require('node:assert/strict'),crypto=require('node:crypto')
const stages=['discover-empty','inspect-absent','foreign-node-preview-denied','foreign-run-denied','inactive-project-denied','repeat-discover-empty']
const modes=['desktop-preload','CLI','MCP']
const json=p=>JSON.parse(fs.readFileSync(p,'utf8'))
const allowedProgress=new Set(['before-fixture-identity','preload-probes','cli-probes','mcp-probes','gui-focus','gui-flow-selection','gui-stage-open','gui-feature-ready','gui-absence-observed','gui-returned','restart-continuity','complete'])
const safeProgress=v=>allowedProgress.has(v)?v:null
function project(phases){
  assert.ok(Array.isArray(phases));assert.equal(phases.length,2)
  const empty={selectiveRefreshNodeIds:[],staleStageBindings:[],receipt:null,resumeAvailable:false}
  let before
  return phases.map((p,index)=>{
    const phase=index?'reopen':'execute';assert.equal(p.phase,phase);assert.equal(p.surfaces?.length,3);assert.deepEqual(p.perEntrance,stages)
    const rows=p.surfaces.map((r,i)=>{const surface=modes[i];assert.equal(r.surface,surface);assert.deepEqual(r.first,empty);assert.deepEqual(r.repeated,empty);assert.equal(r.absent,null);assert.equal(r.foreignNode,'FLOW_REFRESH_PREVIEW_CHANGED');assert.equal(r.foreignRun,'WORKSPACE_FORBIDDEN');assert.equal(r.foreignProject,i?'ACTIVE_PROJECT_REQUIRED':'FLOW_PROJECT_INACTIVE');assert.deepEqual(r.unchanged,[true,true]);assert.equal(r.supplier?.length,2);const [a,b]=r.supplier;assert.ok(Number.isSafeInteger(a)&&a>0&&a<=100);if(before===undefined)before=a;assert.equal(a,before);assert.equal(b,a);return {surface,firstStale:r.first.selectiveRefreshNodeIds.length,absentReceipt:r.absent===null,foreignNode:r.foreignNode,foreignRun:r.foreignRun,foreignProject:r.foreignProject,repeatStale:r.repeated.staleStageBindings.length,readOnly:r.unchanged.every(Boolean),requestsBefore:a,requestsAfter:b}})
    assert.equal(p.businessStateUnchanged,true);assert.equal(p.additionalProviderRequests,0);assert.equal(p.independentRestart,index===1);assert.equal(p.nativeEmptyStudioOpenClose,true);assert.equal(p.nativeWorkspaceFeatureReady,true);assert.equal(p.positiveStalePreview,false);assert.equal(p.humanApproval,false)
    return {phase,rows,independentRestart:p.independentRestart,nativeEmptyStudioOpenClose:true,nativeWorkspaceFeatureReady:true,screenDiscoveryHook:'not-instrumented',positiveStaleAndManualGate:'not-verified',guiCancelSuccessfulPreview:'not-verified',externalCancel:'no-API'}
  })
}
function main(){
  const [product,out,temp,kind]=process.argv.slice(2),qa=path.resolve(__dirname,'../..'),pin=require('./product.json');assert.equal(process.platform,'win32');assert.equal(process.env.CANVAS_V2_ISOLATED_RUNNING,'1');assert.equal(kind,'d5-readonly')
  const git=(root,...args)=>cp.execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true}).trim()
  assert.equal(git(product,'rev-parse','HEAD'),pin.source);assert.equal(git(product,'rev-parse','HEAD^{tree}'),pin.tree);assert.equal(git(qa,'rev-parse','HEAD^'),pin.source);assert.equal(git(product,'status','--porcelain','-uall'),'')
  const patch=['scripts/test-agent-flow-capability-graph.cjs','test/harness/agent-flow/d5-readonly-native.ts','test/harness/agent-flow/d5-readonly-screen.ts','test/harness/agent-flow/v2-routing-native.ts']
  const allowed=[...patch,'.github/workflows/d5-native-readonly.yml','scripts/qa-d5-native/product.json','scripts/qa-d5-native/windows.ps1','scripts/qa-d5-native/run.cjs','scripts/qa-d5-native/receipt-controls.test.cjs','scripts/qa-d5-native/MANUAL.md'].sort();assert.deepEqual(git(qa,'diff','--name-only',pin.source,'HEAD').split(/\r?\n/).sort(),allowed)
  const root=path.join(temp,'d5-local-private-output');fs.mkdirSync(root)
  const phases=[];let state='overlay'
  const digest=x=>crypto.createHash('sha256').update(x).digest('hex')
  const verifyOverlay=()=>{
    const modified=git(product,'diff','--name-only','HEAD');const added=git(product,'ls-files','--others','--exclude-standard');
    assert.deepEqual([modified,added].filter(Boolean).join('\n').split(/\r?\n/).sort(),[...patch].sort());
    for(const p of patch)assert.equal(digest(fs.readFileSync(path.join(product,p))),digest(fs.readFileSync(path.join(qa,p))));
    assert.equal(git(product,'rev-parse','HEAD'),pin.source)
  }
  try{
    for (const p of patch)fs.copyFileSync(path.join(qa,p),path.join(product,p))
    verifyOverlay();
    const call=(stage,script,args)=>{state=stage;const fd=fs.openSync(path.join(temp,'d5-'+stage+'.log'),'wx');try{const run=cp.spawnSync(process.execPath,[script,...args],{cwd:product,env:{...process.env,CANVAS_D5_SUPPLEMENTAL:'1',CANVAS_QA_OUTPUT_ROOT:root,CANVAS_OWNER:'1'},stdio:['ignore',fd,fd],windowsHide:true,timeout:40*60*1000});assert.equal(run.status,0)}finally{fs.closeSync(fd)}}
    // Exact commands of package.json build:qa; no package / release. Only four QA paths differ from the product pin.
    assert.equal(json(path.join(product,'package.json')).scripts['build:qa'],'electron-vite build --mode qa && node scripts/check-build-entries.cjs --qa')
    call('compile',path.join(product,'node_modules/electron-vite/bin/electron-vite.js'),['build','--mode','qa']);call('entries','scripts/check-build-entries.cjs',['--qa']);call('exercise','scripts/test-agent-flow-capability-graph.cjs',['--v2-routing-extra']);state='verify'
    const dir=path.join(root,'qa/v2-e6-routing-extra/desktop'),raw=['execute-report.json','reopen-report.json','supplier-reopen-check.json','v2-routing-partial.json'].map(f=>json(path.join(dir,f)))
    assert.equal(require(path.join(product,'scripts/foundation-v2/e6-extra-native-verifier.cjs')).nativeExtraPass(...raw),true)
    const facts=project(json(path.join(dir,'d5-readonly-summary.json')));assert.equal(facts[0].rows[0].requestsBefore,raw[2].before);assert.equal(facts[1].rows[2].requestsAfter,raw[2].after)
    state='post-run-overlay';verifyOverlay();phases.push(...facts);state='passed'
  } finally{
    const progress=Object.fromEntries(['execute','reopen'].map(phase=>{let raw=null;try{raw=fs.readFileSync(path.join(root,'qa/v2-e6-routing-extra/desktop',`d5-${phase}-progress.txt`),'utf8')}catch{}return[phase,safeProgress(raw)]}));
    const safe={schema:1,product:pin.source,productTree:pin.tree,tooling:git(qa,'rev-parse','HEAD'),phase:state,allRequiredObserved:state==='passed',phases,progress,providerMode:'isolated loopback fixture only',businessAcceptance:'unsigned',overlay:patch.map(p=>({file:p,sha256:digest(fs.readFileSync(path.join(qa,p)))}))};fs.writeFileSync(path.join(out,'observations.json'),JSON.stringify(safe,null,2))
  }
}
if(require.main===module){try{main()}catch{console.error('D5_NATIVE_NOT_ACCEPTED');process.exitCode=1}}
module.exports={project,safeProgress}
