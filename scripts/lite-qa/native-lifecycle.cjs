'use strict'
// QA control process only. Never kill by executable name, enumerate a user's
// processes, or add automation-only switches to the delivered application.
const assert=require('node:assert/strict')
const cp=require('node:child_process')
const fs=require('node:fs')
const path=require('node:path')
function deadline(p,ms,label){
  let timer
  return Promise.race([Promise.resolve(p),new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(Error(label+' timeout')),ms)
  })]).finally(()=>clearTimeout(timer))
}
const isLive=child=>Boolean(child&&child.exitCode===null&&child.signalCode===null)
function waitExited(child){
  if(!isLive(child))return Promise.resolve()
  return new Promise(resolve=>{
    child.once('exit',resolve)
    if(!isLive(child)){child.removeListener('exit',resolve);resolve()}
  })
}
async function terminateOwned(child){
  if(!isLive(child))return 'already-exited'
  const pid=child.pid
  assert.ok(Number.isSafeInteger(pid)&&pid>1&&pid!==process.pid,'invalid owned Electron child PID')
  // Playwright 1.62.1 on Windows launches via cmd.exe, whose /T tree includes the
  // app and Chromium subprocesses. On POSIX its launchProcess uses detached:true,
  // i.e. an independent process group. Never use this with a non-owned process.
  try{
    if(process.platform==='win32'){
      cp.execFileSync(path.join(process.env.SystemRoot||'C:\\Windows','System32','taskkill.exe'),
        ['/PID',String(pid),'/T','/F'],{stdio:'ignore',timeout:8000,windowsHide:true})
    }else{
      // Confirm the group still belongs to our child before using a group signal.
      const group=cp.execFileSync('/bin/ps',['-o','pgid=','-p',String(pid)],{encoding:'utf8',timeout:3000}).trim()
      assert.equal(group,String(pid),'owned Electron child is not a group leader')
      process.kill(-pid,'SIGKILL')
    }
  }catch(e){
    // Concurrent process departure is benign; never retry a PID already exited.
    if(isLive(child)&&e.code!=='ESRCH')throw e
  }
  await deadline(waitExited(child),5000,'owned Electron child exit')
  return 'force-stopped'
}
const errorClasses=[
  ['module-load',/ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find (?:module|package)/i],
  ['native-binding',/ERR_DLOPEN_FAILED|NODE_MODULE_VERSION|not a valid Win32 application|specified module could not be found/i],
  ['renderer-exit',/render-process-gone|renderer process.*(?:crash|failed)/i],
  ['gpu',/GPU process.*(?:crash|failed|exit|error)/i],
  ['permissions',/EACCES|EPERM|permission denied/i],
  ['database',/SQLITE_[A-Z_]+/],
  ['startup-error',/uncaught exception|unhandled rejection|LITE_STARTUP_FAILED/i]
]
function classifyDiagnostic(message){
  return errorClasses.filter(([,pattern])=>pattern.test(String(message))).map(([kind])=>kind)
}
const safeScheme=value=>{
  const scheme=String(value).split(':',1)[0]
  return ['file','about','data','http','https','devtools'].includes(scheme)?scheme:'other'
}
function observe(app){
  const child=app.process()
  assert.ok(child&&Number.isSafeInteger(child.pid),'local Electron ChildProcess missing')
  const codes=new Set()
  const remember=value=>{for(const kind of classifyDiagnostic(value))codes.add(kind)}
  // Only fixed diagnostic category names are stored. Never write raw stderr,
  // console strings, paths, model payloads or provider keys to CI artifacts.
  child.stderr?.on('data',remember)
  app.on('console',message=>{try{remember(message.text())}catch{}})
  const onPage=page=>{
    page.on('crash',()=>codes.add('renderer-exit'))
    page.on('pageerror',error=>{codes.add('renderer-error');remember(error?.message)})
  }
  app.context().on('page',onPage)
  app.windows().forEach(onPage)
  async function snapshot(){
    const result={inspectorConnected:true,childAlive:isLive(child),exitCode:child.exitCode,signal:child.signalCode,rendererPages:app.windows().map(p=>safeScheme(p.url()))}
    try{
      result.main=await deadline(app.evaluate(({app,BrowserWindow})=>({
        ready:app.isReady(),
        packaged:app.isPackaged,
        browserWindows:BrowserWindow.getAllWindows().map(w=>{
          const url=w.webContents.getURL(), scheme=url.split(':',1)[0]
          return {visible:w.isVisible(),loading:w.webContents.isLoading(),scheme:['file','about','data','http','https','devtools'].includes(scheme)?scheme:'other'}
        })
      })),3000,'main inspector probe')
    }catch{result.mainProbe='unavailable-or-blocked'}
    result.errorClasses=[...codes].sort()
    return result
  }
  return {child,snapshot}
}
const startupSteps=new Set(['identity','module-load','app-ready','diagnostics-transport','owner-lock','database','recovery','diagnostics-store','media-protocol','project-ipc','library-ipc','media-ipc','diagnostics-ipc','workspace-ipc','chrome-ipc','provider-seed','model-host','catalog-bootstrap','model-ipc','gateway-ipc','pi-ipc','gui-busy','window-create','window-load','window-ready','window-shown'])
const startupErrors=new Set(['MODULE_NOT_FOUND','MODULE_CANVAS_MISSING','MODULE_SQLITE_MISSING','MODULE_PI_MISSING','NATIVE_MODULE_LOAD','NATIVE_ABI_MISMATCH','ERR_REQUIRE_ESM','ERR_REQUIRE_ASYNC_MODULE','SQLITE_CANTOPEN','SQLITE_BUSY','SQLITE_READONLY','SQLITE_ERROR','DB_OWNER_ACTIVE','DUPLICATE_IPC_HANDLER','EACCES','EPERM','ENOENT','APP_STARTUP_ERROR','RENDERER_LOAD_FAILED','RENDERER_PROCESS_GONE'])
function startupReceipt(profile,started,platform=process.platform,env=process.env){
  if(!['lite-image','lite-media'].includes(profile)||!Number.isFinite(started))return {status:'unavailable'}
  const dir=platform==='win32'?env.APPDATA:platform==='darwin'&&env.HOME?path.join(env.HOME,'Library','Application Support'):null
  if(!dir)return {status:'unavailable'}
  try{
    const file=path.join(dir,'canvas-studio-'+profile,'lite-startup.json')
    const stat=fs.statSync(file)
    if(stat.mtimeMs<started)return {status:'stale'}
    if(!stat.isFile()||stat.size>12288)return {status:'invalid'}
    const value=JSON.parse(fs.readFileSync(file,'utf8'))
    if(value.schema!==1||!Array.isArray(value.steps)||value.steps.length>32||!value.steps.every(step=>startupSteps.has(step)))return {status:'invalid'}
    if(value.failure&&(!startupSteps.has(value.failure.stage)||!startupErrors.has(value.failure.kind)))return {status:'invalid'}
    return {status:'present',schema:1,steps:value.steps,...(value.failure?{failure:{stage:value.failure.stage,kind:value.failure.kind}}:{})}
  }catch{return {status:'unavailable'}}
}
function withStartupFailure(p,readReceipt,intervalMs=250){
  // Receipt is used only to abort a failing wait early, never as proof the UI
  // loaded. Only Playwright's genuine firstWindow and ready locator can pass.
  let timer
  const failure=new Promise((_,reject)=>{
    const poll=()=>{
      const receipt=readReceipt()
      if(receipt.status==='present'&&receipt.failure)
        reject(Error('native startup failed: '+receipt.failure.stage+' / '+receipt.failure.kind))
    }
    timer=setInterval(poll,intervalMs)
    poll()
  })
  return Promise.race([Promise.resolve(p),failure]).finally(()=>clearInterval(timer))
}
module.exports={deadline,isLive,waitExited,terminateOwned,classifyDiagnostic,observe,startupReceipt,withStartupFailure}
