'use strict'
// QA-only source-bound Windows probe. Raw reports/logs never enter uploaded paths.
// This file builds a fresh union only from actual green same-run Vitest results.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const {createHash} = require('node:crypto'), {execFileSync,spawnSync} = require('node:child_process')
const assert = require('node:assert/strict')
const sha = b => createHash('sha256').update(b).digest('hex')
const load = p=>JSON.parse(fs.readFileSync(p,'utf8'))
const json = x=>JSON.stringify(x,null,2)+'\n'
const git = (...a)=>execFileSync('git',a,{encoding:'utf8',stdio:['ignore','pipe','pipe']})
const root=process.cwd()
const locked=load(path.join(__dirname,'plan-lock.json'))
const originalPath=path.join(__dirname,'original-map.json')
const originalHash='91d24d5e40fd7f604ba80350334879a36dc80cc6029127c5a8f7e9c8018a305a'
const approvedPath=path.join(__dirname,'approved-final-map.json')
const approvedHash='0081ea9a27d30072e91ce39afc40f1b1a8a7b44a54f137dd2a2986b5c02c3713'
const priorHash='dd656eb03ba16bb129ca94390d77ea511b253ce7e85b6ca908d992d4afdc91e5'
const repairFile='test/project-write-authority.test.ts',repairOwner='AGENT_PARITY_SPEC.md',repairCaseCount=35
const historicUnifiedCounts=[24,1071,145,968]
const priorCounts=[25,1119,153,1016], finalCounts=[25,1154,154,1051]
const newSpec='docs/CHAT_IMAGE_SKILL_SPEC.md'
const newScopePaths=new Set(['test/flow-plan-feature-scope.test.tsx','test/flow-method-feature-scope.test.tsx'])
const safeFile=/^test\/[\w/.-]+\.test\.[cm]?[jt]sx?$/
const safeGroup=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,48}$/
const safeName=n=> typeof n==='string'&&n.length>0&&n.length<=1024&&!/[\p{Cc}\p{Cf}]|libfile_|Sentinel_|\b(?:sk-[A-Za-z0-9_\-]{20,}|sk_tr_[A-Za-z0-9_]{12,}|gh[pousr]_[A-Za-z0-9_]{25,}|github_pat_[A-Za-z0-9_]{25,})\b|\b[0-9]{11}\b|(?:\/workspace\/|[A-Za-z]:\\|\/Users\/|\/home\/|\/tmp\/)|Authorization:\s*Bearer\s+|02-acceptance\.xlsx|03-scenario\.json|04-check-trace\.mjs/u.test(n)
const rows=m=>Object.entries(m).flatMap(([s,r])=>r.tests.map(t=>[s,t.path,t.name]))
const pars=x=>JSON.stringify(x)
const unique=x=>new Set(x.map(pars))
const count=x=>[new Set(x.map(r=>r[0])).size,x.length,new Set(x.map(r=>r[1])).size,unique(x.map(r=>r.slice(1))).size]
const own=(m,k)=>Object.hasOwn(m,k)
function checkSource(){
  assert.equal(git('rev-parse','HEAD').trim(),locked.product)
  assert.equal(git('rev-parse','HEAD^{tree}').trim(),locked.tree)
  assert.equal(git('rev-parse','--is-shallow-repository').trim(),'false')
  assert.equal(sha(fs.readFileSync('pnpm-lock.yaml')),locked.lock)
  assert.equal(sha(fs.readFileSync('scripts/record-spec-evidence.mjs')),locked.script)
  assert.equal(sha(fs.readFileSync('scripts/run-vitest.cjs')),locked.driver)
  assert.equal(sha(fs.readFileSync('docs/spec-inventory.json')),locked.inventory)
  assert.equal(git('merge-base','--is-ancestor',load('docs/spec-inventory.json').sourceCommit,locked.product),'')
  assert.equal(git('show','-s','--format=%P','HEAD').trim(),locked.productParent)
  const d=locked.combinedDelta
  assert.equal(git('show','-s','--format=%P',locked.productParent).trim(),[d.reviewParent,d.cleanupMain].join(' '))
  assert.equal(git('rev-parse',locked.productParent+'^{tree}').trim(),d.mergeTree)
  const registration=git('diff-tree','--no-commit-id','-r','--no-renames','--raw','--abbrev=40',locked.productParent,locked.product).trimEnd().split('\n')
  assert.equal(d.registration.length,1);assert.deepEqual(registration,d.registration)
  assert.equal(git('show','-s','--format=%P',d.reviewParent).trim(),d.commonBase)
  assert.equal(git('show','-s','--format=%P',d.cleanupMain).trim(),[d.commonBase,locked.focusMappingParent.evidenceCommit].join(' '))
  assert.equal(git('rev-parse',d.cleanupMain+'^{tree}').trim(),locked.focusMappingParent.evidenceTree)
  const changed=git('diff-tree','--no-commit-id','-r','--no-renames','--raw','--abbrev=40',d.cleanupMain,locked.productParent).trimEnd().split('\n')
  assert.equal(d.delta.length,8);assert.deepEqual(changed,d.delta)
  assert.equal(git('status','--porcelain','--untracked-files=all'),'')
}
function owner(p){
  if(p==='test/node-ui-decisions.test.ts')return 'docs/NODE_UI_STANDARD.md'
  if(p==='test/cli-media-catalog-ui.test.tsx')return 'docs/UI_MODAL_STANDARD.md'
  if(['test/qianwen-agent-parity.test.ts','test/local-agent-audio-family-gating.test.ts','test/agent-flow-command-ipc.test.ts'].includes(p))return 'AGENT_PARITY_SPEC.md'
  if(p==='test/qianwen-external-access.test.ts')return 'AGENT_ACCESS_SPEC.md'
  if(p==='test/qianwen-receipt.test.ts')return 'LOGGING_SPEC.md'
  if(['test/qianwen-executors.test.ts','test/qianwen-tts.test.ts','test/qianwen-validation.test.ts','test/paid-family-wiring.test.ts','test/provider-preset-modality.test.ts'].includes(p))return 'NODE_CONTRACT_SPEC.md'
  if(/transport|registry|local-agent|flow-plan-suggest|authority/.test(p))return 'AGENT_ACCESS_SPEC.md'
  return 'docs/AGENT_FLOW_SPEC.md'
}
function baseline(){
  checkSource()
  const b=fs.readFileSync(originalPath);assert.equal(sha(b),originalHash)
  // Re-evidence the current cleanup candidate, which already carries the prior approved 25-spec map.
  // Preserve the original historical 24-spec discovery denominator by authentic Git history,
  // not by changing or rolling back the product inventory. Old receipts cannot certify this source.
  const original=JSON.parse(b),current=load('docs/spec-inventory.json').revisions,m={}
  const tracked=new Set(git('ls-files','-z').split('\0'))
  assert.equal(git('rev-parse',locked.historicalInventoryProduct+'^{tree}').trim(),locked.historicalInventoryTree)
  assert.equal(git('merge-base','--is-ancestor',locked.historicalInventoryProduct,locked.product),'')
  const historical=Buffer.from(git('show',locked.historicalInventoryProduct+':docs/spec-inventory.json'),'utf8')
  assert.equal(sha(historical),locked.historicalInventorySha256)
  const inv=JSON.parse(historical).revisions
  const {priorApproved,m:currentApproved}=approvedFinal(tracked)
  // The baseline is a previously proven mapping, never evidence for the new source.
  // Preserve the complete prior denominator (1119 associations) from the same immutable
  // history before the 35 storage assertions, then verify the 1154 current associations.
  const binding=locked.currentMappingParent
  assert.equal(git('rev-parse',binding.source+'^{tree}').trim(),binding.tree)
  assert.equal(git('merge-base','--is-ancestor',binding.source,locked.product),'')
  assert.notEqual(binding.source,locked.product)
  const previousBytes=Buffer.from(git('show',binding.source+':docs/spec-inventory.json'),'utf8')
  assert.equal(sha(previousBytes),binding.inventoryBefore)
  const previous=JSON.parse(previousBytes).revisions
  assert.deepEqual(count(rows(previous)),locked.priorProductCounts)
  assert.deepEqual(locked.priorProductCounts,priorCounts)
  assert.deepEqual(Object.keys(previous).sort(),Object.keys(priorApproved).sort())
  for (const [spec,prior] of Object.entries(priorApproved)) {
    assert.deepEqual(previous[spec],{implementation:prior.implementation,verificationLayers:['unit'],
      tests:prior.tests,gaps:prior.gaps,receipt:locked.previousEvidenceReceipt})
  }
  // Earlier 1154-row receipt and current cleanup receipt must both match their own clean snapshots.
  const latest=locked.cleanupMappingParent
  assert.equal(git('rev-parse',latest.source+'^{tree}').trim(),latest.tree)
  assert.equal(git('rev-parse',latest.evidenceCommit+'^{tree}').trim(),latest.evidenceTree)
  assert.equal(git('show','-s','--format=%P',latest.evidenceCommit).trim(),latest.source)
  const focus=locked.focusMappingParent
  assert.equal(git('show','-s','--format=%P',focus.source).trim(),latest.evidenceCommit)
  assert.equal(git('rev-parse',focus.source+'^{tree}').trim(),focus.tree)
  assert.equal(git('show','-s','--format=%P',focus.evidenceCommit).trim(),focus.source)
  assert.equal(git('rev-parse',focus.evidenceCommit+'^{tree}').trim(),focus.evidenceTree)
  assert.equal(git('merge-base','--is-ancestor',focus.evidenceCommit,locked.product),'')
  assert.equal(git('merge-base','--is-ancestor',binding.source,latest.source),'')
  assert.notEqual(latest.source,binding.source);assert.notEqual(latest.source,locked.product)
  const earlierBytes=Buffer.from(git('show',latest.source+':docs/spec-inventory.json'),'utf8')
  assert.equal(sha(earlierBytes),latest.inventoryBefore)
  assert.equal(sha(Buffer.from(git('show',latest.evidenceCommit+':docs/spec-inventory.json'),'utf8')),focus.inventoryBefore)
  const focusBefore=Buffer.from(git('show',focus.source+':docs/spec-inventory.json'),'utf8')
  assert.equal(sha(focusBefore),focus.inventoryBefore)
  assert.equal(sha(Buffer.from(git('show',focus.evidenceCommit+':docs/spec-inventory.json'),'utf8')),locked.inventory)
  function checkCertifiedInventory(inventory,proof){
    assert.deepEqual(count(rows(inventory)),locked.currentProductCounts)
    assert.deepEqual(locked.currentProductCounts,finalCounts)
    assert.deepEqual(Object.keys(inventory).sort(),Object.keys(currentApproved).sort())
    for (const [spec,v] of Object.entries(currentApproved)) {
      assert.deepEqual(inventory[spec],{implementation:v.implementation,verificationLayers:['unit'],
        tests:v.tests,gaps:v.gaps,receipt:proof.receipt})
    }
    const receiptBytes=fs.readFileSync(proof.receipt), projectionBytes=fs.readFileSync(proof.projection)
    assert.equal(sha(receiptBytes),proof.receiptSha256);assert.equal(sha(projectionBytes),proof.projectionSha256)
    const previousRun=JSON.parse(receiptBytes), projection=JSON.parse(projectionBytes)
    assert.equal(previousRun.candidate,proof.source);assert.equal(previousRun.sourceTree,proof.tree)
    assert.equal(previousRun.startHead,proof.source);assert.equal(previousRun.endHead,proof.source)
    assert.equal(previousRun.startClean,true);assert.equal(previousRun.endClean,true);assert.equal(previousRun.exitCode,0)
    assert.equal(previousRun.projection,proof.projection);assert.equal(previousRun.projectionSha256,proof.projectionSha256)
    assert.equal(previousRun.rawReportSha256,proof.rawReportSha256)
    assert.equal(projection.rawReportSha256,proof.rawReportSha256)
  }
  checkCertifiedInventory(JSON.parse(earlierBytes).revisions,binding)
  checkCertifiedInventory(JSON.parse(focusBefore).revisions,latest)
  checkCertifiedInventory(current,focus)
  assert.equal(new Set([binding,latest,focus].map(x=>x.rawReportSha256)).size,3)
  assert.notEqual(binding.rawReportSha256,latest.rawReportSha256)
  const priorReceipt=load(locked.previousEvidenceReceipt)
  assert.equal(priorReceipt.candidate,locked.historicalInventoryProduct)
  assert.equal(priorReceipt.sourceTree,locked.historicalInventoryTree)
  assert.notEqual(priorReceipt.candidate,locked.product)
  assert.deepEqual(Object.keys(original).sort(),Object.keys(inv).sort())
  assert.deepEqual(count(rows(original)),[24,365,97,322])
  assert.deepEqual(count(rows(inv)),locked.currentCounts)
  for(const [s,v] of Object.entries(inv)){
    const old=original[s];assert.equal(v.implementation,old.implementation)
    assert.ok(tracked.has(s)&&fs.existsSync(s))
    m[s]={implementation:v.implementation,tests:v.tests.map(t=>({...t})),gaps:[...v.gaps]}
    const seen=unique(v.tests.map(t=>[t.path,t.name]))
    for(const t of old.tests){const k=pars([t.path,t.name]);if(!seen.has(k)){m[s].tests.push({...t});seen.add(k)}}
    for(const g of old.gaps){if(!m[s].gaps.includes(g))m[s].gaps.push(g)}
  }
  const flat=rows(m),u=unique([...rows(original),...rows(inv)])
  assert.equal(unique(flat).size,flat.length);assert.equal(u.size,flat.length);assert.deepEqual(count(flat),locked.unionCounts)
  for(const r of flat){assert.ok(u.has(pars(r)));assert.ok(safeFile.test(r[1])&&!r[1].includes('..')&&tracked.has(r[1])&&fs.existsSync(r[1]));assert.ok(safeName(r[2]))}
  const all=locked.groups.flatMap(x=>x.files),originalPaths=new Set(rows(original).map(x=>x[1]))
  assert.equal(new Set(all).size,all.length);assert.deepEqual([...all].sort(),locked.expectedNewFiles)
  assert.ok(all.every(p=>safeFile.test(p)&&!p.includes('..')&&tracked.has(p)&&fs.existsSync(p)))
  assert.ok(new Set(locked.groups.map(g=>g.id)).size===locked.groups.length&&locked.groups.every(g=>safeGroup.test(g.id)&&Array.isArray(g.files)&&g.files.length))
  const prev=locked.requiredOlderNames,counts=locked.requiredOlderCounts
  assert.equal(Object.keys(prev).length,36);assert.equal(Object.keys(counts).length,43)
  assert.equal(Object.values(prev).reduce((n,ns)=>n+ns.length,0),345)
  for(const [f,ns] of Object.entries(prev)){
    assert.ok(all.includes(f)&&ns.length&&ns.every(safeName)&&new Set(ns).size===ns.length)
    assert.equal(counts[f],ns.length)
  }
  for(const [f,n] of Object.entries(counts))assert.ok(all.includes(f)&&Number.isSafeInteger(n)&&n>0)
  const digests=locked.requiredOlderNameDigests
  assert.equal(Object.keys(digests).length,16)
  assert.equal(Object.values(digests).reduce((n,r)=>n+r.namesSha256.length,0),328)
  for(const [f,r] of Object.entries(digests)){
    assert.ok(all.includes(f)&&!own(prev,f)&&['include','exact'].includes(r.mode)&&r.namesSha256.length)
    assert.equal(r.mode==='include',f==='test/node-ui-decisions.test.ts')
    assert.ok(r.namesSha256.every(h=>/^[a-f0-9]{64}$/.test(h))&&new Set(r.namesSha256).size===r.namesSha256.length)
  }
  assert.ok(rows(inv).every(r=>originalPaths.has(r[1])||all.includes(r[1])))
  assert.equal(new Set([...flat.map(r=>r[1]),...all]).size,locked.minimumUnifiedFiles)
  assert.deepEqual(locked.historicUnifiedCounts,historicUnifiedCounts)
  assert.deepEqual(locked.finalCounts,finalCounts)
  assert.equal(locked.minimumUnifiedFiles,finalCounts[2])
  assert.equal(locked.historicalGroupCount,12)
  assert.equal(locked.groups.length,15)
  assert.equal(locked.unchangedDiscoveryGroups,14);assert.equal(locked.unchangedDiscoveryFiles,60);assert.equal(locked.unchangedDiscoveryAssertions,739);assert.equal(locked.unchangedRecorderAssertions,1930)
  assert.equal(locked.repairFile,repairFile);assert.equal(locked.repairOwner,repairOwner);assert.equal(locked.repairCases,repairCaseCount)
  assert.deepEqual(locked.groups.at(-1),{id:'snapshot-write-authority',files:[repairFile]})
  assert.deepEqual(locked.groups.slice(0,12).flatMap(g=>g.files).sort(),locked.historicalGroupFiles)
  assert.equal(locked.historicalGroupFiles.length,52)
  assert.equal(all.length,61)
  approvedFinal(tracked)
  return m
}
// Only source-declared, independently reviewed names and public spec gap metadata.
// The approved mapping is an exact input, never the product acceptance receipt.
function approvedFinal(tracked=new Set(git('ls-files','-z').split('\0'))){
  const bytes=fs.readFileSync(approvedPath)
  assert.equal(sha(bytes),approvedHash)
  assert.equal(locked.approvedFinalMapSha256,approvedHash)
  const m=JSON.parse(bytes)
  const r=rows(m)
  assert.deepEqual(count(r),finalCounts)
  assert.equal(unique(r).size,r.length)
  for(const [s,v] of Object.entries(m)){
    assert.ok(tracked.has(s)&&fs.existsSync(s)&&/^(?:[^/]+\.md|docs\/.+\.md)$/.test(s))
    assert.ok(['unimplemented','partial','implemented'].includes(v.implementation))
    assert.ok(Array.isArray(v.gaps)&&v.gaps.every(g=>typeof g==='string'&&g.trim()&&safeName(g)))
    assert.ok(Array.isArray(v.tests)&&v.tests.length)
    for(const t of v.tests){assert.ok(safeFile.test(t.path)&&!t.path.includes('..')&&tracked.has(t.path)&&fs.existsSync(t.path));assert.ok(safeName(t.name))}
  }
  assert.ok(own(m,newSpec))
  assert.equal(m[newSpec].tests.length,44)
  assert.equal(r.filter(row=>newScopePaths.has(row[1])).length,4)
  const repair=m[repairOwner].tests.filter(t=>t.path===repairFile)
  assert.equal(repair.length,repairCaseCount)
  assert.equal(r.filter(row=>row[1]===repairFile).length,repairCaseCount)
  assert.equal(new Set(repair.map(t=>t.name)).size,repairCaseCount)
  // Reconstruct and hash all prior mapping bytes; the only permissible difference is 35 public test names.
  const priorApproved=JSON.parse(JSON.stringify(m))
  priorApproved[repairOwner].tests=priorApproved[repairOwner].tests.filter(t=>t.path!==repairFile)
  const canonicalPrior = Object.fromEntries(["AGENT_ACCESS_SPEC.md","AGENT_PARITY_SPEC.md","NODE_CONTRACT_SPEC.md","docs/AGENT_FLOW_SPEC.md","docs/NODE_FLOW_SPEC.md","docs/NODE_UI_STANDARD.md","docs/PI_AGENT_NODE_SPEC.md","docs/UI_MODAL_STANDARD.md","LOGGING_SPEC.md","docs/VIDEO_CLAY_RENDERING_STANDARD.md","docs/UI_DESIGN_GUIDE.md","docs/DREAMINA_CLI_PARAMETERS.md","docs/GENERATION_LOADING.md","docs/IMAGE_GENERATION_PROGRESS_PLAN.md","docs/NODE_CANVAS_PRESENTATION_SPEC.md","docs/NODE_COLOR_SPEC.md","docs/NODE_COMPLIANCE_MATRIX.md","docs/NODE_OVERVIEW_PANEL_STANDARD.md","docs/NODE_REFERENCE_SPEC.md","docs/STORYBOARD_TABLE_STANDARD.md","docs/UI_DARK_COLOR_STANDARD.md","docs/UI_ICON_SYSTEM.md","docs/VIDU_CLI_PARAMETERS.md","docs/local-agent-access/65-AGENT-PARITY-IRON-RULE.md","docs/CHAT_IMAGE_SKILL_SPEC.md"].map(k=>[k,{implementation:priorApproved[k].implementation,gaps:priorApproved[k].gaps,tests:priorApproved[k].tests}]))
  assert.equal(sha(json(canonicalPrior)),priorHash);assert.equal(locked.priorApprovedFinalMapSha256,priorHash)
  assert.deepEqual(count(rows(priorApproved)),priorCounts)
  return {m,bytes,priorApproved}
}
function rejectHistoricalRaw(h){
  for(const proof of [locked.currentMappingParent,locked.cleanupMappingParent,locked.focusMappingParent]) assert.notEqual(h,proof.rawReportSha256)
}
function verifyScopedTitles(actual,m){
  const file='test/node-ui-decisions.test.ts', expected=[...new Set(rows(m).filter(r=>r[1]===file).map(r=>r[2]))].sort()
  assert.equal(expected.length,110)
  assert.deepEqual([...actual.get(file)].sort(),expected)
}
function suitePath(rawName,expected){
  const n=String(rawName).replaceAll('\\','/').replaceAll('//','/')
  const matches=expected.filter(f=>n===f||n.endsWith('/'+f))
  assert.equal(matches.length,1);return matches[0]
}
// Full assertions, zero skipped/todo, not just the summary. Test titles are
// taken from committed suites and accepted only by the safety envelope.
function verifyReport(v,expected,requiredMappedNames){
  if(requiredMappedNames!==undefined){
    assert.ok(requiredMappedNames instanceof Map)
    assert.deepEqual([...requiredMappedNames.keys()].sort(),[...expected].sort())
  }
  assert.equal(v.success,true)
  for(const k of ['numFailedTests','numPendingTests','numTodoTests'])assert.equal(v[k],0)
  assert.ok(Number.isSafeInteger(v.numTotalTests)&&v.numTotalTests>0)
  assert.equal(v.numPassedTests,v.numTotalTests)
  assert.equal(v.testResults.length,expected.length)
  const names=new Map();let passed=0
  for(const r of v.testResults){
    const f=suitePath(r.name,expected);assert.ok(!names.has(f));assert.equal(r.status,'passed')
    assert.ok(r.assertionResults.length>0)
    const arr=[]
    for(const a of r.assertionResults){
      assert.equal(a.status,'passed');assert.deepEqual(a.failureMessages,[])
      assert.ok(Number.isFinite(a.duration)&&a.duration>=0&&safeName(a.fullName))
      arr.push(a.fullName);passed++
    }
    // For discovery groups, every name must still be unique. The original
    // whole-file recorder can execute legitimately parameterized cases with
    // duplicate *unmapped* titles. Count and validate every actual assertion,
    // and require exactly one occurrence of each case selected by the map.
    if(requiredMappedNames===undefined)assert.equal(new Set(arr).size,arr.length)
    else {
      const required=requiredMappedNames.get(f);assert.ok(required instanceof Set&&required.size>0)
      const occurrences=new Map()
      for(const n of arr)occurrences.set(n,(occurrences.get(n)||0)+1)
      for(const n of required){assert.ok(safeName(n));assert.equal(occurrences.get(n),1)}
    }
    names.set(f,arr)
  }
  assert.deepEqual([...names.keys()].sort(),[...expected].sort());assert.equal(passed,v.numPassedTests)
  return names
}
// Historical names are a required denominator only, never acceptance evidence.
// Eventual new tests require an explicit reviewed plan change rather than silently
// replacing or dropping any of the historical 345 named assertions.
function verifyOlderNames(names,requiredNames,requiredCounts,requiredDigests={}){
  for(const [f,arr] of names){
    if(own(requiredCounts,f))assert.equal(arr.length,requiredCounts[f])
    if(own(requiredNames,f))assert.deepEqual([...arr].sort(),[...requiredNames[f]].sort())
    if(own(requiredDigests,f)){
      const r=requiredDigests[f],actual=arr.map(n=>sha(n)).sort()
      if(r.mode==='exact')assert.deepEqual(actual,[...r.namesSha256].sort())
      else assert.ok(r.namesSha256.every(h=>actual.includes(h)))
    }
  }
}
function safeFailureSummary(report,files){
  const result=[]
  for(const s of report?.testResults||[]){
    let file;try{file=suitePath(s.name,files)}catch{continue}
    let failed=0,other=0
    for(const a of s.assertionResults||[]){
      if(a.status==='failed')failed++
      else if(a.status!=='passed')other++
    }
    if(s.status!=='passed'||failed||other)result.push({file,failed,notExecutedOrOther:other})
  }
  return result
}
function extend(m,names){
  const before=rows(m),baseSet=unique(before),seen=unique(before.map(x=>x.slice(1)))
  for(const [_,p,n] of before)if(names.has(p))assert.ok(names.get(p).includes(n),'baseline case not in actual green suite')
  const addedSpecs=new Set()
  for(const p of [...names.keys()].sort())for(const n of names.get(p)){
    const k=pars([p,n]);if(seen.has(k))continue
    const s=owner(p);assert.ok(own(m,s));m[s].tests.push({path:p,name:n});seen.add(k);addedSpecs.add(s)
  }
  const gap='统一候选实际同源自动化具名断言；不替代原生三入口、真实人工决策、供应商实测和原手册逐项验收。'
  for(const s of addedSpecs)if(!m[s].gaps.includes(gap))m[s].gaps.push(gap)
  const all=rows(m),afterSet=unique(all);assert.equal(afterSet.size,all.length)
  for(const t of baseSet)assert.ok(afterSet.has(t))
  assert.equal(count(all)[2],historicUnifiedCounts[2])
  return m
}
function groupRun(out,privateDir,qa){
  const m=baseline(),actual=new Map()
  const groupRoot=path.join(privateDir,'group-raw');fs.mkdirSync(groupRoot)
  const status={schema:'af-dynamic-windows-g1-group@1',product:locked.product,tree:locked.tree,qaCommit:qa,originalCounts:[24,365,97,322],currentCounts:locked.currentCounts,unionCounts:locked.unionCounts,currentProductCounts:locked.currentProductCounts,historicalInventoryProduct:locked.historicalInventoryProduct,planSha256:sha(fs.readFileSync(path.join(__dirname,'plan-lock.json'))),groups:[],allPassed:false,humanAcceptance:false,windowsNativeEntryAcceptance:false,mappingSha256:null}
  let currentPhase='isolated-groups'
  try{
    for(const g of locked.groups){
      checkSource()
      const dir=path.join(groupRoot,g.id);fs.mkdirSync(dir)
      const raw=path.join(dir,'vitest.json'),log=path.join(dir,'run.private.log')
      const item={id:g.id,files:g.files,exitCode:null,rawSha256:null,logSha256:null,verified:false}
      status.groups.push(item)
      const fd=fs.openSync(log,'wx');let processResult
      try{
        processResult=spawnSync(process.execPath,['scripts/run-vitest.cjs','run','--maxWorkers=1','--minWorkers=1','--reporter=json','--outputFile='+raw,...g.files],{stdio:['ignore',fd,fd],windowsHide:true,env:{...process.env,CANVAS_DATA_DIR:path.join(dir,'data')}})
      }finally{fs.closeSync(fd)}
      item.exitCode=processResult.status;item.logSha256=sha(fs.readFileSync(log))
      let report
      if(fs.existsSync(raw)){
        const b=fs.readFileSync(raw);item.rawSha256=sha(b);try{report=JSON.parse(b)}catch{}
      }
      try{
        checkSource()
        assert.equal(item.exitCode,0);assert.ok(report)
        const names=verifyReport(report,g.files)
        verifyOlderNames(names,locked.requiredOlderNames,locked.requiredOlderCounts,locked.requiredOlderNameDigests)
        for(const [f,arr] of names){assert.ok(!actual.has(f));actual.set(f,arr)}
        item.total=report.numTotalTests;item.passed=report.numPassedTests
        item.failed=report.numFailedTests;item.pending=report.numPendingTests;item.todo=report.numTodoTests;item.verified=true
      }catch{
        item.failedSuites=safeFailureSummary(report,g.files)
        item.failedPhase='EXIT_OR_REPORT_OR_SOURCE_GUARD'
      }
    }
    currentPhase='mapping'
    assert.equal(status.groups.length,locked.groups.length);assert.ok(status.groups.every(x=>x.verified))
    assert.equal(status.groups.reduce((n,x)=>n+x.total,0),locked.expectedGroupAssertions)
    assert.equal(locked.expectedGroupAssertions,774)
    assert.equal(status.groups.slice(0,14).reduce((n,g)=>n+g.total,0),739)
    assert.equal(status.groups.at(-1).total,repairCaseCount)
    assert.deepEqual([...actual.keys()].sort(),locked.expectedNewFiles)
    checkSource()
    // Reproduce the complete historical grouped discovery before using the
    // separately reviewed final 48 associations. Additions are not presumed green.
    const historical=new Map([...actual].filter(([p])=>locked.historicalGroupFiles.includes(p)))
    assert.equal(historical.size,locked.historicalGroupFiles.length)
    const old=extend(m,historical)
    assert.deepEqual(count(rows(old)),historicUnifiedCounts)
    const {m:mapped,bytes,priorApproved}=approvedFinal();verifyScopedTitles(actual,mapped)
    assert.deepEqual([...actual.get(repairFile)].sort(),mapped[repairOwner].tests.filter(t=>t.path===repairFile).map(t=>t.name).sort())
    const prior=Object.fromEntries(Object.entries(priorApproved).filter(([s])=>s!==newSpec).map(([s,v])=>[s,{...v,tests:v.tests.filter(t=>!newScopePaths.has(t.path))}]))
    assert.deepEqual(count(rows(prior)),historicUnifiedCounts)
    assert.deepEqual(unique(rows(old)),unique(rows(prior)))
    for(const s of Object.keys(old)){assert.equal(old[s].implementation,prior[s].implementation);assert.deepEqual(old[s].gaps,prior[s].gaps)}
    for(const [_,p,n] of rows(mapped))if(actual.has(p))assert.equal(actual.get(p).filter(x=>x===n).length,1)
    const mapping=path.join(privateDir,'unified-map.json')
    fs.writeFileSync(mapping,bytes,{flag:'wx'})
    status.historicalNameDenominator=345;status.historicalNamedFiles=36;status.historicalCountFiles=43;status.historicalDigestFiles=16;status.historicalDigestNames=328;status.mappingSha256=sha(bytes);status.unifiedCounts=count(rows(mapped));status.allPassed=true
    return {mapping,mapped,status}
  }finally{
    if(!status.allPassed)status.failedAt=currentPhase
    fs.writeFileSync(path.join(out,'group-status.json'),json(status))
  }
}

