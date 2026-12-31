'use strict'
// QA only. Product's original recorder must return 0; this wrapper cannot mint a receipt.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const {createHash} = require('node:crypto'), {execFileSync,spawnSync} = require('node:child_process')
const assert = require('node:assert/strict')
const sha = b => createHash('sha256').update(b).digest('hex')
const locked = {tree:'544c87b749ac663df5d22233200743bb9f37f128',
  lock:'d56756e6961453ed0c1f23dcb0f171692025de423b8c4d5063b7a47ff8eb91c3',
  script:'02c47c28f7dbbb3d3aaa2e36b0ce91d95ea37df82d1df3867bb78659163d89b0',
  mapping:'91d24d5e40fd7f604ba80350334879a36dc80cc6029127c5a8f7e9c8018a305a', browser:'32ac3023eaebff07d3062443b4ba45672d8d40b9d91c98925c8ca6b53e9e0c16'}
const load = p=>JSON.parse(fs.readFileSync(p,'utf8'))
const json = x=>JSON.stringify(x,null,2)+'\n'
const git = (...a)=>execFileSync('git',a,{encoding:'utf8',stdio:['ignore','pipe','pipe']})
const root=process.cwd()
function checkSource(){
  assert.equal(git('rev-parse','HEAD^{tree}').trim(),locked.tree)
  assert.equal(git('rev-parse','--is-shallow-repository').trim(),'false')
  assert.equal(sha(fs.readFileSync('pnpm-lock.yaml')),locked.lock)
  assert.equal(sha(fs.readFileSync('scripts/record-spec-evidence.mjs')),locked.script)
  assert.equal(git('status','--porcelain','--untracked-files=all'),'')
}
function makeMapping(){
  const inv=load('docs/spec-inventory.json').revisions, m={}
  for (const [k,v] of Object.entries(inv)) m[k]={implementation:v.implementation,tests:v.tests,gaps:v.gaps}
  const source=load(path.join(__dirname,'added-names.json'))
  function append(rows, count, gap) {
    const touched=new Set()
    assert.equal(rows.length,count)
    for(const [spec,p,n] of rows){
      assert.ok(Object.hasOwn(m,spec)); assert.ok(/^test\/[\w/.-]+\.test\.[cm]?[jt]sx?$/.test(p)&&!p.includes('..'))
      assert.ok(typeof n==='string' && n.length<=1024 && !/[\r\n]/.test(n))
      assert.ok(fs.existsSync(p)); assert.ok(!m[spec].tests.some(t=>t.path===p&&t.name===n))
      m[spec].tests.push({path:p,name:n});touched.add(spec)
    }
    assert.equal(touched.size,3)
    for(const spec of touched) m[spec].gaps.push(gap)
  }
  function counts(){
    const pairs=Object.values(m).flatMap(s=>s.tests)
    return [Object.keys(m).length,pairs.length,new Set(pairs.map(t=>t.path)).size,new Set(pairs.map(t=>t.path+'\0'+t.name)).size]
  }
  append(source.afA,22,'D0–D3 此处仅映射同源自动化/合成宿主；不会替代受信原生桌面外部链路、真实人工决策或 D4–D8。')
  assert.deepEqual(counts(),[24,286,89,258])
  assert.equal(sha(json(m)),'aa664670f58ead63df7dbe7359d9df782061e6e465a3640c55f89aaf756e1fa6')
  append(source.d4,79,'D4 新增具名测试为同源单元、真实临时数据库/SDK及受控合成宿主；不替代原生 GUI/CLI/MCP 业务闭环、真人批准、真实供应商或 D5–D8，未覆盖的逐行验收仍开放。')
  assert.deepEqual(counts(),[24,365,97,322])
  const bytes=json(m); assert.equal(sha(bytes),locked.mapping); return bytes
}
function tempRaw(){
  const dirs=fs.readdirSync(os.tmpdir(),{withFileTypes:true}).filter(d=>d.isDirectory()&&/^fc-spec-evidence-[A-Za-z0-9]+$/.test(d.name))
  assert.equal(dirs.length,1);return path.join(os.tmpdir(),dirs[0].name)
}
const rel=p=>p.split(path.sep).join('/')
function run(mapPath,out,privateDir,qa){
  assert.match(qa,/^[0-9a-f]{40}$/)
  const head=git('rev-parse','HEAD').trim()
  const stats={schema:'af-d4-g1-only-v1',product:head,tree:locked.tree,qaCommit:qa,windowsNativeEntryAcceptance:false,humanAcceptance:false,
    lockSHA256:locked.lock,mappingSHA256:locked.mapping,expectedFiles:97,expectedNames:322,specAssociations:365,recorderExit:null,wrapperPassed:false}
  const statsPath=path.join(out,'g1-status.json')
  // Avoid copying any stdout or exception messages/external data into public artifacts.
  let phase='preflight'
  try {
    checkSource()
    assert.equal(process.platform,'win32');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');assert.equal(process.env.CANVAS_V2_ISOLATED_RUNNING,'1')
    assert.equal(process.env.GITHUB_SHA,head);assert.equal(sha(fs.readFileSync(mapPath)),locked.mapping)
    assert.equal(makeMapping(),fs.readFileSync(mapPath,'utf8'))
    const before=load('docs/spec-inventory.json'), m=load(mapPath)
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
      try{
        const r=load(path.join(tempRaw(),'vitest.json'))
        stats.failedMapped=[]
        for (const s of r.testResults||[]) {
          const f=rel(path.relative(root,s.name));if(!pairMap.has(f)) continue
          for(const a of s.assertionResults||[]) if(a.status==='failed'&&pairMap.get(f).has(a.fullName)) stats.failedMapped.push({file:f,name:a.fullName})
        }
      }catch{};return Number.isInteger(proc.status)&&proc.status>0&&proc.status<256?proc.status:1
    }
    phase='original-raw-and-projections'
    const rawDir=tempRaw(), rb=fs.readFileSync(path.join(rawDir,'vitest.json')), report=JSON.parse(rb), hash=sha(rb)
    const localBytes=fs.readFileSync(path.join(rawDir,'receipt.json')), local=JSON.parse(localBytes)
    assert.ok(local.startClean && local.endClean);assert.equal(local.candidate,head)
    assert.equal(local.endHead,head);assert.equal(local.startHead,head);assert.equal(local.sourceTree,locked.tree);assert.equal(local.exitCode,0)
    assert.equal(local.reportSha256,hash); assert.equal(report.success,true)
    for(const key of ['numFailedTests','numPendingTests','numTodoTests']) assert.equal(report[key],0)
    assert.equal(report.numPassedTests,report.numTotalTests);assert.equal(report.testResults.length,97)
    assert.deepEqual([...pairMap.keys()].sort(),local.testFiles)
    assert.deepEqual(local.command.slice(0,6),['node','scripts/run-vitest.cjs','run','--maxWorkers=1','--minWorkers=1','--reporter=json'])
    assert.equal(local.command[6],'--outputFile='+path.join(rawDir,'vitest.json'))
    assert.deepEqual(local.command.slice(7),local.testFiles)
    const stamp=head.slice(0,12)+'-'+local.startedAt.replace(/[^0-9]/g,'')
    assert.match(stamp,/^[a-f0-9]{12}-[0-9]{17}$/)
    const prefix='docs/spec-evidence/'+stamp, files=[prefix+'/named-assertions.json',prefix+'/receipt.json','docs/spec-inventory.json']
    assert.deepEqual(git('status','--porcelain','--untracked-files=all','-z').split('\0').filter(Boolean).sort(),
      ['?? '+files[0],'?? '+files[1],' M '+files[2]].sort())
    const pb=fs.readFileSync(files[0]), p=JSON.parse(pb), rec=load(files[1])
    const expectedReceipt={...local,rawReportSha256:hash,localReceiptSha256:sha(localBytes),command:local.command.map(s=>s.startsWith('--outputFile=')?'--outputFile=<isolated-report>':s),
      projection:files[0],projectionSha256:sha(pb)}
    delete expectedReceipt.reportSha256;assert.deepEqual(rec,expectedReceipt)
    assert.equal(p.kind,'canvasspec-named-assertion-projection@1');assert.equal(p.rawReportSha256,hash);assert.equal(p.testResults.length,97)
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
    for(const [k,r] of Object.entries(m)) before.revisions[k]={implementation:r.implementation,verificationLayers:['unit'],tests:r.tests,gaps:r.gaps,receipt:files[1]}
    assert.deepEqual(load(files[2]),before)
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

function runBrowser(out,privateDir,qa){
  assert.match(qa,/^[0-9a-f]{40}$/)
  const head=git('rev-parse','HEAD').trim()
  const stats={schema:'af-d4-browser-only-v1',product:head,tree:locked.tree,qaCommit:qa,layer:'L1 Chromium + synthetic host only',
    windowsNativeEntryAcceptance:false,humanAcceptance:false,lockSHA256:locked.lock,browserScriptSHA256:locked.browser,
    expectedContexts:28,expectedCoreContexts:24,historyEnvelopeExtraContexts:4,cases:[],wrapperPassed:false}
  const file=path.join(out,'browser-status.json')
  let phase='preflight'
  const cases=[
    ['base',null],['history','U11 L1 history clone V1 against V2 -> V3, metadata-only clone contract'],
    ['malformed-receipt','malformed exact receipt fails closed, explicit readback only'],
    ['receipt-recovery','pre-B CAS conflict, withdrawn, lost preview and lost projected receipt'],
    ['extra','JSON + equal + B persisted projection conflict + read + replay only'],
    ['waiting','current gate and declared invalid draft, explicit observe-only reconciliation'],
    ['history-envelope','U11 L1 history clone V1 against V2 -> V3, metadata-only clone contract']
  ]
  const dimensions=[[1366,768,1],[1366,768,1.25],[1920,1080,1],[680,700,1]].map(x=>x.join('/')).sort()
  const keys=['unchanged','json','stale','projectionConflict','preview','apply','cancel','recover','inspect','paid','reruns',
    'failApplyReply','failPreviewReply','malformedExactInspect','failRecoverReply','prePublicationConflict','historyEnvelope',
    'cloneWrites','cloneCalls','denied','invalid','historyReads']
  try{
    checkSource()
    assert.equal(process.platform,'win32');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted')
    assert.equal(process.env.CANVAS_V2_ISOLATED_RUNNING,'1');assert.equal(process.env.GITHUB_SHA,head)
    assert.equal(sha(fs.readFileSync('scripts/acceptance/stage-revision-ui-browser.cjs')),locked.browser)
    stats.startClean=true;phase='browser'
    for(const [mode,label] of cases){
      const item={mode,exitCode:null,success:false,observations:[]}
      const log=path.join(privateDir,'browser-'+mode+'.private.log')
      const fd=fs.openSync(log,'wx')
      let proc
      try{proc=spawnSync(process.execPath,['scripts/acceptance/stage-revision-ui-browser.cjs',path.join(privateDir,'browser-output-'+mode)],{
        stdio:['ignore',fd,fd],windowsHide:true,env:{...process.env,D4_UI_CASE:mode==='history-envelope'?'history':mode,D4_UI_HISTORY_ENVELOPE:mode==='history-envelope'?'1':'0'}})}
      finally{fs.closeSync(fd)}
      item.exitCode=proc.status
      const bytes=fs.readFileSync(log);item.rawSHA256=sha(bytes)
      if(proc.status===0){
        try {
          const rows=bytes.toString('utf8').split(/\r?\n/).filter(l=>l.startsWith('{')).map(l=>JSON.parse(l))
            .filter(r=>r.w!==undefined||r.h!==undefined||r.z!==undefined)
          assert.equal(rows.length,4)
          assert.deepEqual(rows.map(r=>[r.w,r.h,r.z].join('/')).sort(),dimensions)
          for(const r of rows){
            if(label) assert.equal(r.case,label)
            else {assert.equal(r.level,'L1 synthetic host only');assert.deepEqual(r.errors,[])}
            assert.equal(r.counters.paid,0);assert.equal(r.counters.reruns,0)
            const counts={}
            for(const k of keys){
              if(!Object.hasOwn(r.counters,k))continue
              const value=r.counters[k];assert.ok(typeof value==='boolean'||(Number.isInteger(value)&&value>=0&&value<=1000));counts[k]=value
            }
            const observation={w:r.w,h:r.h,z:r.z,counters:counts}
            if(mode==='history'||mode==='history-envelope'){
              assert.equal(r.counters.historyEnvelope,mode==='history-envelope')
              assert.equal(r.counters.cloneWrites,1);assert.equal(r.counters.cloneCalls,2)
            }
            const stem=mode==='base'?'adoption':mode==='history'||mode==='history-envelope'?'history':mode==='receipt-recovery'?'receipt-recovery':null
            if(stem){
              const image=fs.readFileSync(path.join(privateDir,'browser-output-'+mode,stem+'-'+r.w+'-'+r.h+'-'+r.z+'.png'))
              assert.deepEqual(image.subarray(0,8),Buffer.from([137,80,78,71,13,10,26,10]))
              assert.equal(image.toString('ascii',12,16),'IHDR')
              observation.screenshot={sha256:sha(image),bytes:image.length,width:image.readUInt32BE(16),height:image.readUInt32BE(20)}
              assert.ok(observation.screenshot.width>0 && observation.screenshot.height>0)
            }
            item.observations.push(observation)
          }
          item.success=true
        }catch{item.observations=[];item.reason='MISSING_OR_INVALID_BROWSER_OBSERVATIONS'}
      }else item.reason='ORIGINAL_BROWSER_SCRIPT_FAILED'
      stats.cases.push(item)
      checkSource()
      fs.writeFileSync(file,json(stats))
    }
    phase='end-source'
    checkSource();stats.endClean=true
    stats.passedContexts=stats.cases.reduce((n,c)=>n+(c.success?c.observations.length:0),0)
    stats.wrapperPassed=stats.cases.every(c=>c.success)&&stats.passedContexts===28
    return stats.wrapperPassed?0:1
  }finally{
    if(!stats.wrapperPassed)stats.failedAt=phase
    fs.writeFileSync(file,json(stats))
  }
}

try{
  const [op,...a]=process.argv.slice(2)
  if(op==='mapping'&&a.length===1){checkSource();fs.writeFileSync(a[0],makeMapping(),{flag:'wx'})}
  else if(op==='history'&&a.length===3){checkSource();process.exitCode=require('./history-diag.cjs').execute(...a);checkSource()}
  else if(op==='record'&&a.length===4)process.exitCode=run(...a)
  else if(op==='browser'&&a.length===3)process.exitCode=runBrowser(...a)
  else throw new Error()
}catch{console.error('AF_D4_G1_FAILED_NO_VALID_RECEIPT');process.exitCode=1}
