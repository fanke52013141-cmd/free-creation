'use strict'
const path = require('node:path')
const fs = require('node:fs')
const crypto = require('node:crypto')
const assert = require('node:assert/strict')
const scope = ['cli','mcp','desktop','reopen','chain']
const cases = new Map([
  ['test/flow-selective-refresh-resume-transport.test.ts',scope.map(k=>'D5 actual C4 transport '+k+' preserves new wait, native scope, fixed input and no resend')],
  ['test/flow-selective-refresh-ui.test.ts',[
    'only an exact selected scope, necessary prerequisites and verified quote may be reviewed',
    'a partial result never pretends the retained stale work completed or accepts an unrelated operation',
    'discovery cannot move unrelated historical bindings into the selected scope',
    'an admitted waiting scope retains proven historical rows without making them selectable',
    'opaque locator only, exact scope and no silent overwrite; human wait compares all three fields',
  ]],
  ['test/flow-selective-refresh-resume-registry.test.ts',[
    'registers strict discover and exact C4 resume across the same CLI/MCP/IPC contract',
    'allows one exact new C4 wait, never a client supplied decision or terminal wait payload',
  ]],
])
const modes=['partial','recovery','blocked','human']
const viewports=[[1366,768,1],[1366,768,1.25],[1920,1080,1],[680,700,1]]
const same=(actual,expected)=>assert.deepEqual(actual,expected)
function parseSuite(raw,root) {
  const suite=JSON.parse(raw)
  same(suite.success,true)
  same([suite.numTotalTests,suite.numPassedTests,suite.numFailedTests,suite.numPendingTests,suite.numTodoTests],[12,12,0,0,0])
  const names=suite.testResults.map(r=>path.relative(root,r.name).split(path.sep).join('/'))
  same(names.toSorted(),[...cases.keys()].toSorted())
  for(const [idx,row] of suite.testResults.entries()){
    same(row.status,'passed')
    same(row.assertionResults.map(a=>a.title).toSorted(),cases.get(names[idx]).toSorted())
    for(const a of row.assertionResults){
      same(a.status,'passed');same(a.failureMessages,[]);assert(Number.isFinite(a.duration) && a.duration>=0)
    }
  }
  return {files:names.length,passed:12,failed:0,skipped:0,
    serviceDispatchAndRebind:5,rendererUnit:5,registry:2,realProtocolSmoke:false}
}
function parseBrowser(raw,mode){
  assert(modes.includes(mode))
  const rows=raw.split(/\r?\n/).filter(l=>l.startsWith('{')).map(l=>JSON.parse(l))
  same(rows.length,4)
  same(rows.map(r=>[r.w,r.h,r.z]),viewports)
  for(const r of rows){
    same(r.case,mode);same(r.level,'L1 synthetic host only')
    same(r.calls.paid,0);same(r.calls.legacy,0)
    const count={partial:[2,0,0],recovery:[1,1,0],blocked:[0,0,0],human:[1,0,1]}[mode]
    same([r.calls.apply,r.calls.recover,r.calls.resume],count);if(mode!=='human')same(r.calls.executed,mode==='blocked'?[]:['prep','board'])
  }
  return {mode,viewports:4,layer:'Chromium + production React / synthetic host'}
}
function verifyScreens(dir,mode) {
  assert(modes.includes(mode))
  const expected=new Map()
  for(const [w,h,z] of viewports) {
    const view=w+'-'+h+'-'+z+'.png'
    if(mode!=='human')expected.set(mode+'-history-'+view,[w,h,z])
    expected.set((mode==='blocked'?'blocked-':mode+'-plan-')+view,[w,h,z])
  }
  const files=fs.readdirSync(dir).filter(n=>n.endsWith('.png')).sort()
  same(files,[...expected.keys()].sort())
  return files.map(name=>{
    const [w,h,z]=expected.get(name), raw=fs.readFileSync(path.join(dir,name))
    assert(raw.length>100 && raw.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))
    same(raw.subarray(12,16).toString('ascii'),'IHDR')
    for(const [n,o] of [[w,16],[h,20]]){const fp=Math.floor(n/z)*z;assert([Math.floor(fp),Math.round(fp),Math.ceil(fp)].includes(raw.readUInt32BE(o)))}
    same(raw.subarray(raw.length-8,raw.length-4).toString('ascii'),'IEND')
    return {name,sha256:crypto.createHash('sha256').update(raw).digest('hex')}
  })
}
module.exports={cases,modes,viewports,parseSuite,parseBrowser,verifyScreens}
