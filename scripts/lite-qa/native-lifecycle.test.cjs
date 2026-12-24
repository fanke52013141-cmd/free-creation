'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const cp=require('node:child_process')
const fs=require('node:fs')
const path=require('node:path')
const os=require('node:os')
const {once}=require('node:events')
const h=require('./native-lifecycle.cjs')
test('unreturned operations have an enforced deadline; settled operations preserve result/error',async()=>{
  assert.equal(await h.deadline(Promise.resolve(42),1000,'test'),42)
  await assert.rejects(h.deadline(Promise.reject(Error('original')),1000,'test'),/original/)
  await assert.rejects(h.deadline(new Promise(()=>{}),15,'stuck inspector'),/stuck inspector timeout/)
})
test('diagnostics emit only known categories, never the stderr payload or credential',()=>{
  const input='MODULE_NOT_FOUND C:\\Users\\sensitive-path secret=not-a-credential-local-fixture'
  assert.deepEqual(h.classifyDiagnostic(input),['module-load'])
  assert.deepEqual(h.classifyDiagnostic('uncaught exception; SQLITE_BUSY EPERM'),['permissions','database','startup-error'])
  assert.deepEqual(h.classifyDiagnostic('unrecognized sensitive data'),[])
})
test('startup receipt admits only known stage/error codes, rejects stale and unrecognized values',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'fc-lite-receipt-test-'))
  try{
    const dir=path.join(root,'canvas-studio-lite-image')
    fs.mkdirSync(dir)
    const file=path.join(dir,'lite-startup.json'),started=Date.now()-3000
    const read=()=>h.startupReceipt('lite-image',started,'win32',{APPDATA:root})
    assert.deepEqual(read(),{status:'unavailable'})
    fs.writeFileSync(file,JSON.stringify({schema:1,steps:['identity','module-load'],failure:{stage:'database',kind:'SQLITE_BUSY'},ignored:'must never return'}))
    assert.deepEqual(read(),{status:'present',schema:1,steps:['identity','module-load'],failure:{stage:'database',kind:'SQLITE_BUSY'}})
    fs.utimesSync(file,1,1)
    assert.deepEqual(read(),{status:'stale'})
    fs.writeFileSync(file,JSON.stringify({schema:1,steps:['identity','not-a-credential-local-fixture']}))
    assert.deepEqual(read(),{status:'invalid'})
    fs.writeFileSync(file,JSON.stringify({schema:1,steps:['identity'],failure:{stage:'database',kind:'unknown'}}))
    assert.deepEqual(read(),{status:'invalid'})
    fs.writeFileSync(file,'x'.repeat(12289))
    assert.deepEqual(read(),{status:'invalid'})
    assert.deepEqual(h.startupReceipt('unknown',started,'win32',{APPDATA:root}),{status:'unavailable'})
  }finally{fs.rmSync(root,{recursive:true,force:true})}
})
test('startup failure receipt aborts a real wait; startup success cannot replace that wait',async()=>{
  const failure={status:'present',schema:1,steps:['identity'],failure:{stage:'module-load',kind:'MODULE_NOT_FOUND'}}
  await assert.rejects(h.withStartupFailure(new Promise(()=>{}),()=>failure,10),/native startup failed: module-load \/ MODULE_NOT_FOUND/)
  const ready={status:'present',schema:1,steps:['window-shown']}
  assert.equal(await h.withStartupFailure(Promise.resolve('actual Playwright Page result'),()=>ready,10),'actual Playwright Page result')
  await assert.rejects(h.withStartupFailure(new Promise((_,reject)=>setTimeout(()=>reject(Error('real UI timeout')),25)),()=>ready,10),/real UI timeout/)
})
test('cleanup kills only its freshly launched process; already departed process is idempotent',async()=>{
  // This own child is the only process targeted by this test, never an arbitrary
  // PID or process name. POSIX detached group matches Playwright launch semantics.
  const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:process.platform!=='win32',stdio:'ignore',windowsHide:true})
  await once(child,'spawn')
  try{
    assert.ok(h.isLive(child))
    assert.equal(await h.terminateOwned(child),'force-stopped')
    assert.equal(h.isLive(child),false)
    assert.equal(await h.terminateOwned(child),'already-exited')
  }finally{if(h.isLive(child))child.kill('SIGKILL')}
})
