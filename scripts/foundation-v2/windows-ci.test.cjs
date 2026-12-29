/* eslint-disable @typescript-eslint/no-require-imports */
'use strict'
// Driver controls only: positive and negative structural evidence cases.
// No native application, network, fixture approval or business result is asserted.
const assert = require('node:assert/strict')
const { test } = require('node:test')
const path = require('node:path')
const { loadManifest, assessTests, assessNode24Tap, assessFull, nativePass, sanitizeObject } = require('./windows-ci.cjs')
const files=['test/a.test.ts','test/b.test.ts']
const root=process.cwd()
function good() {
  return { success:true, numTotalTests:2, numPassedTests:2, numPendingTests:0, numTodoTests:0, numFailedTests:0,
    testResults:files.map(name=>({name:path.join(root,name),status:'passed',
      assertionResults:[{fullName:name+' actual-test',status:'passed'}]})) }
}
test('derived pinned scope contains all 57+11 and 82/418 identifiers',()=>{
  const d=loadManifest()
  assert.equal(d.primary.length+d.supplement.length,68)
  assert.equal(d.caseKeys.length,418)
  assert.equal(d.mappedEvidenceFiles.length,d.mappedEvidenceFileCount)
  assert.equal(d.mappedEvidenceFileCount,new Set(d.mappedEvidenceFiles).size)
  assert.ok(d.mappedEvidenceFiles.includes('test/daily-gate-plan.test.ts'))
  assert.deepEqual(d.repairCoverage, [
    "test/agent-flow-minimum-input-acceptance.test.ts",
    "test/scoped-flow-graph-contract.test.ts",
    "test/host-effective-input-plan.test.ts",
    "test/node-scrollbars.test.ts",
    "test/synthetic-capability-review-boundary.test.ts",
    "test/af-p4b2-controlled-host-independent.test.ts",
    "test/af-p4b3a-real-mcp-runtime-independent.test.ts",
    "test/flow-professional-contract.test.ts"
  ])
})
test('accepts exact test report only',()=>assert.equal(assessTests(good(),files,root).valid,true))
for(const [label, mutate] of [
  ['missing file',r=>r.testResults.pop()],
  ['substituted file',r=>{r.testResults[1].name=path.join(root,'test/else.test.ts')}],
  ['duplicate file',r=>{r.testResults[1]=r.testResults[0]}],
  ['skipped assertion',r=>{r.testResults[1].assertionResults[0].status='pending'}],
  ['empty assertion list',r=>{r.testResults[1].assertionResults=[]}],
  ['false counts',r=>{r.numTotalTests=3}],
  ['suite failure',r=>{r.testResults[0].status='failed'}]
])test('rejects '+label,()=>{const r=good();mutate(r);assert.equal(assessTests(r,files,root).valid,false)})
test('full gate needs exact plan, both build editions and zero exits',()=>{
  const status={status:'passed',exitCode:0,finishedAt:'fixture'}
  const wanted=['test','build:qa','build:production']
  const summary={qaEdition:'personal',productionEdition:'default',planned:3,
    results:wanted.map(script=>({script,status:'passed',code:0}))}
  assert.equal(assessFull(status,summary,wanted),true)
  assert.equal(assessFull(status,{...summary,results:summary.results.slice(1)},wanted),false)
  assert.equal(assessFull(status,{...summary,productionEdition:'personal'},wanted),false)
  assert.equal(assessFull(status,{...summary,results:[...summary.results].reverse()},wanted),false)
  assert.equal(assessFull(status,{...summary,results:[{...summary.results[0],code:1},...summary.results.slice(1)]},wanted),false)
})
test('native synthetic receipt is not granted human-approval status',()=>{
  const fixture={ok:true,runs:{cli:{},mcp:{}},checks:['fixture'],humanDecisionEvidence:'synthetic-fixture-only'}
  assert.equal(nativePass('desktop-adoption',fixture),true)
  assert.equal(nativePass('desktop-adoption',{...fixture,humanDecisionEvidence:'manual-desktop-pending'}),false)
  assert.equal(nativePass('desktop-adoption',{...fixture,runs:{cli:{}}}),false)
  assert.equal(nativePass('desktop-composite',{status:'passed',scenarios:[]}),false)
})
test('structured public export scrubs secret fields and ambient path strings',()=>{
  const result=sanitizeObject({headers:{Authorization:'fixture'},token:'synthetic',request:{apiKey:'fixture'},detail:'Bearer fake-fixture-token',
    error:'look at /fixture/home/graph',checks:['normal fixture']},['/fixture/home'])
  assert.deepEqual(result,{headers:'[redacted]',token:'[redacted]',request:{apiKey:'[redacted]'},detail:'[redacted]',
    error:'look at [qa-root]/graph',checks:['normal fixture']})
})
test('V2 routing requires fifteen actual fixture cases and both completion orders and both wrong-port refusals',()=>{
  const matrix=['dead-three-hop','xor-left','xor-right','parallel-forward','parallel-reverse'].flatMap(s=>['GUI','CLI','MCP'].map(surface=>
    ({scenario:s,surface,excludedCommandCount:0,exit:[{}],reconciled:['CLI','MCP'],
      ...(s.startsWith('parallel-')?{firstCommittedBeforeSecond:true,toolCommandCounts:[1,1],declaredOrder:['left','right'],
        observedFirst:s==='parallel-forward'?'left':'right',observedSecond:s==='parallel-forward'?'right':'left',
        exit:[{versionId:'a'},{versionId:'b'}]}:{})})))
  const report={status:'pass',model:'fixture',report:{matrix,e7WrongPortCount:2}}
  assert.equal(nativePass('desktop-v2-routing',report),true)
  for (const changed of [{firstCommittedBeforeSecond:false},{exit:[{versionId:'a'},{versionId:'a'}]},{toolCommandCounts:[1,2]},{observedFirst:'left',observedSecond:'right'}]) {
    const corrupt=matrix.map(x=>x.scenario==='parallel-reverse'?{...x,...changed}:x)
    assert.equal(nativePass('desktop-v2-routing',{...report,report:{...report.report,matrix:corrupt}}),false)
  }
  assert.equal(nativePass('desktop-v2-routing',{...report,model:'real'}),false)
  assert.equal(nativePass('desktop-v2-routing',{...report,report:{...report.report,matrix:matrix.slice(1)}}),false)
  assert.equal(nativePass('desktop-v2-routing',{...report,report:{...report.report,e7WrongPortCount:1}}),false)
})

