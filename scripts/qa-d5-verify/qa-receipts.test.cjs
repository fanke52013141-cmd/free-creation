'use strict'
const test=require('node:test'),a=require('node:assert/strict'),path=require('node:path'),os=require('node:os'),fs=require('node:fs'),zlib=require('node:zlib')
const {cases,modes,viewports,parseSuite,parseBrowser,verifyScreens}=require('./qa-receipts.cjs')
const root=process.cwd()
function suite(){return {success:true,numTotalTests:12,numPassedTests:12,numFailedTests:0,numPendingTests:0,numTodoTests:0,testResults:[...cases].map(([name,titles])=>({name:path.join(root,name),status:'passed',assertionResults:titles.map(title=>({title,status:'passed',duration:1,failureMessages:[]}))}))}}
function browsers(mode){const count={partial:[2,0,0],recovery:[1,1,0],blocked:[0,0,0],human:[1,0,1]}[mode];return viewports.map(([w,h,z])=>({case:mode,w,h,z,level:'L1 synthetic host only',calls:{paid:0,legacy:0,apply:count[0],recover:count[1],resume:count[2],executed:mode==='blocked'?[]:['prep','board']}}))}
const lines=rows=>rows.map(r=>JSON.stringify(r)).join('\n')
test('accepts exactly three named suites and eleven distinct original assertions plus the independent chain scenario',()=>{a.equal(parseSuite(JSON.stringify(suite()),root).realProtocolSmoke,false)})
for(const [label,f] of Object.entries({
 renamed:s=>s.testResults[0].assertionResults[0].title='not original',
 omitted:s=>s.testResults[0].assertionResults.pop(),duplicated:s=>s.testResults[0].assertionResults[0].title=s.testResults[0].assertionResults[1].title,
 totals:s=>s.numPassedTests=0,skipped:s=>s.numPendingTests=1,todo:s=>s.numTodoTests=1,
 failed:s=>s.testResults[0].assertionResults[0].status='failed',wrongfile:s=>s.testResults[0].name='../wrong.test.ts',
 raised:s=>s.testResults[0].assertionResults[0].failureMessages=['err'],noDuration:s=>delete s.testResults[0].assertionResults[0].duration
}))test('rejects '+label,()=>{const x=suite();f(x);a.throws(()=>parseSuite(JSON.stringify(x),root))})
test('all four synthetic-host modes require their four exact viewports',()=>{for(const m of modes)a.equal(parseBrowser(lines(browsers(m)),m).viewports,4)})
for(const [label,f] of Object.entries({empty:r=>r.pop(),dup:r=>r[0]=r[1],paid:r=>r[0].calls.paid++,legacy:r=>r[0].calls.legacy++,scope:r=>r[0].case='blocked',unapplied:r=>r[0].calls.apply=0,wrongLayer:r=>r[0].level='native',reordered:r=>r.reverse()}))test('browser rejects '+label,()=>{const r=browsers('human');f(r);a.throws(()=>parseBrowser(lines(r),'human'))})
test('rejects missing screenshot evidence for every mode',()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'d5-evidence-test-'));try{for(const m of modes)a.throws(()=>verifyScreens(dir,m))}finally{fs.rmdirSync(dir)}})
