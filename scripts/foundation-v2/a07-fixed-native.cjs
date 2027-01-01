/* eslint-disable @typescript-eslint/no-require-imports */
'use strict'
const fs=require('node:fs')
const path=require('node:path')
const {spawnSync,execFileSync}=require('node:child_process')
const {createHash}=require('node:crypto')
const source='f99e6ba821926e53773fbd22d9a824a2a26dd963'
const sourceTree='14c1b2f2a81b8051c4bbbf116032cc1eb4743318'
const expected={
  "test/project-save-async.test.ts": [
    "projects.repo saveProjectAsync (non-blocking atomic persistence) enforces exclusive write lock across concurrent saveProjectAsync calls",
    "projects.repo saveProjectAsync (non-blocking atomic persistence) persists snapshots asynchronously, advances graphVersion, rotates .bak, and stays interoperable with sync saveProject",
    "projects.repo saveProjectAsync (non-blocking atomic persistence) recovers from corrupt primary project.json via verified .bak on async save",
    "projects.repo saveProjectAsync (non-blocking atomic persistence) rejects stale expectedGraphVersion with GraphVersionConflictError without modifying disk"
  ],
  "test/project-save-storage-failure.test.ts": [
    "R09 last verified project snapshot under repeated storage failures REC-04 rolls back graph persistence when SQLite reports read-only",
    "R09 last verified project snapshot under repeated storage failures REC-04 rolls back workspace persistence when SQLite reports read-only",
    "R09 last verified project snapshot under repeated storage failures flushes and closes the complete pending snapshot before replacing a healthy main",
    "R09 last verified project snapshot under repeated storage failures keeps the complete promoted file if the backup vanishes before database rollback",
    "R09 last verified project snapshot under repeated storage failures preserves the verified backup when both database update and rollback fail",
    "R09 last verified project snapshot under repeated storage failures refuses graph writes when no verified snapshot exists",
    "R09 last verified project snapshot under repeated storage failures refuses workspace writes when no verified snapshot exists",
    "R09 last verified project snapshot under repeated storage failures retains the valid backup for graph saves when corrupt main is followed by failed promotion",
    "R09 last verified project snapshot under repeated storage failures retains the valid backup for workspace saves when corrupt main is followed by failed promotion",
    "R09 last verified project snapshot under repeated storage failures rolls back every graph write phase with a healthy main",
    "R09 last verified project snapshot under repeated storage failures rolls back every workspace write phase with a healthy main",
    "R09 last verified project snapshot under repeated storage failures uses the verified backup when the main parses but is not a project: []",
    "R09 last verified project snapshot under repeated storage failures uses the verified backup when the main parses but is not a project: null",
    "R09 last verified project snapshot under repeated storage failures uses the verified backup when the main parses but is not a project: {\"meta\":null}",
    "R09 last verified project snapshot under repeated storage failures uses the verified backup when the main parses but is not a project: {\"meta\":{\"graphVersion\":-1}}",
    "R09 last verified project snapshot under repeated storage failures uses the verified backup when the main parses but is not a project: {}"
  ],
  "test/project-state-repair.test.ts": [
    "A-06/A-21: verify project identity and emit precisely one event per successful transition",
    "A-07: deliver each successive atomic replacement, then coalesce rapid writes",
    "A-08: late A save cannot suppress the first B update or an A→B→A reopen",
    "A-09: IPC refuses deletion during a save, during external work and for a recovery copy",
    "A-10: rollback deletion together with its file tree and preserve the adjacent project on retry",
    "A-11: a committed marker is not mistaken for a rollback after reopening",
    "A-11: two projects recover both verified snapshots after finalize fails",
    "A-11: two projects recover both verified snapshots after rollback fails",
    "A-11: two projects recover both verified snapshots after second-write fails",
    "A-12: a legacy v1 copy lacking workspaceProfile is verified and applied once",
    "A-12: retain the main file and recovery copy on bad-node failure",
    "A-12: retain the main file and recovery copy on bad-snapshot failure",
    "A-12: retain the main file and recovery copy on identity failure",
    "A-12: retain the main file and recovery copy on missing failure",
    "A-12: retain the main file and recovery copy on readback failure",
    "A-12: retain the main file and recovery copy on truncated failure",
    "A-12: retain the main file and recovery copy on version failure"
  ],
  "test/project-write-authority.test.ts": [
    "async: a file which exists but cannot be read must not authorize its backup",
    "async: a genuinely missing primary retains documented verified backup recovery",
    "async: a primary reappearing after backup selection keeps all bytes and index",
    "async: a single negative stat on an existing primary must not authorize its backup",
    "async: conflict, then reload and retry use the newer disk revision and contents",
    "async: equal-stat real atomic replacement honors latest version and preserves its new payload",
    "async: failure to update index during missing-primary restoration keeps the original recovery source",
    "async: if recovery crashes between link and cleanup, a later save cannot truncate the current file through its staging name",
    "async: index failure after exclusive publication preserves a newer independently replaced primary",
    "async: one temporary primary read failure resolves current revision, not previous backup",
    "async: one temporary primary stat failure resolves current revision, not previous backup",
    "async: persistent primary read failure denies stale request without touching files/index",
    "async: persistent primary stat failure denies stale request without touching files/index",
    "async: repeatedly false negative stat cannot overwrite an existing readable primary",
    "async: stale revision cannot overwrite newer primary with the same stat triple",
    "async: unavailable no-replace primitive never falls back to overwriting via rename",
    "destructive preflight checks the real current primary even when its metadata triple repeats",
    "destructive preflight never promotes a backup as the latest primary",
    "destructive preflight still returns null on unreadable primary even with a warmed cache and a valid backup",
    "sync: a file which exists but cannot be read must not authorize its backup",
    "sync: a genuinely missing primary retains documented verified backup recovery",
    "sync: a primary reappearing after backup selection keeps all bytes and index",
    "sync: a single negative stat on an existing primary must not authorize its backup",
    "sync: conflict, then reload and retry use the newer disk revision and contents",
    "sync: equal-stat real atomic replacement honors latest version and preserves its new payload",
    "sync: failure to update index during missing-primary restoration keeps the original recovery source",
    "sync: if recovery crashes between link and cleanup, a later save cannot truncate the current file through its staging name",
    "sync: index failure after exclusive publication preserves a newer independently replaced primary",
    "sync: one temporary primary read failure resolves current revision, not previous backup",
    "sync: one temporary primary stat failure resolves current revision, not previous backup",
    "sync: persistent primary read failure denies stale request without touching files/index",
    "sync: persistent primary stat failure denies stale request without touching files/index",
    "sync: repeatedly false negative stat cannot overwrite an existing readable primary",
    "sync: stale revision cannot overwrite newer primary with the same stat triple",
    "sync: unavailable no-replace primitive never falls back to overwriting via rename"
  ]
}
const files=Object.keys(expected)
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const manifestSha256=sha(JSON.stringify(expected))
function validSource() {
  const git=args=>execFileSync('git',args,{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']}).trim()
  return git(['rev-parse','HEAD'])===source && git(['rev-parse','HEAD^{tree}'])===sourceTree &&
    git(['status','--porcelain','-uall'])===''
}
function assess(report,root) {
  const rows=[]
  const seen=new Set()
  const suites=report?.testResults
  let valid=Array.isArray(suites) && suites.length===files.length
  if(!Array.isArray(suites)) return {valid:false,rows}
  for(const suite of suites) {
    if(typeof suite?.name!=='string') { valid=false; continue }
    const file=path.relative(root,path.resolve(root,suite.name)).replaceAll('\\','/')
    const names=expected[file]
    if(!Array.isArray(names) || seen.has(file)) { valid=false; continue }
    seen.add(file)
    if(!Array.isArray(suite.assertionResults) || suite.assertionResults.length!==names.length) valid=false
    const matches=new Map()
    for(const a of Array.isArray(suite.assertionResults)?suite.assertionResults:[]) {
      if(!a || !names.includes(a.fullName) || matches.has(a.fullName)) { valid=false; continue }
      const status=a.status==='passed' || a.status==='failed' ? a.status:'not-executed'
      matches.set(a.fullName,status)
      if(status!=='passed' || !Array.isArray(a.failureMessages) || a.failureMessages.length!==0 ||
        !Number.isFinite(a.duration) || a.duration<0) valid=false
    }
    if(suite.status!=='passed' || matches.size!==names.length) valid=false
    rows.push({file,assertions:names.map(name=>({name,status:matches.get(name)??'missing'}))})
  }
  const count=rows.flatMap(r=>r.assertions)
  valid=valid && seen.size===files.length && count.length===72 && count.every(r=>r.status==='passed') &&
    report.success===true && report.numTotalTests===72 && report.numPassedTests===72 &&
    ['numFailedTests','numPendingTests','numTodoTests'].every(k=>report[k]===0)
  return {valid,rows}
}
function main() {
  const [publicDir,isolated,qaHead,qaTree,productHead,productTree]=process.argv.slice(2)
  if(process.platform!=='win32' || !/^[a-f0-9]{40}$/.test(qaHead) || !/^[a-f0-9]{40}$/.test(qaTree) ||
      productHead!==source || productTree!==sourceTree) throw Error('QA_ARGUMENTS')
  if(!validSource())throw Error('SOURCE_MISMATCH')
  const summary={qaHead,qaTree,productHead,productTree,runnerSha256:sha(fs.readFileSync(__filename)),manifestSha256,expectedFiles:files.length,expectedTests:72,sourceBefore:true,sourceAfter:false,status:'blocked'}
  const out=path.join(publicDir,'focus.json')
  const write=()=>fs.writeFileSync(out,JSON.stringify(summary,null,2))
  write()
  const reportFile=path.join(isolated,'result.json')
  const args=['scripts/run-vitest.cjs','run','--maxWorkers=1','--minWorkers=1',...files,'--reporter=default','--reporter=json','--outputFile='+reportFile]
  const run=spawnSync(process.execPath,args,{env:process.env,encoding:'utf8',maxBuffer:16*1024*1024,timeout:300000,windowsHide:true})
  summary.exitCode=Number.isSafeInteger(run.status)?run.status:null
  summary.rawDecodedSha256=sha((run.stdout||'')+(run.stderr||''))
  try{summary.sourceAfter=validSource()}catch{summary.sourceAfter=false}
  let result={valid:false,rows:[]}
  try{
    const reportBytes=fs.readFileSync(reportFile)
    summary.reportSha256=sha(reportBytes)
    result=assess(JSON.parse(reportBytes.toString('utf8')),process.cwd())
  }catch{/* fail closed */}
  summary.rows=result.rows
  summary.passedTests=result.rows.flatMap(r=>r.assertions).filter(r=>r.status==='passed').length
  summary.status=result.valid && summary.sourceAfter && run.status===0?'passed':'failed'
  write()
  process.stdout.write('A07 fixed focused '+summary.status+' '+summary.passedTests+'/72\n')
  if(summary.status!=='passed')process.exitCode=1
}
if(require.main===module){try{main()}catch{process.stderr.write('A07_FIXED_FOCUSED_BLOCKED\n');process.exitCode=1}}
module.exports={assess,validSource,expected,manifestSha256}
