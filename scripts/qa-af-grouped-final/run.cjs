'use strict'
// Same-source Windows hosted isolated grouped regression. No user profile,
// paid services, original manual, private raw test log, or actual human consent.
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),crypto=require('node:crypto'),assert=require('node:assert/strict')
const {validatePlan,parseGroup,projectSafeFiles}=require('./parse-group.cjs')
const root=process.cwd(),pub=path.resolve(process.argv[2]),iso=path.resolve(process.argv[3]),pin=JSON.parse(fs.readFileSync(path.join(__dirname,'product-pin.json'),'utf8')),plan=JSON.parse(fs.readFileSync(path.join(__dirname,'group-plan.json'),'utf8'))
const git=(...a)=>cp.execFileSync('git',a,{cwd:root,encoding:'utf8'}).trim()
const sha=b=>crypto.createHash('sha256').update(b).digest('hex')
const allowed=['.github/workflows/qa-af-grouped-final.yml','scripts/qa-af-grouped-final/isolate.ps1','scripts/qa-af-grouped-final/product-pin.json','scripts/qa-af-grouped-final/group-plan.json','scripts/qa-af-grouped-final/parse-group.cjs','scripts/qa-af-grouped-final/parse-group.test.cjs','scripts/qa-af-grouped-final/run.cjs']
const record={schema:1,product:pin.commit,tree:pin.tree,qa:process.env.GITHUB_SHA,layer:'hosted Windows source-bound full-fixture Vitest, not manual/business/human approval',fixtureOnly:true,paidProvider:false,realNativeGui:false,humanApproval:'not-performed',groups:[]}
const publicFile=path.join(pub,'grouped-regression.json')
function write(){fs.writeFileSync(publicFile,JSON.stringify(record,null,2)+'\n')}
function checkSource(){
 assert.equal(git('rev-parse','HEAD'),process.env.GITHUB_SHA)
 assert.deepEqual(git('rev-list','--parents','-1','HEAD').split(/\s+/),[process.env.GITHUB_SHA,pin.commit])
 assert.equal(git('rev-parse',pin.commit+'^{tree}'),pin.tree)
 assert.equal(git('status','--porcelain','--untracked-files=all'),'')
 assert.deepEqual(git('diff','--name-status',pin.commit,'HEAD').split('\n').sort(),allowed.map(p=>'A\t'+p).sort())
 for(const [name,blob] of Object.entries(pin.productBlobs))assert.equal(git('rev-parse','HEAD:'+name),blob)
 assert.equal(sha(fs.readFileSync(path.join(__dirname,'group-plan.json'))),pin.planSha256)
}
try {
 assert.equal(process.platform,'win32');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted')
 assert.equal(process.env.CANVAS_V2_ISOLATED_RUNNING,'1');assert.equal(process.env.GITHUB_REF,'refs/heads/qa/af-grouped-final-'+pin.commit)
 assert.equal(fs.realpathSync(process.env.CANVAS_DATA_DIR),fs.realpathSync(path.join(iso,'data')))
 assert(!process.env.CANVAS_AGENT_USE_REAL_MODELS)
 validatePlan(plan);checkSource()
 assert(!fs.existsSync(publicFile));const isolation=JSON.parse(fs.readFileSync(path.join(pub,'isolation.json'),'utf8').replace(/^\uFEFF/,''))
 assert.equal(isolation.status,'active');assert.equal(isolation.sha,process.env.GITHUB_SHA)
 const privateDir=fs.mkdtempSync(path.join(iso,'af-grouped-private-'))
 record.status='running';write()
 for(const group of plan.groups){
  checkSource()
  const raw=path.join(privateDir,group.id+'.json'),stdout=path.join(privateDir,group.id+'.stdout'),stderr=path.join(privateDir,group.id+'.stderr')
  const result=cp.spawnSync(process.execPath,['scripts/run-vitest.cjs','run','--maxWorkers=1','--minWorkers=1','--reporter=default','--reporter=json','--outputFile.json='+raw,...group.files],{cwd:root,env:process.env,encoding:'utf8',windowsHide:true,maxBuffer:64<<20,timeout:900000})
  fs.writeFileSync(stdout,result.stdout||'');fs.writeFileSync(stderr,result.stderr||'')
  const gate={id:group.id,exit:Number.isInteger(result.status)?result.status:null,status:'failed',stdoutSha256:sha(fs.readFileSync(stdout)),stderrSha256:sha(fs.readFileSync(stderr)),errorCode:'UNVERIFIED_GROUP'}
  record.groups.push(gate)
  try{
   assert.equal(result.error,undefined);assert.equal(result.status,0)
   const bytes=fs.readFileSync(raw);gate.rawSha256=sha(bytes)
   // Projection restricted to expected file IDs and safe static test titles.
   const verified=parseGroup(bytes,root,group,plan)
   const safeFiles=projectSafeFiles(verified.files,plan)
   Object.assign(gate,{...verified,files:safeFiles})
   checkSource();gate.status='passed';delete gate.errorCode
  }catch{
   if(fs.existsSync(raw)){
    const bytes=fs.readFileSync(raw);if(!gate.rawSha256)gate.rawSha256=sha(bytes)
    try{
     const x=JSON.parse(bytes), n=['numTotalTests','numPassedTests','numFailedTests','numPendingTests','numTodoTests'].map(k=>x[k])
     if(n.every(v=>Number.isSafeInteger(v)&&v>=0&&v<=10000)&&n.slice(1).reduce((a,b)=>a+b,0)===n[0])gate.unverifiedCounts={total:n[0],passed:n[1],failed:n[2],pending:n[3],todo:n[4]}
    }catch{/* Raw provider/app diagnostics are never projected. */}
   }
   gate.errorCode='GROUP_EXIT_OR_EXACT_ASSERTION_MISMATCH'
   delete gate.files;delete gate.passed;delete gate.failed;delete gate.pending;delete gate.todo
  }
  write()
 }
 checkSource();record.status=record.groups.length===plan.groups.length&&record.groups.every(g=>g.status==='passed')?'passed':'failed';record.totalPassed=record.groups.filter(g=>g.status==='passed').reduce((s,g)=>s+g.passed,0)
 write();if(record.status!=='passed')process.exitCode=1
}catch{
 record.status='failed';record.errorCode='ISOLATION_OR_SOURCE_PIN_FAILED';write();process.exitCode=1
}
