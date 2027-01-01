'use strict'
// Dedicated source-built Windows technical acceptance. The source pin is the
// public product commit (same reviewed tree), NOT the QA-only child SHA.
// No real user data, approvals or remote providers are used or represented.
const fs=require('node:fs'), path=require('node:path'), cp=require('node:child_process'), crypto=require('node:crypto'), assert=require('node:assert/strict')
const {classify,parsePointer}=require('./diagnostic.cjs')
const {parseStartup,parseComposer,parseCancel,parseGhostRemoval}=require('./startup-probe.cjs')
const root=path.resolve(__dirname,'../..'), pub=path.resolve(process.argv[2]), isolated=path.resolve(process.argv[3])
const pin=JSON.parse(fs.readFileSync(path.join(__dirname,'product-pin.json'),'utf8'))
const git=(...a)=>cp.execFileSync('git',a,{cwd:root,encoding:'utf8'}).trim()
const sha=b=>crypto.createHash('sha256').update(b).digest('hex')
const record={schema:1,product:pin.commit,tree:pin.tree,qa:process.env.GITHUB_SHA,layer:'hosted Windows source-built native GUI, independent processes on authenticated local transport',fixtureOnly:true,humanApproval:'not-performed',installedPackage:false,checks:[]}
const outfile=path.join(pub,'d6-native.json')
function persist(){fs.writeFileSync(outfile,JSON.stringify(record,null,2)+'\n')}
const paths=['.github/workflows/qa-af-d6-native-diagnostic.yml','scripts/qa-d6-native-diagnostic/isolate.ps1','scripts/qa-d6-native-diagnostic/product-pin.json','scripts/qa-d6-native-diagnostic/run.cjs','scripts/qa-d6-native-diagnostic/diagnostic.cjs','scripts/qa-d6-native-diagnostic/diagnostic.test.cjs','scripts/qa-d6-native-diagnostic/startup-probe.cjs','scripts/qa-d6-native-diagnostic/startup-probe-entry.cjs','scripts/qa-d6-native-diagnostic/startup-probe.test.cjs','scripts/qa-d6-native-diagnostic/pointer-gate.cjs']
function exact(){
 assert.equal(git('rev-parse','HEAD'),process.env.GITHUB_SHA);assert.equal(git('rev-parse','HEAD^'),pin.commit);assert.equal(git('show','-s','--format=%P','HEAD'),pin.commit)
 assert.equal(git('rev-parse',pin.commit+'^{tree}'),pin.tree)
 assert.deepEqual(git('diff','--name-status',pin.commit,'HEAD').split('\n').sort(),paths.map(p=>'A\t'+p).sort())
 assert.equal(git('status','--porcelain','--untracked-files=all'),'')
 for(const [p,v] of Object.entries(pin.blobs))assert.equal(git('rev-parse','HEAD:'+p),v)
}
const host=[
'PASS: local intents resolve -> scoped real compiler -> two isolated persisted plans; repeat request stable',
'PASS E27: independent saved canvas edit invalidates old proposal; no new shape added by proposal',
'PASS: edit changes executor, invalidates old confirmation, isolates another actor, rejects changed replay',
'PASS: same-render duplicate confirmation, replacement, cancellation cannot race a claimed preview',
'PASS: reopen retains discarded/replay state, independent authority; expired preview denied',
'PASS: reordered natural goal -> identical stages; novel bounded business outline -> verified two stages; extra files, cycles and unregistered actions blocked without calls',
'PASS R06: default-off/foreign flag/replay/fresh/direct/claim/authorize blocked; old preview readable/cancellable, ordinary graph authorize unaffected; 0 model calls',
'PASS: unknown intent / hidden inputs / budget / foreign model denied; raw source-card fields confined; 0 model calls, empty canvas']
const catalog=['PASS: real SQLite model catalog+production tool validation and project bind, two direct host proposals, zero requests','PASS R06: real LocalAccessService saved-idempotency receipt cannot bypass project off; fresh intent rejected; no plan writes or model calls']
const wire=[...catalog,'PASS: CLI actual independent process, authenticated operation, normalized 6 stages, edits, replay observes discarded','PASS: MCP actual independent process, authenticated operation, normalized 6 stages, edits, replay observes discarded','PASS: three independent scope IDs (direct control + two transports); six wire calls; zero model and zero materialization']
const cas=['PASS semantic edit during pending final authorize','PASS active project switch during pending final authorize','PASS unchanged authorized plan still commits once','PASS old ordinary graph uses original one-authorize path','PASS flag turns off before final authorization; release claim, never mutate']
const gui=['PASS: isolated target and verified synthetic metadata; no credentials','PASS: native visible GUI produced and edited six business stages, then cancelled; no human approval','PASS: two revisions actually persisted and cancelled, no new nodes, model tasks or execution commands']
function step(id,exe,args,markers,timeout=240000,extra={}){
 exact()
 const result=cp.spawnSync(exe,args,{cwd:root,env:{...process.env,...extra},encoding:'utf8',timeout,maxBuffer:32<<20,windowsHide:true})
 const log=(result.stdout||'')+'\n'+(result.stderr||'')
 const lines=(result.stdout||'').split(/\r?\n/).map(x=>x.trim())
 const evidence={id,exit:result.status,logSha256:sha(log),expectedNamedObservations:markers.length,observations:markers.map((m,i)=>({id:i+1,occurrences:lines.filter(x=>x===m).length})),passed:false}
 if(id==='native-gui-preview-revise-cancel'&&(result.status!==0||result.error))evidence.diagnostic=classify(log,!!result.error)
 if(id==='native-gui-preview-revise-cancel'){evidence.fixedStartup=parseStartup(lines);evidence.fixedComposer=parseComposer(lines);evidence.fixedCancel=parseCancel(lines);evidence.fixedGhostRemoval=parseGhostRemoval(lines)}
 if(id==='real-renderer-preview-pointer')evidence.pointer=parsePointer(lines)
 if(id==='qa-build')evidence.qaBuildProfile=extra.CANVAS_OWNER==='1'?'standard-owner-source-fixture':'unexpected'
 record.checks.push(evidence);persist()
 assert.equal(result.error,undefined);assert.equal(result.status,0)
 assert(evidence.observations.every(x=>x.occurrences===1),'missing or ambiguous synthetic assertion marker')
 if(id==='native-gui-preview-revise-cancel'){assert.deepEqual(evidence.fixedStartup,{valid:true,state:'PROJECT_LIST_FIXTURE_BUTTON_CLICKED',observed:true});assert.deepEqual(evidence.fixedComposer,{valid:true,state:'COMPOSER_BUTTON_CLICKED',observed:true});assert.deepEqual(evidence.fixedCancel,{valid:true,kind:'clicked'});assert.deepEqual(evidence.fixedGhostRemoval,{valid:true,kind:'not-observed'})}
 if(id==='real-renderer-preview-pointer')assert.equal(evidence.pointer.valid,true,'requires four unique actual renderer observations')
 exact();evidence.passed=true;persist()
}
try {
 assert.equal(process.platform,'win32');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');assert.equal(process.env.CANVAS_V2_ISOLATED_RUNNING,'1')
 assert.match(process.env.GITHUB_REF,/^refs\/heads\/qa\/af-d6-native-layout-[0-9a-f]{40}$/)
 assert.equal(process.env.GITHUB_REF.split('qa/af-d6-native-layout-')[1],pin.commit)
 assert.equal(fs.realpathSync(process.env.CANVAS_DATA_DIR),fs.realpathSync(path.join(isolated,'data')))
 assert(!process.env.CANVAS_AGENT_USE_REAL_MODELS)
 assert(!process.env.CANVAS_OWNER&&!process.env.CANVAS_DISTRIBUTION&&!process.env.CANVAS_LICENSE_DEV_BYPASS)
 exact()
 step('host',process.execPath,['scripts/qa-d6-smoke.cjs','host'],host)
 step('catalog',process.execPath,['scripts/qa-d6-smoke.cjs','catalog'],catalog)
 step('renderer-cas',process.execPath,['scripts/acceptance/agent-flow-plan-renderer-cas.cjs',pin.commit],cas)
 step('native-independent-cli-mcp',process.execPath,['scripts/qa-d6-smoke.cjs','wire'],wire)
 // QA production renderer build with no credentials, network remains blocked.
 const npm=path.join(path.dirname(process.execPath),'node_modules','npm','bin','npm-cli.js')
 assert(fs.existsSync(npm),'dedicated installed node toolchain required')
 step('qa-build',process.execPath,[npm,'run','build:qa'],[],600000,{CANVAS_OWNER:'1'})
 // Independent real browser fixture on product CSS; retain failure, then continue the
 // original native GUI assertions. A browser failure can never yield a passing verdict.
 let layoutFailure,pointerFailure
 try {
  step('real-browser-preview-drawer-layout',process.execPath,['scripts/acceptance/agent-flow-preview-drawer-layout.cjs'],[
   'PASS: analytic source CSS geometry, 12 open/closed drawer cases',
   'PASS: real browser source CSS fixture, 12 drawer cases, original single cancel click reachable'
  ])
 } catch(error) { layoutFailure=error }
 // Unlike the CSS fixture, execute the actual mounted CanvasEditor event
 // handler. Record the fixed four viewport cases even on failure, still run native.
 try {
  step('real-renderer-preview-pointer',process.execPath,['scripts/qa-d6-native-diagnostic/pointer-gate.cjs'],[
   'PASS: actual CanvasEditor preview owns its pointer gesture with and without the drawer; one discard and no confirmation'
  ],300000)
 } catch(error) { pointerFailure=error }
 const shots=path.join(isolated,'native-d6-screens')
 step('native-gui-preview-revise-cancel',process.execPath,['scripts/qa-d6-native-diagnostic/startup-probe-entry.cjs','gui'],gui,240000,{D6_EVIDENCE_DIR:shots,CANVAS_OWNER:'1'})
 const expected=['01-ui-plan.png','02-ui-revised.png']
 assert.deepEqual(fs.readdirSync(shots).sort(),expected)
 record.screenshots=expected.map(name=>{const b=fs.readFileSync(path.join(shots,name));assert(b.length>1024);assert.equal(b.subarray(0,8).toString('hex'),'89504e470d0a1a0a');fs.copyFileSync(path.join(shots,name),path.join(pub,name));return{name,size:b.length,sha256:sha(b)}})
 if(layoutFailure)throw layoutFailure
 if(pointerFailure)throw pointerFailure
 record.status='passed';persist()
} catch {
 // Raw private app logs/error/absolute paths are intentionally not uploaded.
 // This is a real failure, no partial approval is provided.
 record.status='failed';persist();process.exitCode=1
}
