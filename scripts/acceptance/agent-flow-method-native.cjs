// Real native Electron widgets, two separate CLI/MCP child transports. No approve, commit, run or authorization operation.
const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), os=require('node:os')
const {createServer}=require('node:http'), {spawnSync}=require('node:child_process'),{createHash,randomUUID}=require('node:crypto')
const {root,launchApp,cli,ok,startMcp,mcpOk}=require('./lib/e2e-transport.cjs')
const src='d7-source',dst='d7-target',off='d7-disabled',marker='SYNTHETIC_D7_SRC_784'
const appLabels={[src]:'D7 来源',[dst]:'D7 目标',[off]:'D7 关闭'}
const maskError=(error)=>String(error?.message||error).replace(/[\r\n]+/g,' ').slice(0,350)
const phase=name=>{if(process.env.D7_NATIVE_PHASE_FILE)fs.writeFileSync(process.env.D7_NATIVE_PHASE_FILE,name)}
function verifyStrings(value){const str=JSON.stringify(value);for(const forbidden of [marker,'d7-source','d7-method','http://127.0.0.1'])assert.ok(!str.includes(forbidden),'source data in portable projection')}
const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex')
// The common CLI helper creates a new outer key each call. For this receipt
// control invoke the same installed entry/transport with an explicit identical key.
function cliWithKey(dir,op,input,idempotencyKey){
  const request=path.join(dir,'qa-d7-input-'+randomUUID()+'.json')
  fs.writeFileSync(request,JSON.stringify({input,idempotencyKey}),{mode:0o600})
  try{
    const r=spawnSync(require('electron'),[path.join(root,'out','main','local-agent.js'),...op.split('.'),'--data-dir',dir,'--input-file',request],{
      env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8',windowsHide:true,timeout:90000
    })
    if(r.error)throw r.error
    const reply=JSON.parse(r.stdout)
    assert.ok(['completed','failed','unknown'].includes(reply?.status),'child CLI must return typed operation response')
    return reply
  }finally{fs.unlinkSync(request)}
}

