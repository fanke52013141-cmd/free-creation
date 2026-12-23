/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { _electron } = require('playwright')
const { spawn } = require('node:child_process')
const { mkdir, readFile, writeFile, cp, readdir } = require('node:fs/promises')
const { existsSync } = require('node:fs')
const { resolve, join } = require('node:path')
const { homedir } = require('node:os')
const { createHash, randomUUID } = require('node:crypto')
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')
const AdmZip = require('adm-zip')
const { qaOutputPath } = require('./qa-output.cjs')
const { matchesCanvasOpenReadback } = require('./local-agent-open-readback.cjs')
const { runGuarded, bounded, closeDesktop, withPausedClock } = require('./local-agent-qa-guard.cjs')
const key = () => `${Date.now()}:${randomUUID()}`
// 授权是设备绑定的：把本机已激活的 security 目录复制进隔离数据目录，应用才能越过
// 授权门禁启动接入服务（不伪造任何签名）。发行版构建无授权门禁，不需要复制。
function licensedSecurityDir() {
  const roaming = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
  const candidates = [
    join(roaming, 'canvas-studio', 'data', 'security'),
    join(roaming, 'Electron', 'data', 'security'),
    join(roaming, 'canvas-studio', 'security')
  ]
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'license-current.json'))) return candidate
  }
  throw new Error('MACHINE_NOT_LICENSED')
}
const installedRoot = process.env.CANVAS_LOCAL_AGENT_INSTALL_ROOT
const electron = installedRoot ? join(installedRoot,'canvas-studio.exe') : require('electron')
const appRoot = installedRoot ? join(installedRoot,'resources','app') : resolve('.')
const cliPath = join(appRoot,'out/main/local-agent.js')
async function runCli(directory,args,input) {
  const file = join(directory,`input-${randomUUID()}.json`)
  if(input) await writeFile(file,JSON.stringify(input))
  return await new Promise((resolveCall,reject)=>{
    const child=spawn(electron,[cliPath,...args,'--data-dir',directory,...(input?['--input-file',file]:[])],{
      env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:['ignore','pipe','ignore'],windowsHide:true
    })
    let output=''
    const timer=setTimeout(()=>{child.kill();reject(new Error('CLI_TIMEOUT'))},30000)
    child.stdout.setEncoding('utf8').on('data',chunk=>{output+=chunk})
    // 'exit' may precede the end of stdout, especially on Windows.
    child.once('error',error=>{clearTimeout(timer);reject(error)})
    child.once('close',code=>{clearTimeout(timer);try{resolveCall({code,response:JSON.parse(output)})}catch{reject(new Error('CLI_INVALID_RESULT'))}})
  })
}
const qaCode = Symbol('qaCode')
function check(ok,code){if(!ok)throw Object.assign(new Error(code),{[qaCode]:code})}
async function captureDesktop(app,file){
  const encoded=await app.evaluate(async({BrowserWindow})=>{
    const window=BrowserWindow.getAllWindows()[0]
    window.webContents.invalidate()
    return (await window.webContents.capturePage()).toPNG().toString('base64')
  })
  await writeFile(file,Buffer.from(encoded,'base64'))
}
async function waitForDescriptor(directory) {
  for (let i = 0; i < 100; i++) {
    try { await readFile(join(directory, 'agent-access/connection.json')); return }
    catch { await new Promise(done => setTimeout(done, 200)) }
  }
  throw new Error('DESCRIPTOR_NOT_READY')
}

