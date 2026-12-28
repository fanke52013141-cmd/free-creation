'use strict'
// Run outside app.asar on the extracted official deliverable, not electron . or a dev server.
// node scripts/test-lite-package.cjs --profile lite-image|lite-media --executable <absolute .exe|.app> --evidence <directory>
const fs=require('node:fs')
const path=require('node:path')
const crypto=require('node:crypto')
const os=require('node:os')
const assert=require('node:assert/strict')
const {api,parseArgs,assertLab,checkPalette,nativeExecutable,assetPath,hash,typeIds}=require('./lite-qa/native-utils.cjs')
const {gatewayCase,until}=require('./lite-qa/gateway.cjs')
const {imageCases,mediaCases}=require('./lite-qa/media.cjs')
const {guiFileReuseViaGui}=require('./lite-qa/gui-file-reuse.cjs')
const {guiLibraryLifecycle,verifyLibraryReopened}=require('./lite-qa/gui-library-lifecycle.cjs')
const {runGuiMedia,checkGuiMediaProject}=require('./lite-qa/gui-media.cjs')
const {guiChatVision}=require('./lite-qa/gui-chat-vision.cjs')
const {guiAiViaGui}=require('./lite-qa/gui-ai.cjs')
const {checkGuiToapis,verifyToapisReopened}=require('./lite-qa/gui-toapis.cjs')
const {guiImageEditViaGui}=require('./lite-qa/gui-image-edit.cjs')
const {startGuiMediaProviderFixture,configureGuiMediaProviders,runGuiMediaProviders,checkGuiMediaProviderProject}=require('./lite-qa/gui-media-provider.cjs')
const {deadline,isLive,waitExited,terminateOwned,observe,startupReceipt,withStartupFailure}=require('./lite-qa/native-lifecycle.cjs')
const {renderErrorCodes,viewSnapshot,canvasExtent,readProjectAtHome,assertIndependentGraph}=require('./lite-qa/project-acceptance.cjs')
const {startGuiImageFixture,configureExactRelayViaGui,configureGuiImageProvider,generateViaGui,checkGuiImageProject,verifyGuiImageReopened,verifyExactRelayReopened}=require('./lite-qa/gui-image.cjs')
const {paidFreeImageTransformsViaGui,checkGuiCropSplitProject}=require('./lite-qa/gui-image-transforms.cjs')

