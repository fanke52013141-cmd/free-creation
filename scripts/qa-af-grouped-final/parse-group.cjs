'use strict'
const assert=require('node:assert/strict'), path=require('node:path'), crypto=require('node:crypto')
const safeName=n=>typeof n==='string'&&n.length>0&&n.length<=1024&&!/[\r\n]|libfile_|Sentinel_|sk-[A-Za-z0-9_]{20,}|sk_tr_[A-Za-z0-9_]{12,}|\/workspace\/scratch\/|Authorization:\s*Bearer\s+/i.test(n)
const sourcePath=p=>/^test\/[\w./-]+\.test\.[cm]?[jt]sx?$/.test(p)&&!p.includes('..')
function validatePlan(plan){
 assert.equal(plan.schema,1);assert.equal(plan.groups.length,12)
 const files=plan.groups.flatMap(g=>{assert.match(g.id,/^[a-zA-Z0-9-]+$/);assert(g.files.length);return g.files})
 assert.equal(new Set(plan.groups.map(g=>g.id)).size,plan.groups.length)
 assert.equal(files.length,52);assert.equal(new Set(files).size,52);assert(files.every(sourcePath))
 assert.equal(Object.keys(plan.requiredNames).length,36);assert.equal(Object.keys(plan.requiredCounts).length,43)
 for(const [f,n] of Object.entries(plan.requiredNames)){assert(files.includes(f));assert(n.length&&n.every(safeName)&&new Set(n).size===n.length);assert.equal(plan.requiredCounts[f],n.length)}
 for(const [f,n] of Object.entries(plan.requiredCounts)){assert(files.includes(f)&&Number.isSafeInteger(n)&&n>0)}
 assert.equal(Object.values(plan.requiredNames).reduce((a,n)=>a+n.length,0),345)
 assert.equal(Object.keys(plan.requiredNameDigests).length,16)
 assert.equal(Object.values(plan.requiredNameDigests).reduce((s,x)=>s+x.namesSha256.length,0),328)
 for(const [f,req] of Object.entries(plan.requiredNameDigests)){
  assert(files.includes(f)&&!Object.hasOwn(plan.requiredNames,f))
  assert(['include','exact'].includes(req.mode)&&req.namesSha256.length>0)
  assert(req.namesSha256.every(x=>/^[a-f0-9]{64}$/.test(x))&&new Set(req.namesSha256).size===req.namesSha256.length)
  assert.equal(req.mode==='include',f==='test/node-ui-decisions.test.ts')
 }
 const byId=Object.fromEntries(plan.groups.map(g=>[g.id,g.files]))
 for(const [g,n] of Object.entries({core:56,'E20-original':55,d6:102,d7:100}))assert.equal(byId[g].reduce((a,p)=>a+plan.requiredCounts[p],0),n)
 assert.equal(plan.requiredCounts['test/flow-selective-refresh-resume-transport.test.ts'],5)
}
function parseGroup(raw,root,group,plan){
 const v=JSON.parse(raw)
 assert.equal(v.success,true);assert(v.numTotalTestSuites>=group.files.length)
 assert.equal(v.numPassedTestSuites,v.numTotalTestSuites);assert.equal(v.numFailedTestSuites+v.numPendingTestSuites,0)
 assert.equal(v.numTotalTests,v.numPassedTests);assert.equal(v.numFailedTests+v.numPendingTests+v.numTodoTests,0)
 assert.equal(v.testResults.length,group.files.length)
 const seen=new Set(),files=[]
 let total=0
 for(const row of v.testResults){
  const filename=path.relative(root,row.name).split(path.sep).join('/')
  assert(group.files.includes(filename)&&!seen.has(filename));seen.add(filename);assert.equal(row.status,'passed')
  const names=row.assertionResults.map(a=>a.fullName)
  assert(names.length&&new Set(names).size===names.length&&names.every(safeName))
  if(Object.hasOwn(plan.requiredNames,filename))assert.deepEqual(names.toSorted(),plan.requiredNames[filename].toSorted())
  if(Object.hasOwn(plan.requiredCounts,filename))assert.equal(names.length,plan.requiredCounts[filename])
  if(Object.hasOwn(plan.requiredNameDigests,filename)){
   const requirement=plan.requiredNameDigests[filename], actual=names.map(n=>crypto.createHash('sha256').update(n).digest('hex')).sort()
   if(requirement.mode==='exact')assert.deepEqual(actual,requirement.namesSha256.toSorted())
   else assert(requirement.namesSha256.every(h=>actual.includes(h)),'prior explicitly retained assertion name absent')
  }
  for(const a of row.assertionResults){assert.equal(a.status,'passed');assert.deepEqual(a.failureMessages,[]);assert(Number.isFinite(a.duration)&&a.duration>=0)}
  total+=names.length;files.push({path:filename,names})
 }
 assert.deepEqual([...seen].sort(),group.files.toSorted());assert.equal(v.numTotalTests,total)
 return {files:files.sort((a,b)=>a.path.localeCompare(b.path)),passed:total,failed:0,pending:0,todo:0}
}
function projectSafeFiles(files,plan){
 return files.map(file=>{
  assert(sourcePath(file.path)&&file.names.length&&file.names.every(safeName))
  const names=file.names.toSorted(),base={path:file.path,count:names.length,namesSha256:crypto.createHash('sha256').update(JSON.stringify(names)).digest('hex')}
  if(Object.hasOwn(plan.requiredNames,file.path)){
   assert.deepEqual(names,plan.requiredNames[file.path].toSorted())
   return {...base,names}
  }
  // Newly observed dynamic titles are count/hash only, never text in public.
  return base
 })
}
module.exports={validatePlan,parseGroup,projectSafeFiles,safeName,sourcePath}
