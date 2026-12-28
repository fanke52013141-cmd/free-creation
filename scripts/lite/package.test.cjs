'use strict'
const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), os=require('node:os'), path=require('node:path')
const {profile,platform,archiveName,archiveFolder,artifactName,findUnpacked,resources}=require('./profiles.cjs')
const {audit}=require('./packed-audit.cjs'), {fileDigest}=require('./archive.cjs')
const sha='1'.repeat(40)

test('all four native package cells remain unique while Mac image uses alternate Apple Silicon runner',()=>{
  const workflow=fs.readFileSync(path.join(__dirname,'../../.github/workflows/lite-packages.yml'),'utf8').replace(/\r\n/g,'\n')
  const block=workflow.match(/^ {6}matrix:\n {8}include:\n([\s\S]+?)(?=^ {4}env:\n)/m)
  assert.ok(block,'package workflow must use explicit native matrix cells')
  const cells=block[1].trimEnd().split(/(?=^ {10}- profile: )/m).filter(Boolean).map(row=>{
    const m=row.match(/^ {10}- profile: (lite-image|lite-media)\n {12}target: (windows-x64|macos-arm64)\n {12}runner: (\S+)\n {12}builder: (.+?)\n?$/)
    assert.ok(m,'invalid or extra native matrix cell')
    return m.slice(1)
  })
  assert.deepEqual(cells,[
    ['lite-image','macos-arm64','macos-26','--mac --arm64'],
    ['lite-image','windows-x64','windows-2025','--win --x64'],
    ['lite-media','macos-arm64','macos-15','--mac --arm64'],
    ['lite-media','windows-x64','windows-2025','--win --x64']
  ])
  assert.equal(new Set(cells.map(([id,target])=>artifactName(profile(id),target))).size,4)
  assert.match(workflow,/^ {6}fail-fast: false$/m)
  assert.match(workflow,/^ {4}needs: \[full-compatibility, package\]$/m)
  assert.match(workflow,/node scripts\/lite\/archive\.cjs\b/)
  assert.match(workflow,/\.platform\(\)!=='\$\{\{ matrix\.target \}\}'/)
})
function write(f,s='x'){fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,s)}
function fixture(t,id,host){
  const p=profile(id),arch=host==='win32'?'x64':'arm64',dir=fs.mkdtempSync(path.join(os.tmpdir(),'fcl-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const app=path.join(dir,p.product+(host==='darwin'?'.app':'')), res=resources(app,host), root=path.join(res,'app')
  for(const n of ['out/main/index.js','out/preload/index.js','out/renderer/index.html','resources/icon.png','node_modules/better-sqlite3/build/Release/better_sqlite3.node','node_modules/@napi-rs/canvas-xx/skia.xx.node'])write(path.join(root,n))
  write(path.join(root,'package.json'),JSON.stringify({name:'free-creation-'+p.id}))
  if(p.media){
    for(const t of ['ffmpeg','ffprobe'])write(path.join(res,'bin',t+(host==='win32'?'.exe':'')))
    write(path.join(res,'third-party/media-sources/SOURCES.sha256'));write(path.join(root,'resources/models/silero_vad.onnx'))
    write(path.join(root,'node_modules/onnxruntime-node/bin/napi-v6',host,arch,'onnxruntime_binding.node'))
  }
  return {app,res,root,p,options:{os:host,arch}}
}
test('four target filenames are distinct and revision bound',()=>{
  const keys=['lite-image','lite-media'].flatMap(id=>['windows-x64','macos-arm64'].map(os=>archiveName(profile(id),os,sha)))
  assert.deepEqual(keys,['FC-Win-Image-','FC-Mac-Image-','FC-Win-Media-','FC-Mac-Media-'].map(n=>n+sha.slice(0,12)))
  assert.deepEqual(['lite-image','lite-media'].flatMap(id=>['windows-x64','macos-arm64'].map(os=>artifactName(profile(id),os))),['FC-WI','FC-MI','FC-WM','FC-MM'])
  assert.equal(archiveFolder(profile('lite-image'),'windows-x64'),'FC-Image');assert.equal(archiveFolder(profile('lite-media'),'windows-x64'),'FC-Media')
  assert.equal(archiveFolder(profile('lite-image'),'macos-arm64'),profile('lite-image').product)
  assert.equal(profile('lite-image').product,'Free Creation Lite Image')
  assert.throws(()=>profile('full')); assert.throws(()=>platform('darwin','x64')); assert.throws(()=>archiveName(profile('lite-image'),'darwin',sha));assert.throws(()=>archiveName(profile('lite-image'),'windows-x64','HEAD'))
})
for(const id of ['lite-image','lite-media']) for(const host of ['win32','darwin']) test('payload audit '+id+'/'+host,t=>{const f=fixture(t,id,host);assert.ok(audit(f.app,f.p,f.options).installedFiles>=6)})
for(const host of ['win32','darwin'])test('missing FFprobe/ONNX native binding or wrong architecture blocks media '+host,t=>{
  const f=fixture(t,'lite-media',host)
  const probe=path.join(f.res,'bin',host==='win32'?'ffprobe.exe':'ffprobe')
  fs.unlinkSync(probe);assert.throws(()=>audit(f.app,f.p,f.options),/Missing/);write(probe)
  const root=path.join(f.root,'node_modules','onnxruntime-node','bin','napi-v6',host)
  const actual=path.join(root,f.options.arch,'onnxruntime_binding.node')
  const wrong=path.join(root,f.options.arch==='arm64'?'x64':'arm64','onnxruntime_binding.node')
  assert.notEqual(actual,wrong)
  fs.unlinkSync(actual);assert.throws(()=>audit(f.app,f.p,f.options),/Silero/)
  write(wrong);assert.equal(fs.existsSync(actual),false)
  assert.throws(()=>audit(f.app,f.p,f.options),/Silero/)
  write(actual);assert.ok(audit(f.app,f.p,f.options).installedFiles>=6)
})
test('opposite architecture path construction works with both native path separators',()=>{
  for(const adapter of [path.posix,path.win32]) {
    const root=adapter.join('tmp','node_modules','onnxruntime-node','bin','napi-v6','darwin')
    const correct=adapter.join(root,'arm64','onnxruntime_binding.node')
    const wrong=adapter.join(root,'x64','onnxruntime_binding.node')
    assert.notEqual(correct,wrong);assert.equal(adapter.basename(adapter.dirname(wrong)),'x64')
    assert.equal(adapter.basename(adapter.dirname(correct)),'arm64')
  }
})
test('unrelated data, CLI, activation entries and media-only runtimes rejected',t=>{
  const f=fixture(t,'lite-image','win32')
  for (const n of ['out/main/local-agent.js','out/preload/license.js','out/renderer/license.html','node_modules/test-pkg/credentials.json','node_modules/onnxruntime-node/bin/unused']){const target=path.join(f.root,n);write(target);assert.throws(()=>audit(f.app,f.p,f.options));fs.unlinkSync(target)}
  write(path.join(f.res,'bin/ffmpeg.exe')); assert.throws(()=>audit(f.app,f.p,f.options))
})
test('separate pristine builder directory checked, not mixed stale apps',t=>{
  const d=fs.mkdtempSync(path.join(os.tmpdir(),'fcl-')),p=profile('lite-image');t.after(()=>fs.rmSync(d,{recursive:true,force:true}))
  write(path.join(d,'win-unpacked',p.product+'.exe'))
  assert.equal(findUnpacked(d,p,'win32'),path.join(d,'win-unpacked'))
  write(path.join(d,'stale',p.product+'.exe'));assert.throws(()=>findUnpacked(d,p,'win32'))
})
test('streamed checksum exactly matches known contents',async t=>{
  const f=fixture(t,'lite-image','darwin'), file=path.join(f.root,'data');write(file,'abc');assert.equal(await fileDigest(file),'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})
test('empty, stale or wrong-platform acceptance receipts cannot certify an archive',()=>{
  const {checkReceipt}=require('./archive.cjs')
  const f={status:'passed',profile:'lite-image',platform:'win32',arch:'x64',checks:[]}
  assert.throws(()=>checkReceipt(f,profile('lite-image'),'win32','x64'))
  assert.throws(()=>checkReceipt({...f,status:'failed'},profile('lite-media'),'darwin','arm64'))
})
function nativeFixture(id,platform,arch){
    const p=profile(id), names=['native-environment','cold-process-1','fresh-home-resource-library-model-settings',
      'create-project-and-exclusive-palette','canvas-connect-run-and-readback','real-image-import-crop-split',
      'create-every-allowed-node-and-read-from-disk','capture-find-and-reuse-library-asset-in-another-project','gui-library-create-revise-reuse',
      'local-provider-pi-queue-and-image-wires',p.media?'offline-video-frame-clip-audio-vad-timeline':'image-edition-has-no-media-runtime',
      'save-duplicate-independent-project','cold-process-2','cold-process-3','gui-file-import-reuse-reopen','gui-website-ai-process-and-chat','gui-chat-vision-recovery','gui-image-edit','gui-toapis-image-models',...(p.media?['gui-local-media-transforms-and-timeline','gui-video-and-speech-generation']:[])]
    assert.equal(names.length,p.media?21:19)
    const checked={
      'gui-chat-vision-recovery':{twoFloatingWindowsIsolated:true,floatingDraftAndTitleRestored:true,projectSwitchClearsFloatingChats:true,decodedCompactImageThumbnails:2,floatingNavigationRequests:0,blockedImageDraftPreserved:true,blockedRequests:0,verifiedImageInRequestMatchesFile:true,newTextSessionIsolated:true,retryReviewRequired:true,declinedRetryRequests:0,failedTurnRecoveredWithoutDuplicate:true,wire:{textVerified:1,visionTextVerified:1,visionVerified:1,visionSent:1,freshText:1,failedText:1,retriedText:1,invalid:0}},
      'gui-library-create-revise-reuse':{newResource:true,invalidInputRejected:true,revisionHistory:2,latestRevisionReused:true},
      'cold-process-3':{libraryReopened:{favoritePersisted:true,unfavoriteFiltered:true,reopened:true}},
      'gui-website-ai-process-and-chat':{actualGuiAiProcess:true,actualGuiDialogue:true,chatTurns:2,reopened:true,persistedResults:true,wire:{validation:1,process:1,chat:2,invalidWire:0,unexpected:0,badAuth:0}},
    }
    const receipt={status:'passed',profile:id,platform,arch,sourceSha:sha,checks:names.map(name=>({name,status:'passed',details:checked[name]}))}
  return {p,names,receipt,checked}
}
test('accepts all original plus expanded real native QA names, rejects any missing or duplicate result',()=>{
  const {checkReceipt}=require('./archive.cjs')
  for(const id of ['lite-image','lite-media']){
    const {p,names,receipt,checked}=nativeFixture(id,'darwin','arm64')
    for(const [name,fields] of Object.entries(checked)){
      for(const key of Object.keys(fields)){
        const incomplete=structuredClone(receipt);delete incomplete.checks.find(x=>x.name===name).details[key]
        assert.throws(()=>checkReceipt(incomplete,p,'darwin','arm64'),/Missing native GUI proof/)
      }
    }
    checkReceipt(receipt,p,'darwin','arm64')
    for(const missing of names)assert.throws(()=>checkReceipt({...receipt,checks:receipt.checks.filter(c=>c.name!==missing)},p,'darwin','arm64'))
    assert.throws(()=>checkReceipt({...receipt,checks:[...receipt.checks,receipt.checks[0]]},p,'darwin','arm64'))
  }
})

test('Mac native architecture check uses input-first lipo syntax and fails closed',()=>{
  const script=fs.readFileSync(path.join(__dirname,'build-media-tools.sh'),'utf8')
  assert.deepEqual(script.split(/\r?\n/).map(line=>line.trim()).filter(line=>line.startsWith('lipo ')),['lipo "$f" -verify_arch arm64'])
  assert.match(script,/^set -euo pipefail\r?$/m)
  assert.match(script,/^for t in ffmpeg ffprobe; do\r?\n  f=/m)
})

// Draft planner uses local synthetic bytes to test shipment integrity. No GitHub write or network call.
function draftFixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fc-lite-draft-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const qaDir=fs.mkdtempSync(path.join(os.tmpdir(),'fc-lite-qa-'));t.after(()=>fs.rmSync(qaDir,{recursive:true,force:true}))
  const env={LITE_QA_RECEIPTS_DIR:qaDir,GITHUB_SHA:sha,GITHUB_REF:'refs/heads/lite/portable-test',GITHUB_EVENT_NAME:'push'}, zips=[]
  for(const id of ['lite-image','lite-media'])for(const target of ['windows-x64','macos-arm64']){
    const name=archiveName(profile(id),target,sha)+'.zip',zip=path.join(dir,name),bytes=Buffer.from('synthetic archive '+id+' '+target)
    const digest=require('node:crypto').createHash('sha256').update(bytes).digest('hex')
    write(zip,bytes);write(zip+'.sha256',digest+'  '+name+'\n')
    const meta={filename:name,sourceSha:sha,profile:id,target,sha256:digest,archiveBytes:bytes.length,nativeExtractedAcceptance:'passed'}
    const summary=JSON.stringify(nativeFixture(id,target==='windows-x64'?'win32':'darwin',target==='windows-x64'?'x64':'arm64').receipt)
    write(path.join(qaDir,'qa-'+id+'-'+target+'-'+sha,'summary.json'),summary)
    meta.acceptanceReceiptSHA256=require('node:crypto').createHash('sha256').update(summary).digest('hex')
    if(target==='windows-x64'){
      const folder=archiveFolder(profile(id),target)
      const pathBudget=require('./windows-consumer-paths.cjs').windowsConsumerPathBudget([{path:folder,directory:true},{path:folder+'/app.exe',directory:false}],profile(id),sha)
      meta.extractedBytes=bytes.length
      meta.windowsConsumerExtraction={powerShellBuiltIn:true,explorerBuiltIn:true,files:1,directories:0,bytes:bytes.length,treeSha256:digest,nativeLaunchSource:'explorer',testedPathPrefixChars:{powerShell:104,explorer:104},pathBudget}
    }
    if(target==='macos-arm64'){meta.extractedBytes=bytes.length;meta.macConsumerExtraction={nativeLaunchSource:'ditto',bytes:bytes.length,files:42,links:5,directories:12,treeSha256:digest}}
    write(zip.slice(0,-4)+'.json',JSON.stringify(meta))
    zips.push(zip)
  }
  return {dir,env,zips}
}
test('draft includes exactly four verified ZIP attachments, keeps checksum inputs and all hashes in notes',async t=>{
  const {prepareDraftRelease}=require('./release-draft.cjs'), f=draftFixture(t)
  const args=await prepareDraftRelease(f.dir,f.env)
  assert.deepEqual(args.slice(-4),f.zips)
  assert.equal(args.filter(a=>a.endsWith('.zip')).length,4)
  assert.ok(args.includes('--draft'));assert.equal(args[args.indexOf('--target')+1],sha)
  assert.ok(!args.some(a=>a.endsWith('.sha256')||a.endsWith('.json')||a==='--clobber'))
  const notes=fs.readFileSync(args[args.indexOf('--notes-file')+1],'utf8')
  assert.ok(notes.includes(sha));assert.ok(notes.includes('Actions artifacts'))
  assert.equal(fs.readdirSync(f.dir).length,13)
  for(const zip of f.zips){
    const r=JSON.parse(fs.readFileSync(zip.slice(0,-4)+'.json','utf8'))
    assert.ok(notes.includes(r.sha256));assert.ok(notes.includes(String(r.archiveBytes)));assert.ok(fs.existsSync(zip+'.sha256'))
  }
})
for(const bad of ['changed ZIP bytes','wrong SHA256 file','wrong source revision','failed native QA','wrong size','raw acceptance hashes differ','raw acceptance missing','rehashed nonpassing native evidence','rehashed other-candidate native evidence','missing metadata','extra stale ZIP','unapproved branch','non-push event','invalid revision'])test('reject before draft: '+bad,async t=>{
  const {prepareDraftRelease}=require('./release-draft.cjs'), f=draftFixture(t)
  const zip=f.zips[0],meta=zip.slice(0,-4)+'.json'
  const changeMetadata=patch=>write(meta,JSON.stringify({...JSON.parse(fs.readFileSync(meta,'utf8')),...patch}))
  switch(bad){
    case 'changed ZIP bytes': fs.appendFileSync(zip,'extra');break
    case 'wrong SHA256 file': write(zip+'.sha256','a'.repeat(64)+'  '+path.basename(zip));break
    case 'wrong source revision': changeMetadata({sourceSha:'2'.repeat(40)});break
    case 'failed native QA':changeMetadata({nativeExtractedAcceptance:'failed'});break
    case 'wrong size':changeMetadata({archiveBytes:999});break
    case 'raw acceptance hashes differ':changeMetadata({acceptanceReceiptSHA256:'a'.repeat(64)});break
    case 'raw acceptance missing':fs.unlinkSync(path.join(f.env.LITE_QA_RECEIPTS_DIR,'qa-lite-image-windows-x64-'+sha,'summary.json'));break
    case 'rehashed nonpassing native evidence':
    case 'rehashed other-candidate native evidence':{
      const raw=path.join(f.env.LITE_QA_RECEIPTS_DIR,'qa-lite-image-windows-x64-'+sha,'summary.json'),receipt=JSON.parse(fs.readFileSync(raw))
      if(bad.includes('nonpassing'))receipt.checks[0].status='failed';else receipt.sourceSha='2'.repeat(40)
      const bytes=JSON.stringify(receipt);write(raw,bytes);changeMetadata({acceptanceReceiptSHA256:require('node:crypto').createHash('sha256').update(bytes).digest('hex')});break
    }
    case 'missing metadata':fs.unlinkSync(meta);break
    case 'extra stale ZIP':write(path.join(f.dir,'past-build.zip'));break
    case 'unapproved branch':f.env.GITHUB_REF='refs/heads/main';break
    case 'non-push event':f.env.GITHUB_EVENT_NAME='workflow_dispatch';break
    case 'invalid revision':f.env.GITHUB_SHA='HEAD';break
  }
  await assert.rejects(()=>prepareDraftRelease(f.dir,f.env))
  assert.ok(!fs.existsSync(path.join(f.dir,'release-notes.md')))
})

for(const bad of ['missing extraction','missing powershell','missing explorer','not launched Explorer copy','mismatched file count','mismatched dir count','mismatched bytes','bad tree digest','short test path','oversized file','oversized folder','missing scenario','wrong scenario prefix'])test('refuse Windows draft without built-in-extractor coverage: '+bad,async t=>{
  const {prepareDraftRelease}=require('./release-draft.cjs'),f=draftFixture(t),meta=f.zips[0].slice(0,-4)+'.json'
  const r=JSON.parse(fs.readFileSync(meta,'utf8')),v=r.windowsConsumerExtraction,b=v.pathBudget
  switch(bad){
    case 'missing extraction':delete r.windowsConsumerExtraction;break
    case 'missing powershell':v.powerShellBuiltIn=false;break
    case 'missing explorer':v.explorerBuiltIn=false;break
    case 'not launched Explorer copy':v.nativeLaunchSource='7zip';break
    case 'mismatched file count':v.files++;break
    case 'mismatched dir count':v.directories++;break
    case 'mismatched bytes':v.bytes++;break
    case 'bad tree digest':v.treeSha256='bad';break
    case 'short test path':v.testedPathPrefixChars.explorer=80;break
    case 'oversized file':b.maxFilePath=260;break
    case 'oversized folder':b.maxDirectoryPath=248;break
    case 'missing scenario':b.scenarios.pop();break
    case 'wrong scenario prefix':b.scenarios[0].prefixCodeUnits++;break
  }
  write(meta,JSON.stringify(r));await assert.rejects(()=>prepareDraftRelease(f.dir,f.env),/Invalid Windows built-in extraction receipt/)
  assert.ok(!fs.existsSync(path.join(f.dir,'release-notes.md')))
})

for(const bad of ['source','bytes','links','digest'])test('refuse incomplete macOS bundle extraction receipt: '+bad,async t=>{
  const {prepareDraftRelease}=require('./release-draft.cjs'),f=draftFixture(t),meta=f.zips[1].slice(0,-4)+'.json'
  const r=JSON.parse(fs.readFileSync(meta,'utf8'))
  if(bad==='source')delete r.macConsumerExtraction
  else if(bad==='bytes')r.macConsumerExtraction.bytes++
  else if(bad==='links')r.macConsumerExtraction.links=0
  else r.macConsumerExtraction.treeSha256='invalid'
  write(meta,JSON.stringify(r));await assert.rejects(()=>prepareDraftRelease(f.dir,f.env),/Invalid macOS bundle extraction receipt/)
  assert.ok(!fs.existsSync(path.join(f.dir,'release-notes.md')))
})