async function acceptance(directory, { mark, step, failed, observeSecondOwner }) {
  mark('setup')
  // CANVAS_OWNER=1 的构建已跳过授权门禁；干净 CI 没有本机 security 目录，不能复制。
  // 非 owner 模式仍必须使用真实设备授权，installedRoot 发行版则按既有行为不复制。
  if(!installedRoot && process.env.CANVAS_OWNER!=='1') await cp(licensedSecurityDir(),join(directory,'security'),{recursive:true})
  const evidence=qaOutputPath(installedRoot?'qa/local-agent-access/installed-vertical-slice':'qa/local-agent-access/vertical-slice')
  await mkdir(evidence,{recursive:true})
  let app; let client; let transport
  const env={...process.env,CANVAS_DATA_DIR:directory};delete env.ELECTRON_RUN_AS_NODE
  // Separate Chromium profiles so prior desktop gates or Chromium cache locks
  // cannot preempt the application-level same-database owner check.
  const primaryProfile=join(directory,'chromium-primary')
  const duplicateProfile=join(directory,'chromium-duplicate')
  const desktopArgs=profile=>[...(installedRoot?[]:[appRoot]),`--user-data-dir=${profile}`,'--local-agent-access']
  const receipt={status:'running',mode:installedRoot?'installed':'source-build',checks:[]}
  async function closeApp(stage) {
    mark(stage)
    const closing = app
    app = undefined
    await closeDesktop(closing)
  }
  try{
    mark('launch')
    app=await _electron.launch({executablePath:electron,args:desktopArgs(primaryProfile),env,timeout:30000})
    mark('first-window')
    const page=await app.firstWindow({ timeout: 30000 })
    await page.waitForLoadState()
    await step('first-window', () => app.evaluate(({BrowserWindow})=>{for(const window of BrowserWindow.getAllWindows())window.setTitle('[TEST] Local Agent Access')}))
    await step('descriptor', () => waitForDescriptor(directory))
    mark('create')
    const created=await runCli(directory,['project','create'],{input:{name:'Agent vertical slice'},idempotencyKey:key()})
    check(created.code===0,'CLI_CREATE_FAILED')
    const projectId=created.response.data.meta.id
    receipt.checks.push('CLI create')
    mark('second-owner')
    const descriptorPath=join(directory,'agent-access/connection.json')
    const originalDescriptor=await readFile(descriptorPath)
    const originalOwner=await app.evaluate(()=>process.pid)
    const duplicate=await new Promise((done,reject)=>{
      const child=spawn(electron,desktopArgs(duplicateProfile),{env,stdio:['ignore','pipe','pipe'],windowsHide:true})
      let active=false, startupError=false
      // Match only known bootstrap codes, never forward/raw-store child output.
      for(const stream of [child.stdout,child.stderr]) {
        let tail=''
        stream.setEncoding('utf8').on('data',chunk=>{
          const text=tail+chunk
          active ||= text.includes('DESKTOP_OWNER_ACTIVE')
          startupError ||= text.includes('DESKTOP_OWNER_STARTUP_ERROR')
          tail=text.slice(-64)
        })
      }
      const timer=setTimeout(()=>{child.kill();reject(new Error('DUPLICATE_DESKTOP_TIMEOUT'))},15000)
      child.once('error',error=>{clearTimeout(timer);reject(error)})
      child.once('close',(code,signal)=>{clearTimeout(timer);done({code,signal,active,startupError})})
    })
    // GUI executables on Windows may not expose console output; the existing
    // synchronous bootstrap logger also records these two fixed codes locally.
    const bootstrapLog=await readFile(join(duplicateProfile,'logs','main.log'),'utf8').catch(()=> '')
    const active=duplicate.active||bootstrapLog.includes('DESKTOP_OWNER_ACTIVE')
    const startupError=duplicate.startupError||bootstrapLog.includes('DESKTOP_OWNER_STARTUP_ERROR')
    const reason=active&&!startupError?'active-owner':startupError?'startup-error':'unobserved'
    observeSecondOwner(duplicate.code,duplicate.signal,reason)
    receipt.duplicateDesktop={code:duplicate.code,signal:duplicate.signal,reason}
    check(duplicate.code===1&&duplicate.signal===null,'SECOND_DESKTOP_OWNER_NOT_REJECTED')
    check(reason==='active-owner','SECOND_DESKTOP_OWNER_REJECTION_UNPROVEN')
    check(await app.evaluate(()=>process.pid)===originalOwner,'ORIGINAL_DESKTOP_OWNER_CHANGED')
    check((await readFile(descriptorPath)).equals(originalDescriptor),'ORIGINAL_AGENT_DESCRIPTOR_CHANGED')
    const retained=await runCli(directory,['project','get'],{input:{projectId}})
    check(retained.code===0&&retained.response.data?.meta?.id===projectId,'ORIGINAL_AGENT_OWNER_UNREACHABLE')
    receipt.checks.push('second desktop on same data store rejected before creating a window')
    mark('capabilities')
    const nodeTypes=await runCli(directory,['node','type','list'])
    // 不写死数量：从 capability.list 读真值，否则操作/节点一增长这个脚本就必红。
    const capabilities=await runCli(directory,['capability','list'])
    check(capabilities.code===0,'CLI_CAPABILITY_LIST_FAILED')
    const expectedOperations=capabilities.response.data.operations.length
    const expectedNodes=nodeTypes.response.data.nodes.length
    check(nodeTypes.code===0&&expectedNodes>0,'CLI_NODE_DIRECTORY_FAILED')
    receipt.checks.push('CLI node type list: '+expectedNodes+' nodes')
    mark('replay')
    const repeated=await runCli(directory,['project','create'],{input:{name:'Agent vertical slice'},idempotencyKey:created.response.idempotencyKey})
    check(repeated.response.data.meta.id===projectId,'CREATE_DUPLICATED')
    const mcpEnv={...process.env,ELECTRON_RUN_AS_NODE:'1'}
    transport=new StdioClientTransport({command:electron,args:[cliPath,'mcp','serve','--profile','full','--stdio','--data-dir',directory],env:mcpEnv,stderr:'ignore'})
    client=new Client({name:'canvas-local-acceptance',version:'1.0.0'},{capabilities:{}})
    await step('mcp-connect', () => client.connect(transport), 60000)
    const tools=await step('mcp-list', () => client.listTools(), 60000)
    // 工具数必须与 capability.list 的操作数一致（不写死），且仍不允许通用逃逸工具。
    check(
      tools.tools.length===expectedOperations&&
        !tools.tools.some(t=>/invoke|eval|ipc_/.test(t.name)),
      'MCP_TOOL_DIRECTORY_INVALID'
    )
    const queryFixture=await step('query-fixture', () => page.evaluate(async()=>{
      const connection=await window.api.models.saveConnection({id:'a14-connection',name:'A14 private connection',protocol:'openai-compatible',baseUrl:'https://a14-private.invalid',headers:{Authorization:'Bearer a14-fake-secret'},enabled:false})
      const model=await window.api.models.saveDefinition({id:'a14-model',connectionId:'a14-connection',modelId:'a14-model',name:'A14 private model',capabilities:[{operation:'text.generate',asynchronous:false,streaming:false,acceptedAssetKinds:[],producedAssetKinds:[],controls:{}}]})
      const resource=await window.api.createLibraryResource({title:'A14 query resource',formPreset:'prompt',components:[{role:'prompt',valueType:'text',text:'a14-private-prompt'}]})
      return {ok:connection.ok&&model.ok&&resource.ok,resourceId:resource.data?.id}
    }))
    check(queryFixture.ok,'QUERY_UI_FIXTURE_FAILED')
    for (const [name,input] of [['model_list',{limit:1}],['library_search',{limit:1}],['diagnostics_summary',{}]]) {
      const mcp=await step('query-mcp', () => client.callTool({name,arguments:{input}}), 60000)
      mark('query-cli')
      const cli=await runCli(directory,name.split('_'),{input})
      check(mcp.structuredContent.status==='completed'&&cli.response.status==='completed',`QUERY_FAILED:${name}`)
      if(name!=='diagnostics_summary') check(JSON.stringify(mcp.structuredContent.data)===JSON.stringify(cli.response.data),`QUERY_PARITY:${name}`)
      else check(mcp.structuredContent.data.available===true&&cli.response.data.available===true,'DIAGNOSTICS_NOT_AVAILABLE')
      if(name==='model_list') check(mcp.structuredContent.data.models[0]?.id==='a14-model'&&mcp.structuredContent.data.models[0]?.connectionEnabled===false,'MODEL_SHARED_FACT_MISMATCH')
      if(name==='library_search') check(mcp.structuredContent.data.items[0]?.id===queryFixture.resourceId,'LIBRARY_SHARED_FACT_MISMATCH')
      check(!/a14-private\.invalid|a14-fake-secret|a14-private-prompt/.test(JSON.stringify([mcp,cli])),'QUERY_CONTENT_LEAK')
    }
    const missingRun=await step('missing-run', () => client.callTool({name:'run_get',arguments:{input:{projectId,taskId:'missing-task'}}}), 60000)
    check(missingRun.structuredContent.error?.code==='NOT_FOUND','RUN_QUERY_SCOPE_INVALID')
    receipt.checks.push('A1.4 read-only model/library parity, diagnostic health and scoped missing run via real CLI/MCP')
    const poseImage=join(directory,'e2e-pose.png')
    const poseBytes=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,9,8,7,6])
    await writeFile(poseImage,poseBytes)
    const poseSha=createHash('sha256').update(poseBytes).digest('hex')
    const poseKey=key()
    mark('library-create')
    const poseCreate=await runCli(directory,['library','create_resource'],{input:{title:'A12 pose alpha',imagePath:poseImage,tags:['单人']},idempotencyKey:poseKey})
    check(poseCreate.response.status==='completed'&&poseCreate.response.data.imageSha256===poseSha&&poseCreate.response.data.revisionNumber===1,'CLI_LIBRARY_CREATE_FAILED')
    const poseMcp=await step('library-mcp', () => client.callTool({name:'library_create_resource',arguments:{input:{title:'A12 pose beta',imagePath:poseImage},idempotencyKey:key()}}), 60000)
    check(poseMcp.structuredContent.status==='completed'&&poseMcp.structuredContent.data.imageSha256===poseSha,'MCP_LIBRARY_CREATE_FAILED')
    const poseSearch=await step('library-search', () => client.callTool({name:'library_search',arguments:{input:{limit:100}}}), 60000)
    const poseItems=poseSearch.structuredContent.data.items.filter(item=>item.formPreset==='image')
    check(poseItems.length>=2&&poseItems.some(item=>item.title==='A12 pose alpha')&&poseItems.every(item=>item.componentCount===1),'LIBRARY_CREATE_NOT_SEARCHABLE')
    mark('library-conflict')
    const poseConflict=await runCli(directory,['library','create_resource'],{input:{title:'different intent',imagePath:poseImage},idempotencyKey:poseKey})
    check(poseConflict.response.error.code==='IDEMPOTENCY_CONFLICT','LIBRARY_CREATE_IDEMPOTENCY_HOLE')
    const poseReject=await step('library-invalid', () => client.callTool({name:'library_create_resource',arguments:{input:{title:'bad',imagePath:'relative/pose.png'},idempotencyKey:key()}}), 60000)
    check(poseReject.structuredContent.error?.code==='INVALID_INPUT','LIBRARY_CREATE_RELATIVE_PATH_ACCEPTED')
    check(!JSON.stringify([poseCreate,poseMcp,poseSearch,poseConflict,poseReject]).includes(poseImage),'LIBRARY_CREATE_PATH_LEAK')
    receipt.checks.push('A12 single-image library create via CLI+MCP: digest parity, searchable summary, idempotency guard, source path never echoed')
    const same=await step('replay', () => client.callTool({name:'project_create',arguments:{input:{name:'Agent vertical slice'},idempotencyKey:created.response.idempotencyKey}}), 60000)
    check(same.structuredContent.data.meta.id===projectId,'CROSS_TRANSPORT_DUPLICATION')
    receipt.checks.push('MCP SDK initialize/list/call; cross-transport idempotency')
    const renamed=await step('rename', () => client.callTool({name:'project_rename',arguments:{input:{projectId,name:'Agent renamed project',expectedGraphVersion:0},idempotencyKey:key()}}), 60000)
    check(renamed.structuredContent.status==='completed','MCP_RENAME_FAILED')
    mark('save')
    const saved=await runCli(directory,['project','save'],{input:{projectId,expectedGraphVersion:1},idempotencyKey:key()})
    check(saved.response.data.graphVersion===2,'CLI_SAVE_FAILED')
    mark('export')
    const exported=await runCli(directory,['project','export'],{input:{projectId,expectedGraphVersion:2,fileName:'vertical-slice.canvasbundle'},idempotencyKey:key()})
    check(exported.response.status==='completed','CLI_EXPORT_FAILED')
    const zip=new AdmZip(exported.response.data.path)
    const bundled=JSON.parse(zip.readAsText('project.json'))
    check(bundled.meta.name==='Agent renamed project'&&bundled.meta.graphVersion===2,'BUNDLE_FACT_MISMATCH')
    check(bundled.tldrawSnapshot==null,'EXPECTED_UNINITIALIZED_CANVAS')
    receipt.checks.push('MCP rename → CLI save/export; bundle same revision/name')
    const uiRename=await step('ui-rename', () => page.evaluate(async id=>await window.api.renameProject({id,name:'UI renamed project'}),projectId))
    check(uiRename.ok&&uiRename.data.graphVersion===3,'CLOSED_UI_RENAME_NOT_VERSIONED')
    mark('stale-write')
    const stale=await runCli(directory,['project','save'],{input:{projectId,expectedGraphVersion:2},idempotencyKey:key()})
    check(stale.response.error.code==='REVISION_CONFLICT','UI_RENAME_STALE_EXTERNAL_WRITE_ACCEPTED')
    receipt.checks.push('closed UI rename shares snapshot transaction; stale external revision rejected')
    const openKey=key()
    mark('open')
    const desktopOpen=await runCli(directory,['project','open'],{input:{projectId},idempotencyKey:openKey})
    check(desktopOpen.response.status==='completed'&&desktopOpen.response.data.opened,'AGENT_DESKTOP_OPEN_FAILED')
    await page.locator('.node-palette').waitFor({timeout:30000})
    const opened=await step('readback', () => page.evaluate(async id=>await window.api.openProject(id),projectId))
    // The earlier CLI save wrote metadata only. The first GUI open must commit
    // the blank tldraw document exactly once, before its receipt is returned.
    const expectedOpenVersion=uiRename.data.graphVersion+1
    check(matchesCanvasOpenReadback(projectId,'UI renamed project',expectedOpenVersion,desktopOpen.response,opened),'DESKTOP_READBACK_FAILED')
    // Use a fresh key, not an idempotency replay: opening an already committed
    // clean canvas must not write it again.
    const cleanOpen=await runCli(directory,['project','open'],{input:{projectId},idempotencyKey:key()})
    const cleanRead=await step('readback', () => page.evaluate(async id=>await window.api.openProject(id),projectId))
    check(matchesCanvasOpenReadback(projectId,'UI renamed project',expectedOpenVersion,cleanOpen.response,cleanRead),'CLEAN_REOPEN_READBACK_FAILED')
    receipt.checks.push('first desktop open persists one blank snapshot; clean reopen preserves its exact revision')
    await step('capture', () => captureDesktop(app,join(evidence,'desktop-readback.png')))
    mark('edit')
    await page.getByRole('button',{name:'展开输入与素材节点',exact:true}).click()
    await page.getByRole('button',{name:'添加文本节点',exact:true}).click()
    await page.locator('.node-text').first().dblclick()
    await page.locator('textarea.node-textarea').fill('private-a11-unsaved-text')
    await page.keyboard.press('Control+Enter')
    await page.waitForTimeout(1100)
    const baseline=await runCli(directory,['project','get'],{input:{projectId}})
    const activeUpdated=await step('active-update', () => client.callTool({name:'project_update',arguments:{input:{projectId,name:'A11 active project',expectedGraphVersion:baseline.response.data.meta.graphVersion},idempotencyKey:key()}}), 60000)
    check(activeUpdated.structuredContent.status==='completed','ACTIVE_METADATA_UPDATE_FAILED')
    await page.getByText('A11 active project',{exact:true}).first().waitFor()
    let activeSaved
    for (let attempt=0; attempt<3; attempt++) {
      mark('active-save')
      const saveBaseline=await runCli(directory,['project','get'],{input:{projectId}})
      activeSaved=await runCli(directory,['project','save'],{input:{projectId,expectedGraphVersion:saveBaseline.response.data.meta.graphVersion},idempotencyKey:key()})
      if (activeSaved.response.status==='completed' || activeSaved.response.error?.code!=='REVISION_CONFLICT') break
    }
    check(activeSaved.response.status==='completed','ACTIVE_SAVE_FAILED')
    await withPausedClock(page.clock, { mark, step, failed }, async () => {
      mark('clock-edit')
      await page.locator('.node-text').first().dblclick()
      await page.locator('textarea.node-textarea').fill('private-a11-latest-unsaved-text')
      await page.keyboard.press('Control+Enter')
      mark('dirty-export')
      const preFlush=await runCli(directory,['project','get'],{input:{projectId}})
      const activeExport=await runCli(directory,['project','export'],{input:{projectId,expectedGraphVersion:preFlush.response.data.meta.graphVersion,fileName:'active-latest.canvasbundle'},idempotencyKey:key()})
      receipt.activeExport={status:activeExport.response.status,error:activeExport.response.error ? 'ACTIVE_EXPORT_FAILED' : undefined}
      check(activeExport.response.status==='completed','ACTIVE_EXPORT_FLUSH_FAILED')
      const latest=JSON.parse(new AdmZip(activeExport.response.data.path).readAsText('project.json'))
      check(JSON.stringify(latest).includes('private-a11-latest-unsaved-text')&&latest.meta.name==='A11 active project','ACTIVE_EXPORT_LOST_DIRTY_EDIT')
      check(latest.meta.graphVersion===activeExport.response.data.sourceGraphVersion,'ACTIVE_EXPORT_REVISION_MISMATCH')
      receipt.activeExport.sourceGraphVersion=latest.meta.graphVersion
      receipt.activeExport.latestUnsavedTextVerified=true
    })
    receipt.checks.push('Agent opens desktop; active MCP metadata update; export flushes unsaved UI text at acknowledged revision')
    mark('switch')
    const next=await runCli(directory,['project','create'],{input:{name:'Switch destination'},idempotencyKey:key()})
    const switched=await runCli(directory,['project','open'],{input:{projectId:next.response.data.meta.id},idempotencyKey:key()})
    check(switched.response.status==='completed','AGENT_PROJECT_SWITCH_FAILED')
    mark('reopen')
    const returned=await runCli(directory,['project','open'],{input:{projectId},idempotencyKey:key()})
    check(returned.response.status==='completed','AGENT_PROJECT_REOPEN_FAILED')
    await page.getByText('private-a11-latest-unsaved-text',{exact:true}).first().waitFor()
    await step('reopen-capture', () => captureDesktop(app,join(evidence,'a11-reopened-canvas.png')))
    receipt.checks.push('Agent switches projects after flush and reopens preserved UI text')
    mark('clone')
    const cloneBase=await runCli(directory,['project','get'],{input:{projectId}})
    const cloneKey=key()
    const cloneInput={input:{projectId,name:'A11 cloned slice',expectedGraphVersion:cloneBase.response.data.meta.graphVersion},idempotencyKey:cloneKey}
    const cloned=await runCli(directory,['project','clone'],cloneInput)
    check(cloned.response.status==='completed'&&cloned.response.data.meta.graphVersion===0,'AGENT_CLONE_FAILED')
    const cloneId=cloned.response.data.meta.id
    mark('clone-replay')
    const cloneReplay=await runCli(directory,['project','clone'],cloneInput)
    check(cloneReplay.response.data.meta.id===cloneId,'CLONE_DUPLICATED')
    mark('precheck')
    const clonePre=await runCli(directory,['project','delete','precheck'],{input:{projectId:cloneId}})
    check(clonePre.response.status==='completed'&&clonePre.response.data.blockers.length===0&&typeof clonePre.response.data.impactToken==='string','CLONE_PRECHECK_FAILED')
    mark('unconfirmed-delete')
    const noConfirm=await runCli(directory,['project','delete'],{input:{projectId:cloneId},idempotencyKey:key()})
    check(noConfirm.response.error.code==='IMPACT_CONFIRM_REQUIRED','DELETE_WITHOUT_CONFIRM_ACCEPTED')
    mark('invalid-token')
    const forged=await runCli(directory,['project','delete'],{input:{projectId:cloneId,impactToken:`${'9'.repeat(13)}.${'0'.repeat(64)}`},idempotencyKey:key()})
    check(forged.response.error.code==='IMPACT_TOKEN_INVALID','FORGED_TOKEN_ACCEPTED')
    const deleteKey=key()
    mark('delete')
    const deleted=await runCli(directory,['project','delete'],{input:{projectId:cloneId,impactToken:clonePre.response.data.impactToken},idempotencyKey:deleteKey})
    check(deleted.response.status==='completed'&&deleted.response.data.deleted===true,'AGENT_DELETE_FAILED')
    mark('delete-replay')
    const deleteReplay=await runCli(directory,['project','delete'],{input:{projectId:cloneId,impactToken:clonePre.response.data.impactToken},idempotencyKey:deleteKey})
    check(deleteReplay.response.data.deleted===true,'DELETE_RECEIPT_LOST')
    mark('deletion-readback')
    const gone=await runCli(directory,['project','get'],{input:{projectId:cloneId}})
    check(gone.response.error.code==='NOT_FOUND','DELETED_STILL_LISTED')
    const originalAlive=await runCli(directory,['project','get'],{input:{projectId}})
    check(originalAlive.response.status==='completed'&&originalAlive.response.data.meta.id===projectId,'SOURCE_PROJECT_HARMED')
    receipt.checks.push('CLI clone at flushed revision; precheck token guards; confirmed delete with durable receipt')
    await step('mcp-close', () => client.close(), 6000)
    client=undefined
    await closeApp('desktop-close')
    mark('offline')
    const offline=await runCli(directory,['status'])
    check(offline.response.error.code==='APP_NOT_RUNNING','OFFLINE_NOT_REJECTED')
    mark('restart')
    app=await _electron.launch({executablePath:electron,args:desktopArgs(primaryProfile),env,timeout:30000})
    mark('restart-window')
    const reopenedPage=await app.firstWindow({timeout:30000});await reopenedPage.waitForLoadState()
    await step('restart-window', () => app.evaluate(({BrowserWindow})=>{for(const window of BrowserWindow.getAllWindows())window.setTitle('[TEST] Local Agent Access Reopen')}))
    await step('restart-descriptor', () => waitForDescriptor(directory))
    mark('restart-replay')
    const replay=await runCli(directory,['project','create'],{input:{name:'Agent vertical slice'},idempotencyKey:created.response.idempotencyKey})
    check(replay.response.data.meta.id===projectId,'RESTART_RECEIPT_LOST')
    await closeApp('restart-close')
    receipt.checks.push('offline error + durable receipt after app restart')
    mark('diagnostics')
    const events=[]
    async function scan(path){for(const item of await readdir(path,{withFileTypes:true})){const target=join(path,item.name);if(item.isDirectory())await scan(target);else if(item.name.endsWith('.jsonl')){for(const line of (await readFile(target,'utf8')).split('\n'))if(line.trim())events.push(JSON.parse(line))}}}
    await scan(join(directory,'diagnostics'))
    const starts=events.filter(e=>e.event==='agent.access.started')
    check(starts.length>=5,'ACCESS_LOGS_MISSING')
    for(const start of starts)check(events.filter(e=>e.traceId===start.traceId&&['agent.access.completed','agent.access.failed','agent.access.unknown'].includes(e.event)).length===1,'DUPLICATE_OR_MISSING_TERMINAL')
    check(!['Agent renamed project','UI renamed project','A11 active project','private-a11-latest-unsaved-text','A11 cloned slice','A14 private connection','A14 private model','a14-private.invalid','a14-fake-secret','a14-private-prompt'].some(value=>JSON.stringify(events).includes(value)),'LOG_CONTENT_LEAK')
    await cp(join(directory,'diagnostics'),join(evidence,'diagnostics'),{recursive:true})
    receipt.checks.push('actual JSONL lifecycle + content redaction')
    receipt.status='passed'
  } catch (error) {
    receipt.failedStage=failed()
    receipt.status='failed'
    receipt.error=error?.[qaCode] || 'LOCAL_AGENT_QA_FAILED'
    throw error
  }
  finally{
    const cleanup = async (stage, action) => {
      mark(stage)
      try { await action() }
      catch {
        receipt.failedStage=failed()
        receipt.status='failed'
        receipt.cleanupFailed=true
      }
    }
    if(client) await cleanup('cleanup-mcp', () => bounded(() => client.close(), 6000))
    if(transport) await cleanup('cleanup-transport', () => bounded(() => transport.close(), 6000))
    if(app) await cleanup('cleanup-desktop', () => closeDesktop(app))
    mark('report')
    if(receipt.status==='failed')await cp(join(directory,'diagnostics'),join(evidence,'failed-diagnostics'),{recursive:true}).catch(()=>{})
    await writeFile(join(evidence,'report.json'),JSON.stringify(receipt,null,2))
  }
  if (receipt.status !== 'passed') throw new Error('LOCAL_AGENT_CLEANUP_FAILED')
}

module.exports = acceptance
if (require.main === module) {
  runGuarded().then(
    () => process.stdout.write('Local Agent desktop acceptance passed\n'),
    () => { process.stderr.write('Local Agent desktop acceptance failed\n'); process.exitCode=1 }
  )
}