// Synthetic TAP shape controls do not count as real provider or retry tests.
test('standalone retry TAP requires all 27 unskipped exact ordinal assertions',()=>{
  const original=Array.from({length:27},(_,i)=>'ok '+(i+1)+' - synthetic control').join('\n')+
    '\n1..27\n# tests 27\n# suites 0\n# pass 27\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'
  assert.equal(assessNode24Tap(original).valid,true)
  assert.equal(assessNode24Tap(original.replaceAll('\n','\r\n')).valid,true)
  for(const corrupt of [original.replace('ok 10 - synthetic control','ok 10 - synthetic control # SKIP'),
    original.replace('ok 10 - synthetic control','not ok 10 - synthetic control'), original.replace('ok 10 - synthetic control','ok 9 - synthetic control'),
    original.replace('# pass 27','# pass 26'), original.replace('# skipped 0','# skipped 1'),
    original+'# tests 27\n', original.replace('1..27','1..26')]) assert.equal(assessNode24Tap(corrupt).valid,false)
})

const fs=require('node:fs'),os=require('node:os'),cp=require('node:child_process')
const diag=require('./full-diagnostics.cjs')
function repo(t){
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'fc-qa-receipt-'))
  t.after(()=>fs.rmSync(temp,{force:true,recursive:true}))
  const cwd=path.join(temp,'repo'), evidence=path.join(temp,'raw')
  fs.mkdirSync(cwd);fs.mkdirSync(evidence)
  const git=(...args)=>cp.execFileSync('git',args,{cwd,encoding:'utf8',windowsHide:true}).trim()
  git('init','-q')
  const put=(p,text)=>{const loc=path.join(cwd,p);fs.mkdirSync(path.dirname(loc),{recursive:true});fs.writeFileSync(loc,text)}
  put('docs/local-agent-access/evidence/INDEX.md','# prior\n')
  put('qa/local-agent-access/fixture/report.json','{"checks":[{"ok":true}]}')
  git('add','.');git('-c','user.name=Fixture','-c','user.email=qa@example.invalid','commit','-qm','fixture')
  const head=git('rev-parse','HEAD'),files=diag.sourceFiles(cwd,head)
  return {cwd,evidence,git,put,head,files}
}
test('actual QA archive writes private receipt and index, leaves clean checkout; source changes are not ignored',t=>{
  const {cwd,evidence,put,head,files}=repo(t)
  const run=cp.spawnSync(process.execPath,[require.resolve('../archive-acceptance-evidence.cjs')],{cwd,env:{...process.env,CANVAS_QA_OUTPUT_ROOT:evidence},windowsHide:true})
  assert.equal(run.status,0)
  const outputs=fs.readdirSync(path.join(evidence,'docs/local-agent-access/evidence'))
  assert.equal(outputs.length,2)
  assert.equal(fs.readFileSync(path.join(evidence,'docs/local-agent-access/evidence',outputs.find(x=>x.endsWith('.json'))),'utf8'),'{"checks":[{"ok":true}]}')
  assert.equal(diag.workState(cwd,head,files).matches,true)
  put('docs/local-agent-access/evidence/INDEX.md','edited')
  put('private-user-name.txt','fixture')
  const dirty=diag.workState(cwd,head,files)
  assert.equal(dirty.matches,false)
  assert.equal(dirty.changed[0].path,'docs/local-agent-access/evidence/INDEX.md')
  assert.match(dirty.changed[1].pathSha256,/^[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(dirty).includes('private-user'))
})
test('full suite report publishes source-named failures and locations but not dynamic inputs, error messages or arbitrary filenames',()=>{
  const files=new Set(['test/probe.test.ts','scripts/probe.cjs'])
  const a={title:'visible static title',fullName:'group visible static title',ancestorTitles:['group'],status:'failed',failureMessages:['token=NEVER_PUBLIC\n at /secret/work/scripts/probe.cjs:7:4']}
  const base={name:path.resolve('test/probe.test.ts'),status:'failed',message:'private',assertionResults:[a,{...a,title:'NEVER_PUBLIC',fullName:'group NEVER_PUBLIC'}]}
  const result=diag.failedTests({numFailedTests:2,testResults:[base]},process.cwd(),files,()=>"describe('group',()=>it('visible static title',fn))")
  assert.equal(result.failureCountMatches,true)
  assert.equal(result.failedSuites[0].assertions[0].name,'group > visible static title')
  assert.deepEqual(result.failedSuites[0].assertions[0].locations,[{path:'scripts/probe.cjs',line:7,column:4}])
  assert.equal(result.failedSuites[0].assertions[1].name,'group')
  assert.ok(!JSON.stringify(result).includes('NEVER_PUBLIC'))
  assert.equal(diag.failedTests({numFailedTests:3,testResults:[base]},process.cwd(),files,()=>'').failureCountMatches,false)
  assert.deepEqual(diag.uiResults([{script:'probe.cjs',attempts:[1,1],passed:false}],files),[{script:{path:'scripts/probe.cjs'},attempts:[1,1],passed:false}])
  assert.deepEqual(diag.stepErrors('timeout: RV_ELECTRON_TIMEOUT token=NEVER_PUBLIC',files).codes,['RV_ELECTRON_TIMEOUT'])
})
test('actual full driver blocks remaining independent steps at first dirty checkout, even if the child exited zero',t=>{
  const {cwd,evidence,head}=repo(t)
  const manager=path.join(evidence,'synthetic-manager.cjs')
  fs.writeFileSync(manager,"require('fs').appendFileSync('docs/local-agent-access/evidence/INDEX.md','changed')")
  const env={...process.env,npm_execpath:manager,GITHUB_SHA:head,CANVAS_V2_CAPTURE_FULL:'1',CANVAS_OWNER:'1',CANVAS_QA_OUTPUT_ROOT:evidence}
  Object.keys(env).filter(k=>k.toLowerCase()==='npm_execpath'&&k!=='npm_execpath').forEach(k=>delete env[k])
  const run=cp.spawnSync(process.execPath,[require.resolve('../verification-plan.cjs')],{cwd,env,windowsHide:true,encoding:'utf8'})
  assert.equal(run.status,1)
  const report=JSON.parse(fs.readFileSync(path.join(evidence,'checks.json'),'utf8'))
  assert.equal(report.results.length,require('../verification-plan.cjs').steps.length)
  const [first,...remaining]=report.results
  assert.equal(first.status,'failed')
  assert.equal(first.transportEvidence.childExit,0)
  assert.equal(first.transportEvidence.after.changed[0].path,'docs/local-agent-access/evidence/INDEX.md')
  assert.ok(remaining.every(s=>s.status==='blocked'&&s.transportEvidence.attempted===false))
})
test('desktop phase evidence distinguishes missing reopen from actual error and never exports raw errors',t=>{
  const {evidence,files}=repo(t)
  const d=path.join(evidence,'qa/agent-multi-reference-20261016/desktop')
  fs.mkdirSync(d,{recursive:true})
  fs.writeFileSync(path.join(d,'execute-report.json'),JSON.stringify({status:'failed',report:{code:'AGENT_REOPEN_MEDIA_IMPORTED_DECODE_FAILED',testFailureStack:'private-media-name'}}))
  const records=diag.nativeSteps('test:agent-flow-video-multi-reference',evidence,files)
  assert.equal(records[0].present,true)
  assert.equal(records[0].code,'AGENT_REOPEN_MEDIA_IMPORTED_DECODE_FAILED')
  assert.deepEqual(records[1],{phase:'reopen',present:false})
  assert.ok(!JSON.stringify(records).includes('private-media-name'))
})
test('isolated fast acceptance archives only the two current producers and rejects a stale-only sibling',t=>{
  const {cwd,evidence,put}=repo(t)
  put('out/main/local-agent.js','// synthetic binary marker')
  for(const name of ['archive-acceptance-evidence.cjs','qa-output.cjs'])put('scripts/'+name,fs.readFileSync(require.resolve('../'+name),'utf8'))
  const stub=(name)=>"const fs=require('fs'),path=require('path'),dir=path.join(process.env.CANVAS_ACCEPTANCE_BATCH_ROOT,'"+name+"');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'report.json'),JSON.stringify({checks:[{ok:true}],source:'CURRENT_FIXTURE'}))"
  put('scripts/mcp-acceptance.cjs',stub('mcp-acceptance'))
  put('scripts/mcp-acceptance-optimizations.cjs',stub('optimizations-abc'))
  const invoke=()=>cp.spawnSync(process.execPath,[require.resolve('../verify-acceptance.cjs'),'--fast'],{cwd,env:{...process.env,CANVAS_QA_OUTPUT_ROOT:evidence},windowsHide:true,encoding:'utf8'})
  const green=invoke()
  assert.equal(green.status,0,green.stderr)
  const batches=path.join(evidence,'acceptance-batches')
  const first=fs.readdirSync(batches)[0]
  const archive=path.join(batches,first,'archive')
  const reports=fs.readdirSync(archive).filter(p=>p.endsWith('.json'))
  assert.equal(reports.length,2)
  assert.ok(reports.every(p=>fs.readFileSync(path.join(archive,p),'utf8').includes('CURRENT_FIXTURE')))
  put('scripts/mcp-acceptance-optimizations.cjs','// no new result despite exit zero')
  put('qa/local-agent-access/optimizations-abc/report.json','{"source":"STALE_FIXTURE"}')
  const red=invoke()
  assert.equal(red.status,1)
  assert.match(red.stderr,/ACCEPTANCE_CURRENT_BATCH_REPORT_MISSING: optimizations/)
  assert.equal(fs.readdirSync(batches).length,2)
  const second=path.join(batches,fs.readdirSync(batches).find(s=>s!==first),'archive')
  assert.equal(fs.readdirSync(second).filter(s=>s.endsWith('.json')).length,1)
  assert.ok(fs.readdirSync(second).every(p=>!fs.readFileSync(path.join(second,p),'utf8').includes('STALE_FIXTURE')))
})

// Native graph driver readback controls also run when CI calls this file directly.
require('./end-to-end-native.test.cjs')

require("./e6-extra-native-verifier.test.cjs")
test('two previously silent red gates export only source-bound check/stage or compiled numeric coordinates',t=>{
  const {evidence}=repo(t),fs=require('node:fs'),diag=require('./full-diagnostics.cjs')
  const save=(sub,data)=>{const f=path.join(evidence,'qa',sub);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,JSON.stringify(data))}
  save('local-agent-access/vertical-slice/report.json',{status:'failed',failedStage:'first-window',error:'CLI_CREATE_FAILED',privateData:'secret-body'})
  const access=diag.nativeSteps('test:local-agent-access',evidence,new Set())
  assert.equal(access[0].stage,'first-window')
  assert.equal(access[0].code,'CLI_CREATE_FAILED')
  save('local-agent-access/vertical-slice/report.json',{status:'failed',failedStage:'secret-stage',error:'secret-message'})
  const safe=diag.nativeSteps('test:local-agent-access',evidence,new Set())
  assert.equal(safe[0].stage,null);assert.equal(safe[0].code,null)
  save('agent-video-20261015/desktop/reopen-report.json',{status:'failed',report:{stage:'reopen',testFailureStack:'Error secret-body\n at example (C:/secret-user/tmp/agent-flow-desktop.js:647:16)'}})
  const video=diag.nativeSteps('test:agent-flow-video',evidence,new Set())
  assert.deepEqual(video[0],{phase:'execute',present:false});assert.equal(video[1].stage,'reopen')
  assert.deepEqual(video[1].compiledLocations,[[647,16]])
  assert.ok(!JSON.stringify([safe,access,video]).includes('secret'))
})
