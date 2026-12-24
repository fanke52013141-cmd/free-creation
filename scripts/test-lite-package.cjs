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
    await page.getByRole('button',{name:'项目菜单',exact:true}).click()
    await page.getByRole('button',{name:'回到主页',exact:true}).click()
  }
  await page.locator('.project-home').waitFor()
}
async function start() {
  const opt=parseArgs(process.argv.slice(2))
  fs.mkdirSync(opt.evidence,{recursive:true})
  assert.ok(fs.readdirSync(opt.evidence).length===0,'Evidence directory must be empty')
  const summary={schema:1,profile:opt.profile,platform:process.platform,arch:process.arch,status:'running',checks:[],notCovered:['real paid vendor output or vendor account/credentials','manual AI node prompt configuration and chat UI send (packaged node/Pi gateway is exercised with a local fixture)','live TTS and video synthesis vendor acceptance','download trust warnings, signing and notarization from a fresh consumer account','iOS/iPadOS and non-native architectures']}
  const save=()=>fs.writeFileSync(path.join(opt.evidence,'summary.json'),JSON.stringify(summary,null,2)+'\n')
  const stages=['native-environment','cold-process-1','fresh-home-resource-library-model-settings','create-project-and-exclusive-palette','canvas-connect-run-and-readback','real-image-import-crop-split','create-every-allowed-node-and-read-from-disk','capture-find-and-reuse-library-asset-in-another-project','local-provider-pi-queue-and-image-wires',opt.profile==='lite-media'?'offline-video-frame-clip-audio-vad-timeline':'image-edition-has-no-media-runtime','save-duplicate-independent-project','cold-process-2','cold-process-3']
  let app,page,identity,dataRoot,lastStage
  const evidence=async(name)=>{await page.screenshot({path:path.join(opt.evidence,name+'.png'),timeout:12000});return name+'.png'}
  async function check(name,fn){
    lastStage=name
    const t=Date.now()
    try{const details=await fn();summary.checks.push({name,status:'passed',ms:Date.now()-t,...(details?{details}:{})});save()}
    catch(e){summary.checks.push({name,status:'failed',ms:Date.now()-t,kind:e.name||'Error',reason:formatFailure(e)});save();throw e}
  }
  const source='Lite QA '+crypto.randomUUID().slice(0,8),copy=source+' copy'
  const extent=async()=>{await page.locator('.canvas-page .tl-container').waitFor();const id=await page.locator('.canvas-page').getAttribute('data-local-agent-project');assert.ok(id);return id}
  const open=async(name)=>{await home(page);await page.getByRole('button',{name:'打开项目 '+name,exact:true}).click();return await extent()}
  let exe, id, cloneId, originalSha,sourceAssetId,modelsProject,modelNodeIds
  async function boot(n){
    const t=Date.now()
    app=await require('playwright')._electron.launch({executablePath:exe,env:childEnvironment(),timeout:60000})
    page=await app.firstWindow({timeout:60000});page.setDefaultTimeout(20000)
    await page.locator('.project-home, .canvas-page').first().waitFor({timeout:65000})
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
      return {screenshot:'01-library.png'}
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
      await home(page);const saved=await api(page,'openProject',pid)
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
    await check('local-provider-pi-queue-and-image-wires',()=>gatewayCase(page,modelsProject,dataRoot,modelNodeIds))
    await open(source)
    if(opt.profile==='lite-media')await check('offline-video-frame-clip-audio-vad-timeline',()=>mediaCases(page,id,dataRoot,identity.resources))
    else await check('image-edition-has-no-media-runtime',async()=>{
      for(const bin of ['ffmpeg','ffmpeg.exe','ffprobe','ffprobe.exe']) assert.ok(!fs.existsSync(path.join(identity.resources,'bin',bin)),'media binary found in image edition')
    })
    await check('save-duplicate-independent-project',async()=>{
      await home(page);const stored=await api(page,'openProject',id);assert.equal(stored.nodes.length,2);assert.equal(stored.edges.length,1)
      await page.getByRole('button',{name:'复制项目 '+source,exact:true}).click();await page.locator('#project-clone-form input').fill(copy);await page.getByRole('button',{name:'创建副本',exact:true}).click()
      cloneId=await open(copy);assert.notEqual(cloneId,id)
      await home(page)
      const storedCopy=await api(page,'openProject',cloneId);assert.equal(storedCopy.nodes.length,2);assert.equal(storedCopy.edges.length,1)
      const assets=await api(page,'listMedia',cloneId);assert.ok(assets.some(a=>a.kind==='image' && hash(fs.readFileSync(assetPath(dataRoot,cloneId,a)))===originalSha),'clone did not copy original image bytes')
      return {originalNodes:2,duplicateNodes:2,duplicateEdges:1,duplicateAssets:assets.length,separateProjectIds:true}
    })
    for(let n=2;n<=3;n++) {
      await app.close();app=null
      await check('cold-process-'+n,async()=>{
        const details=await boot(n);const chosen=n===2?source:copy
        const reopenedId=await open(chosen);assert.equal(reopenedId,n===2?id:cloneId)
        await page.locator('.node-card[data-node-type="text"]').first().waitFor({state:'attached'})
        const stored=await api(page,'openProject',reopenedId);assert.equal(stored.nodes.length,2);assert.equal(stored.edges.length,1)
        await home(page);return {...details,reopened:true,nodes:2,edges:1}
      })
    }
    assert.deepEqual(summary.checks.filter(c=>c.status==='passed').map(c=>c.name), stages,'incomplete acceptance evidence')
    summary.status='passed'
  }catch(err){
    summary.status='failed';summary.failedStage=lastStage
    console.error('FAILED',lastStage,formatFailure(err));process.exitCode=1
  }finally{
    if(app)await app.close().catch(()=>{})
    summary.notRun=stages.filter(name=>!summary.checks.some(c=>c.name===name))
    save()
  }
}
if(require.main===module) start().catch(err=>{console.error('QA harness:',formatFailure(err));process.exitCode=1})
module.exports={childEnvironment,formatFailure}
