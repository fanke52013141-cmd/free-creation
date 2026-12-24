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
test('asset path requires exact project containment and nonempty actual file',t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'fc-lite-path-'))
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}))
  const folder=path.join(temp,'projects','p','media')
  fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(path.join(folder,'one'),'x')
  fs.writeFileSync(path.join(temp,'projects','p','two'),'x');fs.writeFileSync(path.join(folder,'empty'),'')
  fs.mkdirSync(path.join(folder,'directory'))
  assert.equal(h.assetPath(temp,'p',{path:'projects/p/media/one'}),fs.realpathSync(path.join(folder,'one')))
  for(const invalid of ['projects/q/media/one','projects/p/media/../two','projects/p/media/./one',
    'projects/p/media/directory/../one','projects/p/media/..\\two','projects/p/media/empty',
    'projects/p/media/directory','projects/p/media/missing','projects/p/media/'])
    assert.throws(()=>h.assetPath(temp,'p',{path:invalid}))
  assert.throws(()=>h.assetPath(temp,'p/../p',{path:'projects/p/../p/media/one'}))
})
test('only the data-root alias is trusted; redirects inside the media tree or its parent cannot escape',t=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'fc-lite-alias-'))
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}))
  const data=path.join(temp,'actual'), alias=path.join(temp,'alias')
  const p=path.join(data,'projects','p','media'), q=path.join(data,'projects','q','media')
  const outside=path.join(temp,'outside'), sibling=path.join(data,'projects','p','media-extra')
  for(const dir of [p,q,outside,sibling]) {
    fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'one'),'x')
  }
  // Windows directory junctions and POSIX directory links need no file-link privileges.
  const link=(target,from)=>fs.symlinkSync(fs.realpathSync(target),from,process.platform==='win32'?'junction':'dir')
  link(data,alias)
  assert.equal(h.assetPath(alias,'p',{path:'projects/p/media/one'}),fs.realpathSync(path.join(p,'one')))
  for(const [name,dir] of [['other-project',q],['external',outside],['similar-prefix',sibling]]) {
    link(dir,path.join(p,name))
    assert.throws(()=>h.assetPath(alias,'p',{path:'projects/p/media/'+name+'/one'}),/escaped project/)
  }
  link(path.dirname(q),path.join(data,'projects','p-linked'))
  assert.throws(()=>h.assetPath(alias,'p-linked',{path:'projects/p-linked/media/one'}))
  const redirected=path.join(data,'projects','redirected');fs.mkdirSync(redirected)
  link(outside,path.join(redirected,'media'))
  assert.throws(()=>h.assetPath(alias,'redirected',{path:'projects/redirected/media/one'}),/folder redirected/)
})
test('real checked-in raster decodes dimensions (no generated customer content)',()=>{
  const png=fs.readFileSync(path.join(__dirname,'../../qa-fixtures/media/images/I-GRID2.png'))
  const [w,hgt]=h.pngSize(png);assert.ok(w>=64&&hgt>=64);assert.throws(()=>h.pngSize(Buffer.alloc(32)))
})
test('does not forward API tokens / canvas test flags / code injection env, diagnostics redact sentinel',()=>{
  const env=childEnvironment();assert.ok(!Object.keys(env).some(k=>/TOKEN|API_KEY|NODE_OPTIONS|GITHUB_|CANVAS_/i.test(k)));assert.ok(!formatFailure(Error('Bearer sentinel')).includes('sentinel'));assert.ok(!formatFailure(Error('/Users/person/path')).includes('/Users'))
})