const mediaPath='test/video-transform-real-media.test.ts'
const mediaNames=["真实 FFmpeg 媒体处理器 probeVideo 读出真实时长、帧率与音轨存在性","真实 FFmpeg 媒体处理器 取帧：首帧、自定义时间与尾帧都产出可读图片，尾帧不越界成空文件","真实 FFmpeg 媒体处理器 截取（精确重编码）：产物时长就是用户选的区间","真实 FFmpeg 媒体处理器 截取（快速流复制）：关键帧对齐，产物仍是可解码的完整视频","真实 FFmpeg 媒体处理器 仅画面截取（balanced）不包含音轨","真实 FFmpeg 媒体处理器 仅画面截取（fast）不包含音轨","真实 FFmpeg 媒体处理器 提音：WAV 采样率与区间时长都落到产物里","真实 FFmpeg 媒体处理器 无声视频提音：失败信息说明没有音轨，而不是 FFmpeg 原始报错加临时路径","真实 FFmpeg 媒体处理器 声音调整：音频倍速与声量真正写入新文件","真实 FFmpeg 媒体处理器 声音调整：目标秒数同时调整视频画面和音轨；无音轨视频明确拒绝调声量","真实 FFmpeg 媒体处理器 源视频不存在时在执行前就报错，不去调用 FFmpeg","真实 FFmpeg 媒体处理器 人声分离（快速增强）：居中人声留在产物里，纯左右反相内容被抵消","真实 FFmpeg 媒体处理器 高质量分离缺模型或本机 Python 时给出可操作报错，不读取用户目录或保存伪产物","真实 FFmpeg 媒体处理器 时间轴缩略图：按请求数量给图，每张都是可解码的 120 宽 JPEG","真实 FFmpeg 媒体处理器 时间轴缩略图：数量越界被夹到 1–12，不会向 FFmpeg 要 0 张或几百张","真实 FFmpeg 媒体处理器 音频波形：峰值数量等于请求采样数，有声素材不会算成全零","真实 FFmpeg 媒体处理器 音频波形：采样数越界被夹到 50–500，不会向主进程要几千个桶","真实 FFmpeg 媒体处理器 音频波形：静音素材给全零峰值，不产生 NaN 或异常","真实 FFmpeg 媒体处理器 音频波形：源音频不存在时在执行前报错","缺少 FFmpeg/FFprobe 的真实能力探测 给出可操作的缺失提示"]
function mediaFailureInfo(report){
 const matches=(report?.testResults||[]).filter(s=>{try{return suitePath(s.name,[mediaPath])===mediaPath}catch{return false}})
 if(matches.length!==1)return {file:mediaPath,phase:'suite-result-unavailable',failures:[]}
 const s=matches[0]
 return {file:mediaPath,phase:s.status==='failed'?'suite-failed':'suite-recorded',failures:(s.assertionResults||[]).filter(a=>a.status!=='passed').map(a=>{
   const known=mediaNames.includes(a.fullName)&&safeName(a.fullName), msg=Array.isArray(a.failureMessages)?a.failureMessages.filter(v=>typeof v==='string').join('\n'):''
   const kind=/test timed out|hook timed out/i.test(msg)?'test-or-hook-timeout':/\b(?:ENOENT|EACCES|EBUSY)\b/.test(msg)?'file-access':/AssertionError|expected .* to /i.test(msg)?'assertion':/ffmpeg|ffprobe/i.test(msg)?'media-tool':'other'
   return {name:known?a.fullName:'UNRECOGNIZED_ASSERTION',status:['failed','pending','todo','skipped'].includes(a.status)?a.status:'other',kind}
 })}
}
function mediaGreen(report){
 const all=verifyReport(report,[mediaPath]);assert.equal(report.numTotalTests,20)
 assert.deepEqual([...all.get(mediaPath)].sort(),[...mediaNames].sort())
}
function mediaProbe(out,privateDir,qa){
 assert.equal(git('rev-parse','HEAD:'+mediaPath).trim(),'6cff63a6de148bc298512297fc6ade5c341c7b89')
 const iso=load(path.join(out,'isolation.json'));assert.equal(iso.status,'active');assert.equal(iso.sha,locked.product);assert.equal(iso.qaCommit,qa)
 assert.equal(iso.node22Version,'v22.24.0');assert.equal(iso.node24Version,'v24.24.0');assert.equal(iso.node24Sha256,'48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e')
 const dst=path.join(out,'media-target.json'), status={schema:'clean-g1-media-diagnostics@1',product:locked.product,tree:locked.tree,qaCommit:qa,originalRed:53269280405,predeclared:3,requiredPerRound:20,allPassed:false,rounds:[]}
 fs.writeFileSync(dst,json(status),{flag:'wx'})
 for(let round=1;round<=3;round++){
  const dir=path.join(privateDir,'media-target-'+round);fs.mkdirSync(dir)
  const raw=path.join(dir,'vitest.json'),log=path.join(dir,'runner.private.log'),data=path.join(dir,'data')
  const q={round,exit:null,all20:false}
  const fd=fs.openSync(log,'wx')
  try{q.exit=spawnSync(process.execPath,['scripts/run-vitest.cjs','run','--maxWorkers=1','--minWorkers=1','--reporter=json','--outputFile='+raw,mediaPath],{cwd:root,stdio:['ignore',fd,fd],windowsHide:true,env:{...process.env,CANVAS_DATA_DIR:data}}).status}
  finally{fs.closeSync(fd)}
  q.privateLogSha256=sha(fs.readFileSync(log))
  try{const bytes=fs.readFileSync(raw);q.rawSha256=sha(bytes);const v=JSON.parse(bytes);q.detail=mediaFailureInfo(v);mediaGreen(v);q.all20=q.exit===0}
  catch{q.invalidOrFailed=true}
  status.rounds.push(q);fs.writeFileSync(dst,json(status))
 }
 status.allPassed=status.rounds.length===3&&status.rounds.every(r=>r.all20)
 fs.writeFileSync(dst,json(status));assert.equal(status.allPassed,true)
}