async function main(seed,out,product,build){
  assert.equal(process.platform,'win32');assert.equal(process.arch,'x64')
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fc-d7-native-')), checks=[],ids=[]
  let received=0,app,mcp
  const server=createServer((_req,res)=>{received++;res.writeHead(400);res.end()})
  await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r)})
  const ctl=(phase)=>{
    const child=spawnSync(require('electron'),[seed,dir,phase,'http://127.0.0.1:'+server.address().port],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1',CANVAS_DATA_DIR:dir},stdio:'inherit',timeout:45000})
    if(child.error||child.status!==0)throw Error('D7_FIXTURE_'+phase+'_FAILED')
  }
  const record=(id,evidence)=>{checks.push({id,evidence});console.log('PASS:',id)}
  const result={kind:'D7-Windows-method-preview-L3',product,sourceBuiltOutput:build,windows:os.release(),arch:process.arch,checks,
    testDirectoryScope:'new per-run synthetic fixture',humanApproval:'not performed',liveProvider:'not used',outcome:'failed'}
  try{
    phase('seed')
    ctl('seed')
    const target=JSON.parse(fs.readFileSync(path.join(dir,'d7-synthetic-selection.json'),'utf8'))
    phase('app-launch')
    const session=await launchApp(dir,'[QA] D7 method preview only');app=session.app
    phase('mcp-start')
    mcp=await startMcp(dir,session,'full')
    const page=session.page;page.setDefaultTimeout(20000)
    const cliRaw=(op,input)=>cli(dir,op.split('.'),input)
    const go=async(id)=>{
      await page.getByRole('button',{name:'打开项目 '+appLabels[id],exact:true}).click()
      await page.getByRole('button',{name:'打开流程总览'}).waitFor()
      // Observing the same public preload read proves active + saved before
      // a wire operation, rather than sleeping or forging a project attachment.
      await page.waitForFunction(async({id,enabled})=>{
        if(!window.api?.flowStageFeature)return false
        const r=await window.api.flowStageFeature({projectId:id})
        return r.ok&&r.data.enabled===enabled
      },{id,enabled:id!==off},{timeout:20000})
    }
    const close=async(id)=>{const r=ok(await cliRaw('project.close',{projectId:id}),'close-'+id);assert.equal(r.closed,true)}
    const has=(v,path)=>path.split('.').reduce((m,k)=>m[k],v)
    phase('source-open')
    await go(src)
    phase('export-cli')
    const c=ok(await cliRaw('flowMethod.export',target.selector),'cli-export')
    phase('export-mcp')
    const m=mcpOk(await mcp.call('flowMethod.export',target.selector),'mcp-export')
    assert.deepEqual(c,m);assert.equal(c.methodPackage.format,'method-package-v1');verifyStrings(c.methodPackage)
    record('CLI and MCP exported the same source version', {hash:c.methodPackage.contentHash,slots:c.methodPackage.slots.length})
    phase('binding-build')
    const pkg=c.methodPackage,bindings=Object.fromEntries(pkg.slots.map(s=>[s.id,has(target.target,s.field)]))
    const badSlot=pkg.slots.find(s=>s.kind==='model'&&s.field.endsWith('expectedModelKey'));assert.ok(badSlot)
    const query=(id,tag)=>({projectId:id,requestId:'isolated-'+tag,methodPackage:pkg,bindings})
    phase('source-close');await close(src);phase('target-open');await go(dst)
    const oldReceipts=[]
    const doWire=async(surface)=>{
      const raw=async(op,input,k)=>surface==='cli'?(k?cliWithKey(dir,op,input,k):(await cliRaw(op,input)).response):await mcp.call(op,input,k)
      const exactOuterKey=Date.now()+':'+randomUUID()
      phase(surface+'-invalid')
      const q=query(dst,surface),bad=await raw('flowMethod.importPreview',{...q,requestId:q.requestId+'-bad',bindings:{...bindings,[badSlot.id]:'old::unavailable'}})
      assert.equal(bad?.status,'failed');assert.equal(bad.error.code,'METHOD_TARGET_BINDING_UNAVAILABLE')
      phase(surface+'-preview')
      const first=mcpOk(await raw('flowMethod.importPreview',q,exactOuterKey),surface+'-import').preview
      phase(surface+'-replay')
      const again=mcpOk(await raw('flowMethod.importPreview',q,exactOuterKey),surface+'-replay').preview
      assert.equal(first.state,'preview');assert.equal(first.buildId,again.buildId);assert.ok(!ids.includes(first.buildId));ids.push(first.buildId)
      assert.equal(first.nodes.length,10);verifyStrings(first)
      phase(surface+'-discard')
      const stopped=mcpOk(await raw('flowGraph.discard',{projectId:dst,buildId:first.buildId}),surface+'-discard').preview
      assert.equal(stopped.state,'discarded')
      phase(surface+'-cancelled-replay')
      const replayAfterCancel=mcpOk(await raw('flowMethod.importPreview',q,exactOuterKey),surface+'-cancelled-receipt').preview
      assert.equal(replayAfterCancel.buildId,first.buildId);assert.equal(replayAfterCancel.state,'discarded')
      phase(surface+'-fresh-intent')
      const freshKeySameIntent=mcpOk(await raw('flowMethod.importPreview',q),surface+'-discarded-intent').preview
      assert.equal(freshKeySameIntent.buildId,first.buildId);assert.equal(freshKeySameIntent.state,'discarded')
      oldReceipts.push({surface,q,exactOuterKey})
      record(surface+' target rebind, one preview on replay, cancel',{id:first.buildId,invalidBinding:bad.error.code,nodes:first.nodes.length,sameOuterReplay:'discarded',freshOuterSameIntent:'discarded'})
    }
    await doWire('cli');await doWire('mcp')
    phase('gui-panel-open')
    await page.getByRole('button',{name:'打开流程总览'}).click()
    const details=page.locator('details.fo-method-transfer');await details.locator('summary').click()
    phase('gui-file-load')
    await details.locator('input[type=file]').setInputFiles({name:'approved-source-structure-only.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(pkg))})
    const button=details.getByRole('button',{name:'生成建图预览',exact:true})
    await button.waitFor();assert.ok(await button.isDisabled())
    phase('gui-bindings')
    for(const [i,s] of pkg.slots.entries()){
      if(i&&i%12===0)await details.getByRole('button',{name:'下一页'}).click()
      const field=details.getByRole(['model','feature','method'].includes(s.kind)?'combobox':'textbox',{name:s.field,exact:true})
      const v=bindings[s.id]
      if(['model','feature'].includes(s.kind))await field.selectOption(v)
      else if(s.kind==='field' && v==='')await field.locator('..').getByRole('button',{name:'使用根字段'}).click()
      else {assert.ok(typeof v==='string','non-string slot in this fixed fixture');await field.fill(v)}
    }
    phase('gui-preview-click')
    assert.ok(await button.isEnabled());await button.click()
    await details.getByText(/方法已生成建图预览/).waitFor()
    phase('gui-preview-read')
    const pending=ok(await cliRaw('flowGraph.list',{projectId:dst}),'read-gui-preview').previews.filter(p=>p.state==='preview')
    assert.equal(pending.length,1);ids.push(pending[0].buildId);assert.equal(new Set(ids).size,3)
    await page.getByRole('button',{name:'关闭面板',exact:true}).click()
    const nativePreview=page.locator('.flow-graph-preview-panel-item').filter({hasText:'新题目：星图'})
    phase('gui-preview-visible')
    await nativePreview.waitFor()
    // Never click Confirm and never dispatch a forged mouse event. Only a visible cancel is exercised.
    await page.screenshot({path:path.join(out,'D7-native-target-preview.png')})
    phase('gui-cancel')
    await nativePreview.getByRole('button',{name:'取消',exact:true}).click()
    await nativePreview.waitFor({state:'hidden'})
    assert.equal(await page.locator('.node-card-wrap').count(),0)
    record('GUI rebound target fields and cancelled through real controls',{id:pending[0].buildId,slots:pkg.slots.length,canvasNodes:0})
    phase('target-close');await close(dst);phase('disabled-open');await go(off)
    phase('old-scope-replay')
    for(const {surface,q,exactOuterKey} of oldReceipts){
      const wrong=surface==='cli'?cliWithKey(dir,'flowMethod.importPreview',q,exactOuterKey):await mcp.call('flowMethod.importPreview',q,exactOuterKey)
      assert.equal(wrong.error?.code,'FLOW_PROJECT_INACTIVE')
    }
    phase('disabled-cli')
    const rawOff=await cliRaw('flowMethod.importPreview',query(off,'off-cli'))
    assert.equal(rawOff.response?.error?.code,'WORKSPACE_DISABLED')
    phase('disabled-mcp')
    const mOff=await mcp.call('flowMethod.importPreview',query(off,'off-mcp'))
    assert.equal(mOff.error?.code,'WORKSPACE_DISABLED')
    await page.getByRole('button',{name:'打开流程总览'}).click()
    phase('disabled-gui')
    const flag=await page.evaluate(id=>window.api.flowStageFeature({projectId:id}),off)
    assert.equal(flag?.ok,true);assert.equal(flag.data.enabled,false)
    assert.equal(await page.locator('details.fo-method-transfer').count(),0)
    record('Disabled project did not expose UI or accept CLI/MCP preview',{guiVisible:false,cli:rawOff.response.error.code,mcp:mOff.error.code,formerTargetReceipt:'FLOW_PROJECT_INACTIVE'})
    fs.writeFileSync(path.join(dir,'d7-native-expected.json'),JSON.stringify({ids}))
    phase('native-process-close')
    await mcp.close();mcp=null;await app.close();app=null
    phase('sqlite-reopen')
    ctl('verify');assert.equal(received,0)
    record('Reopened actual SQLite after process exit',{targetPreviews:3,discarded:3,targetNewNodes:0,formalTargetDefinitions:0,duplicateNodeIds:0,commands:0,runs:0,modelRequests:received})
    phase('native-complete')
    result.outcome='passed'
  }catch(e){result.error=maskError(e);result.errorName=String(e?.name||'Error');throw e}
  finally{
    if(mcp)await mcp.close().catch(()=>{});if(app)await app.close().catch(()=>{})
    await new Promise(r=>server.close(r))
    const screen=path.join(out,'D7-native-target-preview.png')
    if(fs.existsSync(screen))result.screenshotSha256=sha(screen)
    result.modelRequests=received
    fs.writeFileSync(path.join(out,'D7-native-results.json'),JSON.stringify(result,null,2))
  }
}
module.exports={main}
