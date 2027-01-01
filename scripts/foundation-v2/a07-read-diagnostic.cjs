/* eslint-disable @typescript-eslint/no-require-imports */
'use strict'
// QA-only reporter. Run the full original test file under native Electron's
// Node ABI, including A-07's original tests/version checks and timeout.
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync, execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const assertion = 'A-07: deliver each successive atomic replacement, then coalesce rapid writes'
const base = 'efbbafde44e855602e1a8f466b1b25739586fce4'
const testFile = 'test/project-state-repair.test.ts'
const originalBlob = 'b38d5841a6a26f8dceececddb9495eea6047eb91'
const diagnosticBlob = 'ade06f1beeacf163d0e7eb57c619d4b947efa610'
const blobId = bytes => createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')
// The first four rounds really execute the original Git blob, not the
// diagnostic wrapper with its flags switched off. The checkout belongs to
// this disposable hosted runner. Only this one source file may differ.
function sourceVariants(head,tree) {
  const git = args => execFileSync('git',args,{maxBuffer:1024*1024,windowsHide:true,stdio:['ignore','pipe','pipe']})
  const gitText = args => git(args).toString('utf8').trimEnd()
  const identity = () => {
    if (gitText(['rev-parse','HEAD'])!==head ||
        gitText(['rev-parse','HEAD^{tree}'])!==tree ||
        gitText(['rev-parse','HEAD^'])!==base) throw Error('SOURCE_IDENTITY_MISMATCH')
  }
  identity()
  if (gitText(['rev-parse',base+':'+testFile])!==originalBlob ||
      gitText(['rev-parse',head+':'+testFile])!==diagnosticBlob) throw Error('TEST_BLOB_MISMATCH')
  const original=git(['cat-file','blob',originalBlob])
  const diagnostic=git(['cat-file','blob',diagnosticBlob])
  if(blobId(original)!==originalBlob || blobId(diagnostic)!==diagnosticBlob) throw Error('TEST_BLOB_MISMATCH')
  const verify = instrumented => {
    identity()
    const wanted=instrumented?diagnostic:original
    const expectedStatus=instrumented?'':' M '+testFile
    const observed=fs.readFileSync(testFile)
    const status=gitText(['status','--porcelain=v1','-uall'])
    if (!observed.equals(wanted) || status!==expectedStatus) throw Error('TEST_SOURCE_OR_WORKTREE_CHANGED')
    return blobId(observed)
  }
  verify(true) // exact, clean diagnostic checkout before any swap
  return {
    verify,
    select(instrumented) {
      fs.writeFileSync(testFile,instrumented?diagnostic:original)
      return verify(instrumented)
    }
  }
}
const limit = 24
const version = x => x === null || (Number.isSafeInteger(x) && x >= 0 && x <= 10)
const traceItem = /^(?:(?:PRIMARY|BACKUP)_(?:STAT_(?:SEEN_KEY|NEW_KEY|NOT_FILE)|READ_OK|(?:STAT|READ)_(?:ENOENT|EBUSY|EACCES|EPERM|EIO|OTHER))|PROMOTED|ROTATED)$/
const trace = xs => Array.isArray(xs) && xs.length <= limit && xs.every(x => typeof x === 'string' && traceItem.test(x))
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join('|') === keys.slice().sort().join('|')
function safeReceipt(x) {
  if (exact(x,['result','lastCommitted']) && x.result === 'PASSED' && x.lastCommitted === 10)
    return { result:'PASSED',lastCommitted:10 }
  const keys = ['result','reason','iteration','expected','observed','lastCommitted','primaryAfter','backupAfter','dbAfter','priorTrace','trace']
  if (!exact(x,keys) || x.result !== 'SAVE_THROW' || !['GRAPH_VERSION_CONFLICT','OTHER'].includes(x.reason) ||
      !Number.isSafeInteger(x.iteration) || x.iteration < 0 || x.iteration > 9 ||
      !['expected','observed','lastCommitted','primaryAfter','backupAfter','dbAfter'].every(k=>version(x[k])) ||
      !trace(x.trace) || !trace(x.priorTrace)) return null
  // No raw keys or user-provided strings ever copied from input.
  return Object.fromEntries(keys.map(k=>[k,x[k]]))
}
function extract(output) {
  const lines = output.split(/\r?\n/).filter(l=>l.startsWith('A07_DIAG '))
  if (lines.length !== 1 || lines[0].length > 4096) return null
  try { return safeReceipt(JSON.parse(lines[0].slice('A07_DIAG '.length))) } catch { return null }
}
function main() {
  const [publicDir,isolated,head,tree] = process.argv.slice(2)
  if (process.platform !== 'win32' || !/^[a-f0-9]{40}$/.test(head) || !/^[a-f0-9]{40}$/.test(tree)) throw Error('QA_ARGUMENTS')
  const summary = { head,tree,sourceParent:base,testFile,originalBlob,diagnosticBlob,assertion,planned:20,observations:[],restored:false }
  const reportPath = path.join(publicDir,'diagnosis.json')
  const write = () => fs.writeFileSync(reportPath,JSON.stringify(summary,null,2))
  const variants=sourceVariants(head,tree)
  write()
  try {
  for(let round=0;round<summary.planned;round++) {
    const diagnostic=round>=4
    const beforeBlob=variants.select(diagnostic)
    const jsonFile=path.join(isolated,'report-'+round+'.json')
    const env={...process.env,CANVAS_A07_DIAG:diagnostic?'1':'0'}
    const run=spawnSync(process.execPath,['scripts/run-vitest.cjs','run','--maxWorkers=1','--minWorkers=1','test/project-state-repair.test.ts','--reporter=default','--reporter=json','--outputFile='+jsonFile],
      {env,encoding:'utf8',maxBuffer:8*1024*1024,timeout:180000,windowsHide:true})
    const afterBlob=variants.verify(diagnostic)
    let test=null, complete=false, allPassed=false
    try {
      const result=JSON.parse(fs.readFileSync(jsonFile,'utf8'))
      const file=result.testResults?.[0]
      const cases=file?.assertionResults
      complete=result.testResults?.length===1 && Array.isArray(cases) && cases.length===17 &&
        result.numTotalTests===17 && cases.every(x=>['passed','failed'].includes(x.status)) &&
        result.numPassedTests+result.numFailedTests===17
      if (complete) {
        allPassed=result.success===true && result.numPassedTests===17 && result.numFailedTests===0 &&
          file.status==='passed' && cases.every(x=>x.status==='passed')
        const hits=cases.filter(x=>x.title===assertion || x.fullName===assertion)
        if (hits.length===1) test=hits[0].status
      }
    } catch { /* fail closed */ }
    const output=(run.stdout||'')+(run.stderr||'')
    const receipt=diagnostic?extract(output):null
    const passed=complete && allPassed && test==='passed' && run.status===0 && (!diagnostic || receipt?.result==='PASSED')
    summary.observations.push({round:round+1,diagnostic,beforeBlob,afterBlob,complete,test,passed,
      exitCode:Number.isSafeInteger(run.status)?run.status:null,
      failure:passed?'NONE':!complete?'TEST_REPORT_MISSING_OR_INCOMPLETE':test==='failed'?'A07_FAILED':'SUITE_OR_DIAGNOSTIC_FAILED',
      rawDecodedSha256:sha(output),receipt})
    write()
    process.stdout.write('A07 round '+(round+1)+' '+(passed?'PASS':'FAIL')+'\n')
  }
  } catch { summary.sourceError='VERIFY_OR_ROUND_FAILED' }
  finally {
    try {
      summary.restored=variants.select(true)===diagnosticBlob
    } catch { summary.restored=false }
  }
  summary.passed=summary.observations.filter(x=>x.passed).length
  summary.failed=summary.planned-summary.passed
  write()
  if(summary.failed || !summary.restored || summary.sourceError)process.exitCode=1
}
if (require.main===module) {
  try { main() } catch { process.stderr.write('A07_DIAGNOSTIC_BLOCKED\n'); process.exitCode=1 }
}
module.exports={safeReceipt,extract,sourceVariants}
