'use strict'
// Run only *inside* the reviewed hosted Windows isolation driver, after its clean source
// and QA build checks. This module has no GitHub transport and changes no product code.
const os = require('node:os'), fs = require('node:fs'), path = require('node:path')
const {spawnSync, execFileSync} = require('node:child_process')
const {createHash} = require('node:crypto')
const BASE='0373625ab69f83e4f5be2d0f43b74e4ebf963977'
const TREE='d566d0e630f0733c7595f989cb72c5149410a5fd'
const PINS={
  'scripts/test-local-agent-access.cjs':'fe54167acafad44aeb3a0194220d25895057c282',
  'scripts/local-agent-qa-guard.cjs':'2ed21e4d099e9bf4585dc83e899a0abf25b53406',
  'src/main/index.ts':'b0fefff75dbd606e595eaf446e19290965acad05'
}
const TAG='LOCAL_AGENT_QA SECOND_OWNER_EXIT '
const REASONS=['active-owner','startup-error','unobserved']
const ERRORS=['SECOND_DESKTOP_OWNER_NOT_REJECTED','SECOND_DESKTOP_OWNER_REJECTION_UNPROVEN','ORIGINAL_DESKTOP_OWNER_CHANGED','ORIGINAL_AGENT_DESCRIPTOR_CHANGED','ORIGINAL_AGENT_OWNER_UNREACHABLE','LOCAL_AGENT_QA_FAILED']
const STAGE='second desktop on same data store rejected before creating a window'
const sha=b=>createHash('sha256').update(b).digest('hex')
const validCode=x=>x===null || Number.isInteger(x)&&x>=-2147483648&&x<=4294967295
const validSig=s=>s===null || typeof s==='string'&&Object.hasOwn(os.constants.signals,s)
function tuple(x){
  if(!x||!validCode(x.code)||!validSig(x.signal)||!REASONS.includes(x.reason))return null
  return {code:x.code,signal:x.signal,reason:x.reason}
}
function readLine(s){
  if(typeof s!=='string')return null
  const lines=s.split(/\r?\n/).filter(l=>l.startsWith(TAG))
  if(lines.length!==1)return null
  const m=/^LOCAL_AGENT_QA SECOND_OWNER_EXIT code=(null|-?(?:0|[1-9]\d{0,9})) signal=(null|SIG[A-Z0-9]+) reason=(active-owner|startup-error|unobserved)$/.exec(lines[0])
  return m?tuple({code:m[1]==='null'?null:Number(m[1]),signal:m[2]==='null'?null:m[2],reason:m[3]}):null
}
function summarize(out,report,exit,signal){
  const a=readLine(out), b=tuple(report?.duplicateDesktop)
  const match=!!a&&!!b&&a.code===b.code&&a.signal===b.signal&&a.reason===b.reason
  const retainedOwnerChecks=Array.isArray(report?.checks)&&report.checks.includes(STAGE)
  const originalPassed=report?.status==='passed'&&exit===0&&signal===null&&!report.cleanupFailed
  const verified=match&&originalPassed&&retainedOwnerChecks&&b.code===1&&b.signal===null&&b.reason==='active-owner'
  return {exit:validCode(exit)?exit:null,signal:validSig(signal)?signal:null,stdoutTuple:a,reportTuple:b,
    tuplesAgree:match,retainedOwnerChecks,originalPassed,verified,failedAtOwner:report?.failedStage==='second-owner',
    error:ERRORS.includes(report?.error)?report.error:(report?.status==='failed'?'OTHER_ORIGINAL_FAILURE':null)}
}
function cleanupUncertain(proc,report){
  return !!proc.error||!report||report.cleanupFailed===true||
    /(?:^|\r?\n)LOCAL_AGENT_QA (?:CLEANUP_UNCONFIRMED|FORCED) stage=/.test(proc.stdout||'')
}
function analyzeRound(publicRoot,isolatedRoot,round,build){
  const must=(ok,code)=>{if(!ok)throw Error(code)}
  const git=(...args)=>execFileSync('git',args,{stdio:['ignore','pipe','pipe'],encoding:'utf8'}).trim()
  const here=fs.realpathSync('.'), iso=fs.realpathSync(isolatedRoot), pub=fs.realpathSync(publicRoot)
  const isolation=JSON.parse(fs.readFileSync(path.join(pub,'isolation.json')))
  must(process.platform==='win32'&&process.env.RUNNER_ENVIRONMENT==='github-hosted'&&process.env.GITHUB_ACTIONS==='true'&&process.env.CANVAS_V2_ISOLATED_RUNNING==='1'&&isolation.status==='active'&&isolation.fixtureOnly===true,'OWNER_WRONG_ENVIRONMENT')
  must(Number.isInteger(round)&&round>=1&&round<=3,'OWNER_ROUND')
  must(build&&Number.isSafeInteger(build.files)&&build.files>=5&&/^[a-f0-9]{64}$/.test(build.digest),'OWNER_BUILD_RECEIPT')
  must(iso!==pub&&iso!==here&&pub!==here,'OWNER_ROOTS')
  function descendant(parent,child){
    const rel=path.relative(parent,child)
    return !!rel&&rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel)
  }
  must(!descendant(iso,pub)&&!descendant(pub,iso),'OWNER_ROOTS_OVERLAP')
  for(const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','CANVAS_DATA_DIR']){
    const s=fs.realpathSync(process.env[key]);must(s===iso||descendant(iso,s),'OWNER_PRIVATE_ROOT')
  }
  const noOverrides=['CANVAS_LOCAL_AGENT_INSTALL_ROOT','CANVAS_AGENT_DESKTOP_BUILD_DIR','ELECTRON_RUN_AS_NODE','CANVAS_LICENSE_DEV_BYPASS','CANVAS_ACCEPTANCE_HUMAN_REVIEW','CANVAS_DISTRIBUTION']
  must(noOverrides.every(k=>!process.env[k]),'OWNER_ENV_OVERRIDE')
  const head=git('rev-parse','HEAD')
  must(isolation.sha===process.env.GITHUB_SHA,'OWNER_ISOLATION_IDENTITY')
  must(git('rev-parse',BASE+'^{tree}')===TREE&&(head===BASE||
    (head===process.env.GITHUB_SHA&&git('show','-s','--format=%P',head)===BASE)),'OWNER_SOURCE_IDENTITY')
  for(const [name,pin] of Object.entries(PINS)){
    must(git('rev-parse','HEAD:'+name)===pin&&git('hash-object','--',name)===pin,'OWNER_SOURCE_PIN')
  }
  must(git('status','--porcelain','-uall')==='','OWNER_TREE_DIRTY')
  const outDir=fs.mkdtempSync(path.join(iso,'owner-diagnostic-'))
  const proc=spawnSync(process.execPath,['scripts/test-local-agent-access.cjs'],{cwd:here,stdio:['ignore','pipe','pipe'],windowsHide:true,encoding:'utf8',maxBuffer:4*1024*1024,timeout:390000,env:{...process.env,CANVAS_QA_OUTPUT_ROOT:outDir,CANVAS_OWNER:'1'}})
  // Never export raw stdout/stderr/report contents. Only the bounded fields below leave temp.
  const file=path.join(outDir,'qa','local-agent-access','vertical-slice','report.json')
  let raw,report;try{raw=fs.readFileSync(file);if(raw.byteLength<=256*1024)report=JSON.parse(raw)}catch{}
  const observed=summarize(proc.stdout,report,proc.status,proc.signal)
  // Preserve original assertions and both tuple sources; stop repeats when child cleanup is not proven.
  observed.unsafeToContinue=cleanupUncertain(proc,report)
  observed.verified=observed.verified&&!observed.unsafeToContinue&&git('status','--porcelain','-uall')===''
  const result={source:BASE,sourceTree:TREE,head,run:process.env.GITHUB_RUN_ID,round,build,receiptSha:raw?sha(raw):null,stdoutSha:sha(proc.stdout||''),stderrSha:sha(proc.stderr||''),...observed}
  fs.writeFileSync(path.join(pub,'owner-diagnostic-'+round+'.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'})
  return result
}
module.exports={readLine,summarize,cleanupUncertain,analyzeRound,BASE,TREE}
