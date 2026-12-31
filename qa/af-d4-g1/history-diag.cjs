'use strict'
// Diagnostic only, not G1. Run the unchanged original spec, retaining exact failures.
// Public receipt is a positive allowlist. No raw messages, caller IDs, paths,
// input, prompts, content, HTTP, grant material, SQLite or screenshots leave the runner.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {createHash} = require('node:crypto')
const {spawnSync,execFileSync} = require('node:child_process')
const original = '83a183d2adcbb6792207e88ca625903247689274'
const tree = '544c87b749ac663df5d22233200743bb9f37f128'
const spec = 'test/d45-private-adoption.test.ts'
const fixtures = [spec,'test/helpers/flow-revision-entry-evidence.ts','test/helpers/flow-revision-history-entry-evidence.ts']
const hashes = ['c44ec1398028ae844c1bd41027119affcdf762ceb879d94cca38934210be6636','1c1179536295f4a2449fda5692dab8549fa474573cb7ca1081a5b9b213fc28f1','a12e3caeabfbc7546f88d8edc1cf551d6afb63f101ddd8415d0a851d7e9cfe10']
const cases = ['A','afterA','afterB','afterProjection','race','history','current_gate','json_contract']
const label = 'D4 synthetic real SQLite/SDK role revision and '
const codes = ['WORKSPACE_FORBIDDEN','WORKSPACE_NOT_FOUND','WORKSPACE_REVISION_CONFLICT','INVALID_INPUT','STORAGE_UNAVAILABLE','REVISION_CONFLICT','IDEMPOTENCY_CONFLICT','RESOURCE_BUSY','FLOW_STAGE_REVISION_PROJECTION_PENDING','SQLITE_BUSY','SQLITE_CONSTRAINT','SQLITE_READONLY','SQLITE_CANTOPEN','EACCES','EPERM','ETIMEDOUT']
const states = ['completed','failed','previewed','projected','decision_saved','cancelled','unchanged']
const sha = data=>createHash('sha256').update(data).digest('hex')
const git = (...a)=>execFileSync('git',a,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
const esc = s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
function project(a,cut){
  const status = ['passed','failed','pending','skipped','todo'].includes(a.status)?a.status:'unrecognized'
  const durationMs = Number.isFinite(a.duration)&&a.duration>=0?Math.min(86400000,Math.round(a.duration)):null
  const messages = (Array.isArray(a.failureMessages)?a.failureMessages:[]).filter(s=>typeof s==='string')
  const raw = messages.map(s=>s.slice(0,150000)).join('\n').replace(/\x1b\[[0-9;]*m/g,'').replaceAll('\\','/')
  const frames=[]
  for(const file of fixtures){
    for(const hit of raw.matchAll(new RegExp('(?:^|[(/\\s])'+esc(file)+':([0-9]{1,5}):([0-9]{1,5})(?=[)\\s]|$)','gm'))){
      const frame={file,line:Number(hit[1]),column:Number(hit[2])}
      if(frame.line>=1&&frame.line<=20000&&frame.column>=1&&frame.column<=20000&&frames.length<8&&!frames.some(f=>f.file===file&&f.line===frame.line&&f.column===frame.column))frames.push(frame)
    }
  }
  const kind=status!=='failed'?null:/test timed out|timeout of [0-9]+ms exceeded/i.test(raw)?'test_timeout':/assertionerror|expected .* to /i.test(raw)?'assertion':/sqlite/i.test(raw)?'database':/typeerror/i.test(raw)?'type_error':'other'
  const found=codes.filter(c=>new RegExp('\\b'+c+'\\b').test(raw))
  const diff={received:[],expected:[]}
  for(const line of raw.split('\n')){
    const m=/^\s*([+-])\s*(?:"?(?:status|state|code)"?\s*:\s*)?["']([a-zA-Z_]+)["'],?\s*$/.exec(line)
    if(!m||![...codes,...states].includes(m[2]))continue
    const lane=m[1]==='+'?diff.received:diff.expected
    if(!lane.includes(m[2]))lane.push(m[2])
  }
  return {case:cut,status,durationMs,kind,codes:found,comparison:diff,frames}
}
function selfTest(){
  const secret='PRIVATE-DIAGNOSTIC-CANARY-NEVER-EXPORT'
  const r=project({status:'failed',duration:19.6,failureMessages:[`AssertionError: ${secret}\n-   "code": "WORKSPACE_FORBIDDEN",\n+   "code": "INVALID_INPUT",\n at x (D:\\private\\${secret}\\test\\helpers\\flow-revision-history-entry-evidence.ts:121:18)\n at x (/private/${secret}/bad.ts:31:3)\n+   "code": "${secret}",`]},'history')
  assert.equal(JSON.stringify(r).includes(secret),false)
  assert.deepEqual(r.frames,[{file:fixtures[2],line:121,column:18}])
  assert.deepEqual(r.comparison,{received:['INVALID_INPUT'],expected:['WORKSPACE_FORBIDDEN']})
  assert.deepEqual(r.codes,['WORKSPACE_FORBIDDEN','INVALID_INPUT'])
  assert.equal(r.kind,'assertion');assert.equal(r.durationMs,20)
  assert.equal(project({status:'failed',failureMessages:['Test timed out in 45000ms.']},'A').kind,'test_timeout')
  assert.equal(project({status:secret,failureMessages:[secret]},'history').status,'unrecognized')
  assert.equal(project({status:'passed',failureMessages:[]},'json_contract').kind,null)
}
function execute(out,isolated,qa){
  selfTest();require('./history-reporter.cjs').selfTest()
  assert.match(qa,/^[0-9a-f]{40}$/)
  assert.equal(process.platform,'win32');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted')
  assert.equal(process.env.CANVAS_V2_ISOLATED_RUNNING,'1');assert.equal(process.env.GITHUB_SHA,original)
  assert.equal(git('rev-parse','HEAD'),original);assert.equal(git('rev-parse','HEAD^{tree}'),tree)
  fixtures.forEach((f,i)=>assert.equal(sha(fs.readFileSync(f)),hashes[i]))
  assert.equal(git('status','--porcelain','--untracked-files=all'),'')
  const structured=path.join(isolated,'safe-structured.jsonl')
  assert.ok(!fs.existsSync(structured));const reporter=path.join(__dirname,'history-reporter.cjs')
  const rawFile=path.join(isolated,'d45-private-vitest.json')
  const logfile=path.join(isolated,'d45-private-vitest.log')
  assert.ok(!fs.existsSync(rawFile))
  const fd=fs.openSync(logfile,'wx')
  let child
  try{child=spawnSync(process.execPath,['scripts/run-vitest.cjs','run','--maxWorkers=1','--minWorkers=1','--reporter=json','--reporter='+reporter,'--outputFile='+rawFile,spec],{stdio:['ignore',fd,fd],windowsHide:true,env:{...process.env,AF_QA_STRUCTURED_OUT:structured}})}finally{fs.closeSync(fd)}
  const receipt={schema:'af-d4-history-diagnostic-v1',original,tree,qa,diagnosticOnly:true,originalG1Acceptance:false,nativeEntryAcceptance:false,humanAcceptance:false,startClean:true,endClean:false,fixtureHashes:hashes,exitCode:Number.isInteger(child.status)?child.status:null,cases:[],valid:false}
  let errno=1
  try{
    const bytes=fs.readFileSync(rawFile);receipt.rawReportSHA256=sha(bytes)
    const r=JSON.parse(bytes)
    assert.equal(r.testResults.length,1);assert.equal(r.numTotalTests,8)
    const s=r.testResults[0];assert.equal(path.resolve(s.name),path.resolve(spec))
    const rows=s.assertionResults;assert.equal(rows.length,8)
    assert.deepEqual(rows.map(a=>a.fullName).sort(),cases.map(c=>label+c).sort())
    receipt.cases=cases.map(c=>project(rows.find(a=>a.fullName===label+c),c))
    const q=fs.readFileSync(structured,'utf8').trim().split(/\r?\n/).map(s=>JSON.parse(s));assert.deepEqual(q.map(x=>x.case).sort(),[...cases].sort());for(const c of receipt.cases){const a=q.find(t=>t.case===c.case);assert.equal(c.status,a.state);c.structured=a.errors}
    assert.ok(receipt.cases.every(c=>c.status!=='failed'||c.structured.length>0))
    assert.ok(receipt.cases.every(c=>c.status==='passed'||c.status==='failed'))
    assert.equal(r.numPendingTests,0);assert.equal(r.numTodoTests,0)
    const fail=receipt.cases.filter(c=>c.status==='failed').length
    assert.equal(r.numFailedTests,fail);assert.equal(r.numPassedTests,8-fail)
    assert.equal(r.success,!fail)
    assert.ok(Number.isInteger(child.status)&&child.status>=0&&child.status<=255);assert.equal(child.status===0,!fail)
    assert.equal(git('status','--porcelain','--untracked-files=all'),'')
    Object.assign(receipt,{valid:true,endClean:true});errno=child.status
  } catch { receipt.diagnosticError='MISSING_OR_INVALID_ORIGINAL_RESULT' }
  fs.writeFileSync(path.join(out,'history-diagnostic.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx'})
  return errno
}
module.exports={project,selfTest,execute}
if(require.main===module){selfTest();console.log('D4 sanitized diagnostic self-check passed.')}
