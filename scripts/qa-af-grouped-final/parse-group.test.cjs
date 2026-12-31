'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path')
const {validatePlan,parseGroup,projectSafeFiles}=require('./parse-group.cjs')
const plan=require('./group-plan.json'),root=process.cwd(),g=plan.groups.find(g=>g.id==='core')
const fixture=()=>({success:true,numTotalTests:56,numPassedTests:56,numFailedTests:0,numPendingTests:0,numTodoTests:0,numTotalTestSuites:7,numPassedTestSuites:7,numFailedTestSuites:0,numPendingTestSuites:0,testResults:g.files.map(p=>({name:path.join(root,p),status:'passed',assertionResults:plan.requiredNames[p].map(fullName=>({fullName,status:'passed',failureMessages:[],duration:1}))}))})
test('prior source name manifest pins original 41 files, 9 new main files and exact gateway ratio test file, never pass data',()=>validatePlan(plan))
test('exact synthetic parser control, not an actual business run',()=>assert.equal(parseGroup(JSON.stringify(fixture()),root,g,plan).passed,56))
for(const [key,mutate] of Object.entries({missing:v=>v.testResults.pop(),renamed:v=>v.testResults[0].assertionResults[0].fullName='other',duplicate:v=>v.testResults[0].assertionResults[0]=v.testResults[0].assertionResults[1],skip:v=>v.numPendingTests++,reduced:v=>v.numPassedTests--,unsafe:v=>v.testResults[0].assertionResults[0].fullName='sk-'+'x'.repeat(30),otherFile:v=>v.testResults[0].name=path.join(root,'test/foreign.test.ts'),failed:v=>v.testResults[0].assertionResults[0].status='failed',rawMessage:v=>v.testResults[0].assertionResults[0].failureMessages=['synthetic-failure']})){
 test('reject '+key,()=>{const v=fixture();mutate(v);assert.throws(()=>parseGroup(JSON.stringify(v),root,g,plan))})
}

test('unreviewed dynamic labels are never emitted; fixed reviewed set retains its names',()=>{
 const known=Object.keys(plan.requiredNames)[0], dynamic=plan.groups.at(-1).files[0]
 const observed='synthetic arbitrary dynamic label'
 const result=projectSafeFiles([{path:known,names:plan.requiredNames[known]},{path:dynamic,names:[observed]}],plan)
 assert.deepEqual(result[0].names,plan.requiredNames[known].toSorted())
 assert.equal(result[1].count,1);assert.match(result[1].namesSha256,/^[0-9a-f]{64}$/)
 assert.equal('names' in result[1],false);assert(!JSON.stringify(result).includes(observed))
})

test('hashed-only exact old names reject same-count substitutions without disclosing names',()=>{
 const projected=structuredClone(plan)
 const f=projected.groups.find(g=>g.id==='E2-geometry-static').files[0]
 const crypto=require('node:crypto'),group={id:'hash-control',files:[f]},hash=n=>crypto.createHash('sha256').update(n).digest('hex')
 projected.requiredNameDigests[f]={mode:'exact',namesSha256:[hash('private synthetic fixed title')]};projected.requiredCounts[f]=1
 const report={success:true,numTotalTests:1,numPassedTests:1,numFailedTests:0,numPendingTests:0,numTodoTests:0,numTotalTestSuites:1,numPassedTestSuites:1,numFailedTestSuites:0,numPendingTestSuites:0,testResults:[{name:path.join(root,f),status:'passed',assertionResults:[{fullName:'private synthetic fixed title',status:'passed',failureMessages:[],duration:1}]}]}
 const parsed=parseGroup(JSON.stringify(report),root,group,projected)
 assert.equal(parsed.passed,1);assert(!JSON.stringify(projectSafeFiles(parsed.files,projected)).includes('private synthetic fixed title'))
 report.testResults[0].assertionResults[0].fullName='replaced title'
 assert.throws(()=>parseGroup(JSON.stringify(report),root,group,projected))
})