function tempRaw(){
  const dirs=fs.readdirSync(os.tmpdir(),{withFileTypes:true}).filter(d=>d.isDirectory()&&/^fc-spec-evidence-[A-Za-z0-9]+$/.test(d.name))
  assert.equal(dirs.length,1);return path.join(os.tmpdir(),dirs[0].name)
}
const rel=p=>p.split(path.sep).join('/')
function run(out,privateDir,qa){
  assert.match(qa,/^[0-9a-f]{40}$/)
  const head=git('rev-parse','HEAD').trim()
  const stats={schema:'af-dynamic-windows-g1@1',product:head,tree:locked.tree,qaCommit:qa,windowsNativeEntryAcceptance:false,humanAcceptance:false,
    lockSHA256:locked.lock,originalCounts:[24,365,97,322],currentCounts:locked.currentCounts,unionCounts:locked.unionCounts,currentProductCounts:locked.currentProductCounts,historicalInventoryProduct:locked.historicalInventoryProduct,planSha256:sha(fs.readFileSync(path.join(__dirname,'plan-lock.json'))),mappingSHA256:null,expectedFiles:null,expectedNames:null,specAssociations:null,recorderExit:null,wrapperPassed:false}
  const statsPath=path.join(out,'g1-status.json')
  // Avoid copying any stdout or exception messages/external data into public artifacts.
  let phase='preflight'
  try {
    checkSource()
    assert.equal(process.platform,'win32');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');assert.equal(process.env.CANVAS_V2_ISOLATED_RUNNING,'1')
    assert.equal(process.env.GITHUB_SHA,head)
    phase='predeclared-media-diagnostics';mediaProbe(out,privateDir,qa)
    checkSource()
    phase='group-discovery-and-union'
    const grouped=groupRun(out,privateDir,qa),mapPath=grouped.mapping,m=grouped.mapped
    const bs=fs.readFileSync(mapPath),newCounts=count(rows(m))
    assert.equal(sha(bs),approvedHash);assert.equal(sha(bs),grouped.status.mappingSha256);assert.deepEqual(newCounts,grouped.status.unifiedCounts);assert.deepEqual(newCounts,finalCounts)
    Object.assign(stats,{mappingSHA256:sha(bs),expectedFiles:newCounts[2],expectedNames:newCounts[3],specAssociations:newCounts[1],groupRuns:grouped.status.groups.length,groupStatusSha256:sha(fs.readFileSync(path.join(out,'group-status.json')))})
    checkSource();const before=load('docs/spec-inventory.json')
    const pairMap=new Map()
    for (const {tests} of Object.values(m)) for(const t of tests) {
      if(!pairMap.has(t.path)) pairMap.set(t.path,new Set());pairMap.get(t.path).add(t.name)
    }
    phase='original-recorder'
    const fd=fs.openSync(path.join(privateDir,'recorder.private.log'),'wx')
    let proc
    try{proc=spawnSync(process.execPath,['scripts/record-spec-evidence.mjs',mapPath],{stdio:['ignore',fd,fd],windowsHide:true})}
    finally{fs.closeSync(fd)}
    stats.recorderExit=proc.status
    if(proc.status!==0){ // Exact business failure identifiers only; neither raw messages nor local paths are exported.
      try{const report=load(path.join(tempRaw(),'vitest.json'));stats.failedSuites=safeFailureSummary(report,[...pairMap.keys()]);if(stats.failedSuites.some(s=>s.file===mediaPath))stats.mediaFailure=mediaFailureInfo(report)}catch{}
      return Number.isSafeInteger(proc.status)&&proc.status>0&&proc.status<256?proc.status:1
    }
    phase='original-raw-file'
    const rawDir=tempRaw(), rb=fs.readFileSync(path.join(rawDir,'vitest.json')), report=JSON.parse(rb), hash=sha(rb)
    phase='original-receipt-source'
    const localBytes=fs.readFileSync(path.join(rawDir,'receipt.json')), local=JSON.parse(localBytes)
    assert.ok(local.startClean && local.endClean);assert.equal(local.candidate,head)
    assert.equal(local.endHead,head);assert.equal(local.startHead,head);assert.equal(local.sourceTree,locked.tree);assert.equal(local.exitCode,0)
    phase='original-aggregate'
    assert.equal(local.reportSha256,hash); assert.equal(report.success,true)
    rejectHistoricalRaw(hash) // none of the three historical outputs certifies a fresh source
    for(const key of ['numFailedTests','numPendingTests','numTodoTests']) assert.equal(report[key],0)
    assert.equal(report.numPassedTests,report.numTotalTests);assert.equal(report.testResults.length,stats.expectedFiles)
    assert.equal(report.numTotalTests,locked.expectedRecorderAssertions)
    assert.equal(locked.expectedRecorderAssertions,1965)
    assert.equal(report.testResults.find(s=>suitePath(s.name,[...pairMap.keys()])===repairFile).assertionResults.length,repairCaseCount)
    assert.equal(report.numTotalTests-repairCaseCount,1930)
    phase='original-raw-cases-and-mapped-names'
    const actualAll=verifyReport(report,[...pairMap.keys()],pairMap);verifyScopedTitles(actualAll,m)
    for(const [p,ns]of pairMap)for(const n of ns)assert.ok(actualAll.get(p)?.includes(n))
    phase='original-command'
    assert.deepEqual([...pairMap.keys()].sort(),local.testFiles)
    assert.deepEqual(local.command.slice(0,6),['node','scripts/run-vitest.cjs','run','--maxWorkers=1','--minWorkers=1','--reporter=json'])
    assert.equal(local.command[6],'--outputFile='+path.join(rawDir,'vitest.json'))
    assert.deepEqual(local.command.slice(7),local.testFiles)
    const stamp=head.slice(0,12)+'-'+local.startedAt.replace(/[^0-9]/g,'')
    assert.match(stamp,/^[a-f0-9]{12}-[0-9]{17}$/)
    const prefix='docs/spec-evidence/'+stamp, files=[prefix+'/named-assertions.json',prefix+'/receipt.json','docs/spec-inventory.json']
    phase='original-projection-paths'
    assert.deepEqual(git('status','--porcelain','--untracked-files=all','-z').split('\0').filter(Boolean).sort(),
      ['?? '+files[0],'?? '+files[1],' M '+files[2]].sort())
    const pb=fs.readFileSync(files[0]), p=JSON.parse(pb), rec=load(files[1])
    phase='original-projection-receipt'
    const expectedReceipt={...local,rawReportSha256:hash,localReceiptSha256:sha(localBytes),command:local.command.map(s=>s.startsWith('--outputFile=')?'--outputFile=<isolated-report>':s),
      projection:files[0],projectionSha256:sha(pb)}
    delete expectedReceipt.reportSha256;assert.deepEqual(rec,expectedReceipt)
    phase='original-named-projection'
    assert.equal(p.kind,'canvasspec-named-assertion-projection@1');assert.equal(p.rawReportSha256,hash);assert.equal(p.testResults.length,stats.expectedFiles)
    for(const s of p.testResults){
      const raw=report.testResults.find(r=>rel(path.relative(root,r.name))===s.name||r.name===s.name)
      assert.ok(raw && raw.status==='passed' && s.status==='passed');assert.equal(s.assertionCount,raw.assertionResults.length)
      assert.deepEqual(s.assertionResults.map(a=>a.fullName).sort(),[...pairMap.get(s.name)].sort())
      for(const a of s.assertionResults){ const ar=raw.assertionResults.find(b=>b.fullName===a.fullName)
        assert.ok(ar&&ar.status==='passed'&&Number.isFinite(ar.duration)&&ar.failureMessages.length===0)
        assert.deepEqual(a,{fullName:ar.fullName,status:'passed',duration:ar.duration})
      }
    }
    assert.deepEqual(p.testResults.map(s=>s.name),local.testFiles)
    phase='original-inventory-projection'
    for(const [k,r] of Object.entries(m)) before.revisions[k]={implementation:r.implementation,verificationLayers:['unit'],tests:r.tests,gaps:r.gaps,receipt:files[1]}
    assert.deepEqual(load(files[2]),before)
    // This executes the unchanged original guard against the exact product
    // and its own three dirty recorder outputs (no candidate/user data changes).
    phase='original-spec-guard'
    const gd=spawnSync(process.execPath,['scripts/check-specs.mjs','--list'],{cwd:root,encoding:'utf8',windowsHide:true,maxBuffer:16*1024*1024})
    fs.writeFileSync(path.join(privateDir,'spec-guard.private.json'),gd.stdout||'',{flag:'wx'})
    fs.writeFileSync(path.join(privateDir,'spec-guard.private.log'),gd.stderr||'',{flag:'wx'})
    stats.specGuardExit=gd.status;stats.specGuardRawSHA256=sha(gd.stdout||'')
    assert.equal(gd.status,0)
    const guard=JSON.parse(gd.stdout)
    assert.equal(guard.shallow,false);assert.deepEqual(guard.errors,[])
    const reviewed=guard.rows.filter(x=>x.coverage==='named-unit-only').map(x=>x.path).sort()
    assert.deepEqual(reviewed,Object.keys(m).sort())
    assert.ok(Array.isArray(guard.warnings))
    stats.specGuardNamedSpecs=reviewed.length;stats.specGuardErrors=guard.errors.length;stats.specGuardWarnings=guard.warnings.length
    assert.deepEqual(git('status','--porcelain','--untracked-files=all','-z').split('\0').filter(Boolean).sort(),['?? '+files[0],'?? '+files[1],' M '+files[2]].sort())
    phase='original-stage-projections'
    const stage=path.join(privateDir,'verified-projections')
    for(const f of files){const d=path.join(stage,...f.split('/'));fs.mkdirSync(path.dirname(d),{recursive:true});fs.copyFileSync(f,d)}
    fs.renameSync(stage,path.join(out,'projections'))
    Object.assign(stats,{wrapperPassed:true,startClean:true,endClean:true,numTotalTests:report.numTotalTests,numPassedTests:report.numPassedTests,rawSHA256:hash,projectionSHA256:sha(pb)})
    return 0
  }finally{
    if(!stats.wrapperPassed) stats.failedAt=phase
    fs.writeFileSync(statsPath,json(stats))
  }
}


if(require.main===module){
 try{
   const [op,...a]=process.argv.slice(2)
   if(op==='preflight'&&a.length===0){baseline();console.log('AF_DYNAMIC_G1_SOURCE_BASELINE_READY_NO_ACCEPTANCE')}
   else if(op==='record'&&a.length===3)process.exitCode=run(...a)
   else throw new Error()
 }catch{console.error('AF_DYNAMIC_G1_FAILED_NO_VALID_RECEIPT');process.exitCode=1}
}else module.exports={mediaFailureInfo,mediaGreen,mediaNames,safeName,verifyReport,verifyOlderNames,safeFailureSummary,count,owner}
