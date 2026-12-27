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
test('V2 routing requires nine actual fixture cases and both wrong-port refusals',()=>{
  const matrix=['dead-three-hop','xor-left','xor-right'].flatMap(s=>['GUI','CLI','MCP'].map(surface=>
    ({scenario:s,surface,excludedCommandCount:0,exit:[{}],reconciled:['CLI','MCP']})))
  const report={status:'pass',model:'fixture',report:{matrix,e7WrongPortCount:2}}
  assert.equal(nativePass('desktop-v2-routing',report),true)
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
