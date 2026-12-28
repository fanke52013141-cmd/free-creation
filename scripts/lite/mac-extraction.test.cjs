'use strict'
const test=require('node:test'), assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {macTree,verifyMacTree}=require('./mac-extraction.cjs')
test('ditto output must match all source bytes, bundle links and executable bits, not just a launchable signed .app',t=>{
  // Windows cannot create POSIX symlinks and doesn't preserve mode bits.
  if(process.platform==='win32')return t.skip('runs on the native macOS package jobs')
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lite-app-tree-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const file=(d,r)=>path.join(root,d,r)
  function init(d){
    fs.mkdirSync(file(d,'App.app/MacOS'),{recursive:true})
    fs.writeFileSync(file(d,'App.app/MacOS/App'),'macho example',{mode:0o755})
    fs.symlinkSync('MacOS/App',file(d,'App.app/App'))
    fs.writeFileSync(file(d,'SOURCE.txt'),'abc')
  }
  init('stage');init('copy');const before=macTree(file('stage',''))
  assert.deepEqual(verifyMacTree(file('copy',''),before),before)
  const check=(p,fn,undo)=>{fn(p);assert.throws(()=>verifyMacTree(file('copy',''),before));undo(p)}
  check(file('copy','SOURCE.txt'),p=>fs.writeFileSync(p,'abd'),p=>fs.writeFileSync(p,'abc'))
  check(file('copy','App.app/MacOS/App'),p=>fs.chmodSync(p,0o644),p=>fs.chmodSync(p,0o755))
  check(file('copy','App.app/App'),p=>{fs.unlinkSync(p);fs.symlinkSync('../SOURCE.txt',p)},p=>{fs.unlinkSync(p);fs.symlinkSync('MacOS/App',p)})
  fs.symlinkSync('../../stage/SOURCE.txt',file('copy','App.app/foreign'));assert.throws(()=>macTree(file('copy','')),/escapes/)
})
