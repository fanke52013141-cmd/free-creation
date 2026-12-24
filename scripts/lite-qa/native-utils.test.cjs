'use strict'
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const h=require('./native-utils.cjs')
const {childEnvironment,formatFailure}=require('../test-lite-package.cjs')
test('two distinct positive allowlists: reject unknown, missing, duplicate, extra nodes',()=>{
  for(const [key,count] of [['lite-image',10],['lite-media',19]]){
    const n=h.expectedLabels(key);assert.equal(n.length,count);assert.equal(new Set(n.map(t=>h.typeIds[t])).size,count);h.checkPalette(key,[...n].reverse())
    for(const invalid of [[...n.slice(1)],[...n,'待办'],[...n.slice(1),n[1]]])assert.throws(()=>h.checkPalette(key,invalid))
  }
  assert.throws(()=>h.expectedLabels('full'))
})
test('native executable CLI rejects missing duplicate and relative args',()=>{
  const exe=path.resolve('x.exe'),args=['--profile','lite-image','--executable',exe,'--evidence','check']
  assert.equal(h.parseArgs(args).executable,exe);assert.throws(()=>h.parseArgs([...args,'--profile','lite-media']));assert.throws(()=>h.parseArgs(args.slice(0,4)));assert.throws(()=>h.parseArgs(['--profile','lite-image','--executable','x','--evidence','check']))
})
test('native runner guard: never accept Linux dev shell or unspecified customers',()=>{
  for(const platform of ['win32','darwin']){
    assert.throws(()=>h.assertLab(platform,{}));assert.throws(()=>h.assertLab(platform,{GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'self-hosted'}))
    h.assertLab(platform,{GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted'})
  }
  assert.throws(()=>h.assertLab('linux',{FC_LITE_QA_EPHEMERAL_HOST:'1'}))
})
test('asset path requires exact project containment and nonempty actual file',()=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'fc-lite-path-'))
  try{
    fs.mkdirSync(path.join(temp,'projects/p/media'),{recursive:true});fs.writeFileSync(path.join(temp,'projects/p/media/one'),'x');fs.writeFileSync(path.join(temp,'projects/p/two'),'x')
    assert.equal(h.assetPath(temp,'p',{path:'projects/p/media/one'}),fs.realpathSync(path.join(temp,'projects/p/media/one')))
    assert.throws(()=>h.assetPath(temp,'p',{path:'projects/q/media/one'}));assert.throws(()=>h.assetPath(temp,'p',{path:'projects/p/media/../two'}))
  }finally{fs.rmSync(temp,{recursive:true,force:true})}
})
test('real checked-in raster decodes dimensions (no generated customer content)',()=>{
  const png=fs.readFileSync(path.join(__dirname,'../../qa-fixtures/media/images/I-GRID2.png'))
  const [w,hgt]=h.pngSize(png);assert.ok(w>=64&&hgt>=64);assert.throws(()=>h.pngSize(Buffer.alloc(32)))
})
test('does not forward API tokens / canvas test flags / code injection env, diagnostics redact sentinel',()=>{
  const env=childEnvironment();assert.ok(!Object.keys(env).some(k=>/TOKEN|API_KEY|NODE_OPTIONS|GITHUB_|CANVAS_/i.test(k)));assert.ok(!formatFailure(Error('Bearer sentinel')).includes('sentinel'));assert.ok(!formatFailure(Error('/Users/person/path')).includes('/Users'))
})