function childEnvironment() {
  // Whitelist ordinary OS runtime variables. Do not leak CI, repo, provider or user credentials.
  const keep=/^(systemroot|windir|comspec|pathext|temp|tmp|tmpdir|home|homedrive|homepath|userprofile|username|user|appdata|localappdata|programdata|programfiles(?:\(x86\))?|commonprogramfiles(?:\(x86\))?|allusersprofile|processor_architecture|number_of_processors|lang|lc_all|os|__cf_user_text_encoding)$/i
  const out=Object.fromEntries(Object.entries(process.env).filter(([k])=>keep.test(k)))
  // Never pass an npm/CI toolchain or a globally installed FFmpeg to this app.
  out.PATH=process.platform==='win32' ? path.join(process.env.SystemRoot||'C:\\Windows','System32') : '/usr/bin:/bin'
  return out
}
function formatFailure(error){
  // Browser locator logs can contain complete snapshots, home paths and arguments. Report just
  // a safe stage identifier/error type publicly; private, local console gets a scrubbed first line.
  const line=String(error?.message||'error').split('\n')[0]
  return line.replace(/Bearer\s+[^\s]+/gi,'[redacted]').replace(/not-a-credential-local-fixture/g,'[fixture]').replace(/(?:[A-Za-z]:[\\/]|\/)[^\s;:,]+/g,'[path]').slice(0,180)
}
async function readPalette(page){
  const categories=page.locator('.node-palette .palette-category-item')
  await categories.first().waitFor()
  const found=new Map(),names=[]
  for(const category of await categories.all()){
    await category.focus()
    if(await category.getAttribute('aria-expanded')!=='true')await category.click()
    const nodes=page.locator('.palette-node-flyout .palette-node-item .palette-label')
    await nodes.first().waitFor()
    const group=await category.getAttribute('aria-label')
    for(const n of await nodes.allTextContents()){names.push(n.trim());found.set(n.trim(),group)}
  }
  return {names,found}
}
async function dropText(page, category, xFraction) {
  await page.getByRole('button',{name:category,exact:true}).click()
  const item=page.getByRole('button',{name:'添加文本节点',exact:true})
  const bb=await item.boundingBox(), wh=await page.evaluate(()=>[innerWidth,innerHeight])
  assert.ok(bb)
  await page.mouse.move(bb.x+bb.width/2,bb.y+bb.height/2);await page.mouse.down()
  await page.mouse.move(wh[0]*xFraction,wh[1]*.48,{steps:20});await page.mouse.up()
}
async function graphCase(page, groups){
  const cards=page.locator('.node-card-wrap').filter({has:page.locator('.node-card[data-node-type="text"]')})
  await dropText(page,groups.get('文本'),.37);await until(async()=>await cards.count()===1,'first text node')
  const first=await cards.first().getAttribute('data-node-id')
  await dropText(page,groups.get('文本'),.74);await until(async()=>await cards.count()===2,'second text node')
  const second=await cards.evaluateAll((els,id)=>els.find(el=>el.dataset.nodeId!==id)?.dataset.nodeId,first)
  const a=page.locator('.node-card-wrap[data-node-id='+JSON.stringify(first)+']').filter({has:page.locator('.node-card[data-node-type="text"]')})
  const b=page.locator('.node-card-wrap[data-node-id='+JSON.stringify(second)+']').filter({has:page.locator('.node-card[data-node-type="text"]')})
  const marker='PACKAGED-GRAPH-READBACK'
  await a.getByRole('button',{name:'输入文本'}).click()
  await a.locator('.node-textarea').fill(marker)
  await a.getByRole('button',{name:'保存文本'}).click()
  const p1=await a.locator('.port-dot.out[data-port-id="out-text"]').boundingBox()
  assert.ok(p1);await page.mouse.move(p1.x+p1.width/2,p1.y+p1.height/2);await page.mouse.down()
  await page.mouse.move(p1.x+p1.width/2+45,p1.y+p1.height/2,{steps:4})
  const p2=await b.locator('.port-dot.in[data-port-id="in-text"]').boundingBox()
  assert.ok(p2);await page.mouse.move(p2.x+p2.width/2,p2.y+p2.height/2,{steps:14});await page.mouse.up()
  await b.locator('.port-dot.in.connected[data-port-id="in-text"]').waitFor({state:'attached'})
  await b.hover()
  await b.getByRole('button',{name:'运行节点',exact:true}).click()
  await until(async()=>(await b.locator('.node-text-result-body').allTextContents()).includes(marker),'downstream readback')
  return {nodes:2,edges:1,downstreamReadback:true}
}
async function home(page){
  if(await page.locator('.canvas-page').isVisible()){
    await page.locator('.canvas-page .topbar-actions').getByRole('button',{name:'回到主页',exact:true}).click()
  }
  await page.locator('.project-home').waitFor()
}
async function start() {
  const opt=parseArgs(process.argv.slice(2))
  fs.mkdirSync(opt.evidence,{recursive:true})
  assert.ok(fs.readdirSync(opt.evidence).length===0,'Evidence directory must be empty')
  const summary={schema:1,sourceSha:process.env.LITE_SOURCE_SHA??null,profile:opt.profile,platform:process.platform,arch:process.arch,status:'running',checks:[],notCovered:['real paid vendor output or vendor account/credentials','live third-party text/image/video/audio model output (GUI supplier wires use isolated loopback or in-memory fixtures)','download trust warnings, signing and notarization from a fresh consumer account','iOS/iPadOS and non-native architectures']}
  const save=()=>fs.writeFileSync(path.join(opt.evidence,'summary.json'),JSON.stringify(summary,null,2)+'\n')
  const stages=['native-environment','cold-process-1','fresh-home-resource-library-model-settings','create-project-and-exclusive-palette','canvas-connect-run-and-readback','real-image-import-crop-split','create-every-allowed-node-and-read-from-disk','capture-find-and-reuse-library-asset-in-another-project','gui-library-create-revise-reuse','gui-file-import-reuse-reopen','local-provider-pi-queue-and-image-wires','gui-website-ai-process-and-chat','gui-chat-vision-recovery','gui-image-edit','gui-toapis-image-models',opt.profile==='lite-media'?'offline-video-frame-clip-audio-vad-timeline':'image-edition-has-no-media-runtime',...(opt.profile==='lite-media'?['gui-local-media-transforms-and-timeline','gui-video-and-speech-generation']:[]),'save-duplicate-independent-project','cold-process-2','cold-process-3']
  let app,page,identity,dataRoot,lastStage,launchObserver,bootStarted,interaction,guiFixture,guiImageProject,exactRelay
  const rendererErrors=new Set()
  const rememberError=value=>{for(const code of renderErrorCodes(value))rendererErrors.add(code)}
  const phase=name=>{interaction=name;console.log('[native QA] '+name)}
  async function closeOwned(force=false){
    if(!app)return
    const child=launchObserver?.child??app.process()
    assert.ok(child,'local Electron ChildProcess missing during close')
    console.log('[native QA] '+(force?'cleanup':'close')+' owned process')
    try{
      if(force)return await terminateOwned(child)
      try{
        await deadline(app.close(),15000,'graceful Electron close')
        await deadline(waitExited(child),5000,'Electron child exit')
        return 'graceful'
      }catch(error){
        summary.cleanup=await terminateOwned(child)
        throw error
      }
    }finally{
      if(!isLive(child)){app=null;page=null;launchObserver=null}
    }
  }
  const evidence=async(name)=>{await page.screenshot({path:path.join(opt.evidence,name+'.png'),timeout:12000});return name+'.png'}
  async function check(name,fn){
    lastStage=name;interaction=null;rendererErrors.clear()
    const t=Date.now()
    console.log('[native QA] BEGIN '+name)
    try{
      const details=await deadline(fn(),name.startsWith('cold-process-')?220000:180000,'stage '+name)
      summary.checks.push({name,status:'passed',ms:Date.now()-t,...(details?{details}:{})})
      save()
      console.log('[native QA] PASS '+name+' '+(Date.now()-t)+'ms')
    }
    catch(e){summary.checks.push({name,status:'failed',ms:Date.now()-t,kind:e.name||'Error',reason:formatFailure(e)});save();throw e}
  }
  const source='Lite QA '+crypto.randomUUID().slice(0,8),copy=source+' copy',guiImageName=source+' GUI image'
  const extent=(expectedId=null,expectedGraph=false)=>canvasExtent(page,expectedId,expectedGraph)
  const open=async(name,expectedId=null,expectedGraph=false)=>{
    await home(page)
    await page.getByRole('button',{name:'打开项目 '+name,exact:true}).click()
    return await extent(expectedId,expectedGraph)
  }
  let toapis, guiLibrary, exe, id, cloneId, originalSha,sourceAssetId,modelsProject,modelNodeIds
  async function boot(n){
    const t=Date.now()
    bootStarted=t
    // Resolve all paths from the copied distribution, not the source checkout.
    app=await require('playwright')._electron.launch({executablePath:exe,cwd:path.dirname(exe),env:childEnvironment(),timeout:60000})
    launchObserver=observe(app)
    console.log('[native QA] launch '+n+' inspector connected; awaiting genuine firstWindow')
    const startup=()=>startupReceipt(opt.profile,bootStarted)
    page=await withStartupFailure(app.firstWindow({timeout:60000}),startup);page.setDefaultTimeout(20000)
    page.on('pageerror',error=>rememberError(error?.stack||error?.message))
    page.on('console',message=>{if(message.type()==='error')rememberError(message.text())})
    console.log('[native QA] launch '+n+' renderer created; awaiting workbench')
    await withStartupFailure(page.locator('.project-home, .canvas-page').first().waitFor({timeout:65000}),startup)
    assert.ok(page.url().startsWith('file:'),'expected local production renderer')
    const meta=await app.evaluate(({app,BrowserWindow})=>{
      const w=BrowserWindow.getAllWindows()[0];w.setBounds({x:0,y:0,width:1480,height:900});return {packaged:app.isPackaged,exec:process.execPath,resources:process.resourcesPath,appData:app.getPath('appData'),userData:app.getPath('userData'),sessionData:app.getPath('sessionData')}
    })
    assert.equal(meta.packaged,true);assert.equal(fs.realpathSync(meta.exec),exe)
    const profileRoot=path.join(meta.appData,'canvas-studio-'+opt.profile)
    assert.ok(fs.existsSync(path.join(profileRoot,'data','app.db')), 'profile-isolated database absent')
    assert.equal(path.resolve(meta.userData).toLowerCase(),path.resolve(profileRoot).toLowerCase(),'incorrect profile userData')
    assert.equal(path.resolve(meta.sessionData).toLowerCase(),path.resolve(profileRoot).toLowerCase(),'incorrect profile browser cache')
    assert.ok(!await page.getByRole('heading',{name:/激活|导入授权/}).count(),'unexpected product activation challenge')
    identity=meta;dataRoot=path.join(profileRoot,'data')
    return {coldStart:n,ms:Date.now()-t,packaged:true,isolatedProfile:true}
  }
  try {
    await check('native-environment',async()=>{assertLab(process.platform,process.env);exe=nativeExecutable(opt.executable);return {os:os.release()}})
    await check('cold-process-1',()=>boot(1))
    await check('fresh-home-resource-library-model-settings',async()=>{
      await home(page);assert.deepEqual(await api(page,'listProjects'),[],'refusing a nonempty customer database')
      assert.equal(await page.getByRole('button',{name:'复制 Agent 对接说明'}).count(),0)
      await page.getByRole('button',{name:'资源库',exact:true}).click();await page.locator('.library-page-header').waitFor();await evidence('01-library')
      await page.getByRole('button',{name:'返回项目列表'}).click()
      await page.getByRole('button',{name:'模型设置',exact:true}).click();await page.getByRole('dialog').first().waitFor()
      await page.keyboard.press('Escape');await page.getByRole('dialog').first().waitFor({state:'hidden'})
      phase('model settings: configure exact image relay and execute variable-size synthetic PNGs')
      exactRelay=await configureExactRelayViaGui(app,page,evidence,home,extent,dataRoot)
      phase('model settings: create actual custom loopback image-only provider')
      guiFixture=await startGuiImageFixture()
      const guiImageSettings=await configureGuiImageProvider(page,guiFixture,evidence)
      return {screenshot:'01-library.png',exactRelay,guiImageSettings}
    })
    await check('create-project-and-exclusive-palette',async()=>{
      await page.getByRole('button',{name:'新建项目',exact:true}).click();await page.getByPlaceholder('给这个项目起个名字').fill(source);await page.getByRole('button',{name:'创建项目',exact:true}).click();id=await extent()
      const {names}=await readPalette(page);checkPalette(opt.profile,names)
      assert.equal(await page.getByRole('button',{name:'打开节点流',exact:true}).count(),0)
      const restricted=await page.evaluate(isMedia=>{
        const absent=['agentFlow','getLicenseStatus','license','listTodos','ttsGenerate','convertVideoClay','separateVocals',...(isMedia?[]:['composeTimeline','soundAdjust','extractVideoFrame'])]
        return absent.filter(k=>k in window.api)
      },opt.profile==='lite-media')
      assert.deepEqual(restricted,[],'removed public API still exposed')
      return {nodes:names.sort(),count:names.length}
    })
    await check('canvas-connect-run-and-readback',async()=>{const {found}=await readPalette(page);const result=await graphCase(page,found);await evidence('02-connected');return {...result,screenshot:'02-connected.png'}})
    await check('real-image-import-crop-split',async()=>{const r=await imageCases(page,id,dataRoot);originalSha=r.originalSha;sourceAssetId=r.sourceAssetId;return r.metrics})
    await check('create-every-allowed-node-and-read-from-disk',async()=>{
      const scratch=source+' nodes'
      await home(page);await page.getByRole('button',{name:'新建项目',exact:true}).click()
      await page.getByPlaceholder('给这个项目起个名字').fill(scratch);await page.getByRole('button',{name:'创建项目',exact:true}).click()
      const pid=await extent()
      const {names,found}=await readPalette(page);checkPalette(opt.profile,names)
      for(const n of names){
        await page.getByRole('button',{name:found.get(n),exact:true}).click()
        // Keyboard activation uses the same public create action, not injected editor calls.
        await page.getByRole('button',{name:'添加'+n+'节点',exact:true}).press('Enter')
      }
      await home(page);const saved=await readProjectAtHome(page,pid)
      assert.deepEqual(saved.nodes.map(n=>n.type).sort(),names.map(n=>typeIds[n]).sort(),'not all requested node types persisted')
      modelNodeIds=Object.fromEntries(saved.nodes.map(n=>[n.type,n.id]))
      modelsProject=await open(scratch)
      assert.equal(modelsProject,pid)
      return {createdNodes:saved.nodes.length,allOnDisk:true}
    })
    await check('capture-find-and-reuse-library-asset-in-another-project',async()=>{
      const title='QA image '+crypto.randomUUID().slice(0,8)
      const resource=await api(page,'captureLibraryMedia',{projectId:id,mediaId:sourceAssetId,title})
      const found=await api(page,'searchLibrary',{query:title,limit:20})
      assert.ok(found.items.some(item=>item.id===resource.id && item.title===title))
      const inserted=await api(page,'materializeLibraryResource',{projectId:modelsProject,resourceId:resource.id,revisionId:resource.selectedRevisionId,componentIds:resource.components.map(c=>c.id)})
      assert.ok(inserted.assets.some(a=>hash(fs.readFileSync(assetPath(dataRoot,modelsProject,a)))===originalSha),'library reused bytes are missing or different')
      return {assetStored:true,resourceFound:true,materializedInOtherProject:true,identicalBytes:true}
    })
    await check('gui-library-create-revise-reuse',async()=>{
      guiLibrary=await guiLibraryLifecycle({page,home,extent,dataRoot,evidence})
      return {newResource:true,invalidInputRejected:true,revisionHistory:2,emptyAndFilteredSearch:true,latestRevisionReused:true}
    })
    await check('gui-file-import-reuse-reopen',()=>guiFileReuseViaGui({app,page,home,open,extent,readPalette,dataRoot,evidence}))
    await check('local-provider-pi-queue-and-image-wires',async()=>{
      const lowLevel=await gatewayCase(page,modelsProject,dataRoot,modelNodeIds)
      // Independent real-user flow. The old direct gateway cases must still
      // pass, but cannot substitute for configuring/running the visible node.
      phase('image GUI: create a new independent project')
      await home(page)
      await page.getByRole('button',{name:'新建项目',exact:true}).click()
      await page.getByPlaceholder('给这个项目起个名字').fill(guiImageName)
      await page.getByRole('button',{name:'创建项目',exact:true}).click()
      guiImageProject=await extent()
      phase('image GUI: choose added image model and click generate')
      const guiImageRun=await generateViaGui(page,guiFixture,evidence)
      phase('image GUI: save project and verify the real PNG and node record on disk')
      await home(page)
      const guiImageSaved=checkGuiImageProject(dataRoot,guiImageProject)
      return {...lowLevel,guiImageRun,guiImageSaved}
    })
    await check('gui-website-ai-process-and-chat',()=>guiAiViaGui({page,home,open,extent,readPalette,dataRoot,evidence}))
    await check('gui-chat-vision-recovery',()=>guiChatVision({page,home,extent,readPalette,dataRoot,evidence}))
    await check('gui-image-edit',()=>guiImageEditViaGui({app,page,home,open,extent,dataRoot,evidence}))
    await check('gui-toapis-image-models',async()=>{
      toapis=await checkGuiToapis({app,page,home,extent,dataRoot,evidence});return toapis
    })
    await open(source)
    if(opt.profile==='lite-media'){
      await check('offline-video-frame-clip-audio-vad-timeline',()=>mediaCases(page,id,dataRoot,identity.resources))
      await check('gui-local-media-transforms-and-timeline',async()=>{
      phase('media GUI: independent project and actual node controls')
      await home(page)
      await page.getByRole('button',{name:'新建项目',exact:true}).click()
      await page.getByPlaceholder('给这个项目起个名字').fill(source+' GUI media')
      await page.getByRole('button',{name:'创建项目',exact:true}).click()
      const guiMediaProject=await extent()
      const gui=await runGuiMedia(page,guiMediaProject,dataRoot,identity.resources,evidence)
      await home(page)
      const guiMedia=checkGuiMediaProject(dataRoot,guiMediaProject,gui)
      await open(source)
      return guiMedia
    })
      await check('gui-video-and-speech-generation',async()=>{
        const av=await startGuiMediaProviderFixture()
        try{
          await home(page)
          const config=await configureGuiMediaProviders(page,av,evidence)
          await home(page)
          await page.getByRole('button',{name:'新建项目',exact:true}).click()
          await page.getByPlaceholder('给这个项目起个名字').fill(source+' GUI providers')
          await page.getByRole('button',{name:'创建项目',exact:true}).click()
          const avProject=await extent()
          const receipt=await runGuiMediaProviders(page,avProject,dataRoot,av,evidence)
          await home(page)
          const guiProviders=checkGuiMediaProviderProject(dataRoot,avProject,receipt,av)
          await open(source)
          return {config,guiProviders}
        }finally{await av.close()}
      })
    } else await check('image-edition-has-no-media-runtime',async()=>{
      for(const bin of ['ffmpeg','ffmpeg.exe','ffprobe','ffprobe.exe']) assert.ok(!fs.existsSync(path.join(identity.resources,'bin',bin)),'media binary found in image edition')
    })
    await check('save-duplicate-independent-project',async()=>{
      phase('clone: source save and readback')
      await home(page)
      const stored=await readProjectAtHome(page,id)
      assert.equal(stored.nodes.length,2);assert.equal(stored.edges.length,1)
      const originalAssets=await api(page,'listMedia',id)
      phase('clone: submit real copy dialog')
      await page.getByRole('button',{name:'复制项目 '+source,exact:true}).click()
      await page.locator('#project-clone-form input').fill(copy)
      await page.getByRole('button',{name:'创建副本',exact:true}).click()
      await page.getByRole('button',{name:'打开项目 '+copy,exact:true}).waitFor()
      phase('clone: verify independent disk graph and media')
      const copies=(await api(page,'listProjects')).filter(p=>p.name===copy)
      assert.equal(copies.length,1,'copy project absent or duplicated')
      cloneId=copies[0].id
      const storedCopy=await readProjectAtHome(page,cloneId)
      assertIndependentGraph(stored,storedCopy)
      const assets=await api(page,'listMedia',cloneId)
      const originalIds=new Set(originalAssets.map(a=>a.id))
      assert.ok(assets.every(a=>!originalIds.has(a.id)),'clone reused original asset identity')
      const byteManifest=(pid,items)=>items.map(a=>a.kind+':'+hash(fs.readFileSync(assetPath(dataRoot,pid,a)))).sort()
      assert.deepEqual(byteManifest(cloneId,assets),byteManifest(id,originalAssets),'clone did not copy every original asset byte-for-byte')
      assert.ok(assets.some(a=>a.kind==='image' && hash(fs.readFileSync(assetPath(dataRoot,cloneId,a)))===originalSha),'clone did not copy original image bytes')
      // The storage receipt alone is NOT a pass; the actual copy must open
      // and render both text nodes and the connected input, then close cleanly.
      summary.cloneStorageReadback={nodes:2,edges:1,assets:assets.length,allBytesIdentical:true}
      save()
      phase('clone: open real copied workbench and verify rendered graph')
      assert.equal(await open(copy,cloneId,true),cloneId)
      await evidence('03-clone-graph')
      phase('clone: leave copied workbench and read graph again')
      await home(page)
      assertIndependentGraph(stored,await readProjectAtHome(page,cloneId))
      return {originalNodes:2,duplicateNodes:2,duplicateEdges:1,duplicateAssets:assets.length,separateProjectIds:true,renderedGraph:true,screenshot:'03-clone-graph.png'}
    })
    for(let n=2;n<=3;n++) {
      await check('cold-process-'+n,async()=>{
        await closeOwned()
        const details=await boot(n);const chosen=n===2?source:copy
        phase('cold-process-'+n+': reopen and render saved graph')
        const reopenedId=await open(chosen,n===2?id:cloneId,true);assert.equal(reopenedId,n===2?id:cloneId)
        await page.locator('.node-card[data-node-type="text"]').first().waitFor({state:'attached'})
        await home(page)
        const stored=await readProjectAtHome(page,reopenedId);assert.equal(stored.nodes.length,2);assert.equal(stored.edges.length,1)
        let guiImageReopened,guiImageTransforms,exactRelayReopened
        if(n===2){
          if(toapis){
            details.toapisReopened=[]
            for(const r of toapis.generated){await open(r.projectName,r.id);details.toapisReopened.push(await verifyToapisReopened(page,dataRoot,r))}
          }
          phase('cold-process-2: reopen both variable-size exact-relay generated PNGs')
          exactRelayReopened=[]
          for(const receipt of exactRelay.generated){
            assert.equal(await open(receipt.projectName,receipt.projectId),receipt.projectId)
            exactRelayReopened.push(await verifyExactRelayReopened(page,dataRoot,receipt,evidence))
          }
          phase('cold-process-2: reopen the actual GUI-generated image project')
          assert.equal(await open(guiImageName,guiImageProject),guiImageProject)
          guiImageReopened=await verifyGuiImageReopened(page,guiFixture,dataRoot,guiImageProject,evidence)
          phase('cold-process-2: actual image card continuation crop and grid split')
          const transforms=await paidFreeImageTransformsViaGui(page,opt.profile,evidence)
          await home(page)
          guiImageTransforms=checkGuiCropSplitProject(dataRoot,guiImageProject,transforms)
        }
        if(n===3){
          phase('cold-process-3: verify resource versions and reused text after restart')
          details.libraryReopened=await verifyLibraryReopened({page,home,open,dataRoot,evidence},guiLibrary)
          await closeOwned()
        }
        return {...details,reopened:true,nodes:2,edges:1,...(guiImageReopened?{guiImageReopened,guiImageTransforms,exactRelayReopened}:{})}
      })
    }
    assert.deepEqual(summary.checks.filter(c=>c.status==='passed').map(c=>c.name), stages,'incomplete acceptance evidence')
    summary.status='passed'
  }catch(err){
    summary.status='failed';summary.failedStage=lastStage
    console.error('FAILED',lastStage,formatFailure(err));process.exitCode=1
    if(interaction)summary.lastInteraction=interaction
    if(page&&!page.isClosed()){
      summary.failedView=await deadline(viewSnapshot(page),3000,'failure view probe').catch(()=>({unavailable:true}))
      summary.rendererErrors=[...rendererErrors].sort()
      summary.failureScreenshot=await evidence('99-failed-state').catch(()=>null)
    }
    if(launchObserver)summary.launch=await launchObserver.snapshot().catch(()=>({inspectorConnected:true,probe:'unavailable'}))
    // A startup receipt with only fixed error codes survives before firstWindow.
    if(bootStarted!==undefined && lastStage?.startsWith('cold-process-')){
      summary.startup=startupReceipt(opt.profile,bootStarted)
    }
    save()
  }finally{
    if(app)summary.cleanup=await closeOwned(true).catch(()=>({failed:true,reason:'OWNED_PROCESS_CLEANUP_FAILED'}))
    if(guiFixture)await deadline(guiFixture.close(),3000,'GUI image fixture close').catch(()=>{
      summary.status='failed';summary.fixtureCleanup='failed'
    })
    summary.notRun=stages.filter(name=>!summary.checks.some(c=>c.name===name))
    save()
    // After a failure only: do not leave Playwright, an unreturned IPC or
    // a fixture socket spinning until the outer 20-minute archive timeout.
    if(summary.status==='failed')process.exit(1)
  }
}
if(require.main===module) start().catch(err=>{console.error('QA harness:',formatFailure(err));process.exitCode=1})
module.exports={childEnvironment,formatFailure}
