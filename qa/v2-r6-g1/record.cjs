'use strict'
// QA only. Product's original recorder must return 0; this wrapper cannot mint a receipt.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const {createHash} = require('node:crypto'), {execFileSync,spawnSync} = require('node:child_process')
const assert = require('node:assert/strict')
const sha = b => createHash('sha256').update(b).digest('hex')
const locked = {tree:'3cce3ab7c01a371c805c9e8f98f0f77a56f49d7d',
  lock:'d56756e6961453ed0c1f23dcb0f171692025de423b8c4d5063b7a47ff8eb91c3',
  script:'02c47c28f7dbbb3d3aaa2e36b0ce91d95ea37df82d1df3867bb78659163d89b0',
  mapping:'0d0c603bc2022d2996fa7b849645aeda78f5d2662d4666db8926d7e75b47963d'}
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
  const rows=load(path.join(__dirname,'added-names.json')), touched=new Set()
  assert.equal(rows.length,103)
  for(const [spec,p,n] of rows){
    assert.ok(Object.hasOwn(m,spec)); assert.ok(/^test\/[\w/.-]+\.test\.[cm]?[jt]sx?$/.test(p)&&!p.includes('..'))
    assert.ok(typeof n==='string' && n.length<=1024 && !/[\r\n]/.test(n))
    assert.ok(fs.existsSync(p)); assert.ok(!m[spec].tests.some(t=>t.path===p&&t.name===n))
    m[spec].tests.push({path:p,name:n});touched.add(spec)
  }
  assert.equal(touched.size,3)
  for(const spec of touched) m[spec].gaps.push('新增 V07 物理拒绝证明、固定绑定投影/独立编辑、精确保存次数和失败控制仅以本候选真实命名回归为依据；适用的原生 Windows GUI/CLI/MCP、完整逐行清单及真人审批仍独立验证，不能凭旧候选或同进程单元签收。')
  const pairs=Object.values(m).flatMap(s=>s.tests)
  assert.deepEqual([Object.keys(m).length,pairs.length,new Set(pairs.map(t=>t.path)).size,new Set(pairs.map(t=>t.path+'\0'+t.name)).size],[24,367,81,279])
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
  const stats={schema:'v2-r6-g1-only-v1',product:head,tree:locked.tree,qaCommit:qa,windowsNativeEntryAcceptance:false,humanAcceptance:false,
    lockSHA256:locked.lock,mappingSHA256:locked.mapping,expectedFiles:81,expectedNames:279,specAssociations:367,recorderExit:null,wrapperPassed:false}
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
    assert.equal(report.numPassedTests,report.numTotalTests);assert.equal(report.testResults.length,81)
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
    assert.equal(p.kind,'canvasspec-named-assertion-projection@1');assert.equal(p.rawReportSha256,hash);assert.equal(p.testResults.length,81)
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
try{
  const [op,...a]=process.argv.slice(2)
  if(op==='mapping'&&a.length===1){checkSource();fs.writeFileSync(a[0],makeMapping(),{flag:'wx'})}
  else if(op==='record'&&a.length===4)process.exitCode=run(...a)
  else throw new Error()
}catch{console.error('V2_R6_G1_FAILED_NO_VALID_RECEIPT');process.exitCode=1}
