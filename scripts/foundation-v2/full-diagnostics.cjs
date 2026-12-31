/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
'use strict'
// Generate only source-addressable diagnostics. No log line, arbitrary test
// parameter, screenshot, diff body, absolute path or error payload is public.
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { stripVTControlCharacters } = require('node:util')
const digest = v => createHash('sha256').update(v).digest('hex')
const git = (cwd, ...args) => execFileSync('git', args, {cwd, windowsHide:true, maxBuffer:64*1024*1024})
const entries = b => b.toString().split('\0').filter(Boolean)
const safeSource = p => /^(?:test|scripts|qa|src|packages)\/[\w./-]+\.(?:[cm]?[jt]sx?|mjs)$/.test(p)
function sourceFiles(cwd, head) {
  return new Set(entries(git(cwd,'ls-tree','-rz','--name-only',head)))
}
function nameOf(p, files) {
  return files.has(p) ? { path:p } : { pathSha256:digest(p) }
}
// Disable rename detection so each record has exactly one NUL-delimited path;
// the strict status still includes untracked, staged, deleted and renamed paths.
function workState(cwd, expected, files) {
  const head=git(cwd,'rev-parse','HEAD').toString().trim()
  const tree=git(cwd,'rev-parse','HEAD^{tree}').toString().trim()
  const rows=entries(git(cwd,'status','--porcelain=v1','--no-renames','-uall','-z'))
  const changed=rows.map(r=>({status:r.slice(0,2),...nameOf(r.slice(3),files)}))
  return {head,tree,clean:changed.length===0, matches:head===expected && changed.length===0, changed}
}
function traceLocations(raw, files) {
  const text=stripVTControlCharacters(raw).replaceAll('\\','/')
  const hits=new Map()
  for(const match of text.matchAll(/(?:^|[/(\s])((?:test|scripts|src|packages|qa)\/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?)):(\d+)(?::(\d+))?/gm)){
    if(!files.has(match[1]))continue
    const f={path:match[1],line:Number(match[2]),column:Number(match[3]??0)}
    hits.set(JSON.stringify(f),f)
  }
  return [...hits.values()].slice(0,20)
}
const traceCodes = text => Array.from(new Set(text.match(/\b(?:CAP_ELECTRON_TIMEOUT|RV_ELECTRON_TIMEOUT|E2_ROOT_TIMEOUT|AGENT_REOPEN_MEDIA_IMPORTED_DECODE_FAILED|ASSET_OUTPUT_UNAVAILABLE|FLOW_REVIEW_NOT_READY|FLOW_PUBLICATION_UNCONFIRMED|ERR_ASSERTION|ENOENT|EACCES|EPERM|EBUSY|EADDRINUSE|ETIMEDOUT|SQLITE_BUSY)\b/g)??[]))
function stepErrors(raw, files) {
  return { rawSha256:digest(raw),locations:traceLocations(raw,files),codes:traceCodes(raw) }
}
function sourceTitle(text, source) {
  if(typeof text!=='string'||!text.length||text.length>300||[...text].some(c=>c.charCodeAt(0)<32 || c.charCodeAt(0)===127))return false
  return ["'",'"','`'].some(q=>source.includes(q+text+q))
}
function failedTests(report, root, files, source) {
  const rows=[]
  let failed=0
  for(const s of report.testResults){
    const p=path.relative(root,path.resolve(root,s.name)).replaceAll('\\','/')
    const file=nameOf(p,files)
    if(s.status!=='failed'&&!s.assertionResults.some(a=>a.status==='failed'))continue
    const body=files.has(p)&&safeSource(p)?source(p):''
    const assertions=[]
    for(const [index,a] of s.assertionResults.entries()){
      if(a.status!=='failed')continue
      const parts=[...(Array.isArray(a.ancestorTitles)?a.ancestorTitles:[]),a.title]
      // For data-driven names the full value can include private fixture
      // arguments. Publish only the parts literally present in a committed test.
      const failedText=Array.isArray(a.failureMessages)?a.failureMessages.filter(t=>typeof t==='string').join('\n'):''
      assertions.push({index:index+1, name:parts.filter(t=>sourceTitle(t,body)).join(' > '),
        fullNameSha256:digest(String(a.fullName??'')),...stepErrors(failedText,files)})
      failed++
    }
    rows.push({file,assertions,suiteDiagnostics:stepErrors(typeof s.message==='string'?s.message:'',files)})
  }
  return { reportedFailedTests:report.numFailedTests,observedFailedTests:failed, failureCountMatches:failed===report.numFailedTests,
    failedSuites:rows, rawContentsPublished:false }
}
function uiResults(raw, files) {
  if(!Array.isArray(raw))return null
  return raw.map(r=>({
    script:nameOf('scripts/'+String(r.script),files),
    attempts:Array.isArray(r.attempts)?r.attempts.map(n=>Number.isSafeInteger(n)?n:null):null,
    passed:r.passed===true
  }))
}
const nativeRoots = {
  'test:agent-flow-video':'agent-video-20261015',
  'test:agent-flow-capability-graph':'agent-capability-graph',
  'test:agent-flow-review-graph':'agent-review-graph',
  'test:agent-flow-end-to-end-graph':'agent-end-to-end-graph',
  'test:agent-flow-media-transfer':'agent-audio-media-transfer-20261015',
  'test:agent-flow-video-multi-reference':'agent-multi-reference-20261016'
}
function nativeSteps(script, evidence, files) {
  if(script==='test:local-agent-access') {
    const file=path.join(evidence,'qa','local-agent-access','vertical-slice','report.json')
    if(!fs.existsSync(file))return [{phase:'desktop',present:false}]
    const bytes=fs.readFileSync(file), j=JSON.parse(bytes)
    // Use only exact, source-declared labels. Do not export arbitrary string fields.
    const {isQaStage}=require('../local-agent-qa-guard.cjs')
    const codeSource=fs.readFileSync(path.join(__dirname,'..','test-local-agent-access.cjs'),'utf8')
    const allowedCodes=new Set([...codeSource.matchAll(/,\s*'([A-Z][A-Z0-9_]+)'\)/g)].map(m=>m[1]))
    allowedCodes.add('LOCAL_AGENT_QA_FAILED')
    return [{phase:'desktop',present:true,sha256:digest(bytes),status:['passed','failed'].includes(j.status)?j.status:'unknown',
      stage:isQaStage(j.failedStage)?j.failedStage:null,code:allowedCodes.has(j.error)?j.error:null}]
  }
  const dir=nativeRoots[script]
  if(!dir)return null
  return ['execute','reopen'].map(phase=>{
    const file=path.join(evidence,'qa',dir,'desktop',phase+'-report.json')
    if(!fs.existsSync(file))return {phase,present:false}
    const bytes=fs.readFileSync(file)
    const j=JSON.parse(bytes)
    const status=['pass','passed','failed','fail'].includes(j.status)?j.status:'unknown'
    const raw=String(j.report?.code??'')
    return {phase,present:true,status,sha256:digest(bytes),code:traceCodes(raw)[0]??null,
      codeSha256:raw?digest(raw):null,
      ...(script==='test:agent-flow-video'?{stage:['bootstrap','execute','reopen','setup'].includes(j.report?.stage)?j.report.stage:null,
        compiledLocations:[...String(j.report?.testFailureStack??'').matchAll(/(?:^|[/\\(])agent-flow-desktop\.js:(\d{1,6}):(\d{1,4})(?:\)|\s|$)/gm)].slice(0,6).map(m=>[Number(m[1]),Number(m[2])])}:{}),
      locations:traceLocations(String(j.report?.testFailureStack??''),files)}
  })
}
function diagnosticSource(cwd, head){
  const files=sourceFiles(cwd,head)
  return { files, source:p=>git(cwd,'show',head+':'+p).toString() }
}
module.exports={sourceFiles,workState,stepErrors,failedTests,uiResults,nativeSteps,diagnosticSource}
