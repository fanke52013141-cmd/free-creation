'use strict'
// Targeted diagnostic only. All native acceptance assertions remain in their original source.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const {spawn, spawnSync, execFileSync} = require('node:child_process')
const stopOwnedTree = (...args) => require('../local-agent-qa-guard.cjs').stopOwnedTree(...args)
const {analyzeRound, BASE, TREE} = require('./cleanup-owner-diagnostic.cjs')
const PREFIX = 'scripts/foundation-v2/'
const EXPECT = [
  '.github/workflows/cleanup-owner-focus.yml',
  PREFIX+'cleanup-dual-isolation.ps1',
  PREFIX+'cleanup-dual-diagnostic.cjs',
  PREFIX+'cleanup-dual-diagnostic.test.cjs',
  PREFIX+'cleanup-owner-diagnostic.cjs',
  PREFIX+'cleanup-owner-diagnostic.test.cjs',
  PREFIX+'cleanup-focus-probe.cjs'
].sort()
const BRANCH = 'refs/heads/qa/cleanup-owner-focus-0373625a'
const UI = 'scripts/test-browser-node-references.cjs'
const UI_BLOB = '62bfd58689985d1d661a6929ce5e956d971fe805'
const ROUNDS = Object.freeze(['original','instrumented','original'])
const must = (ok, code) => { if(!ok) throw Error(code) }
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const same = (a,b) => JSON.stringify(a)===JSON.stringify(b)
function exactAdditions(data, expected=EXPECT) {
  const fields=data.toString().split('\0')
  if(fields.pop()!=='' || fields.length!==2*expected.length)return false
  const names=[]
  for(let i=0;i<fields.length;i+=2){if(fields[i]!=='A')return false;names.push(fields[i+1])}
  return same(names.sort(),[...expected].sort())
}
function summary(owner,ui,sourceUnchanged,buildUnchanged,halted){
  const all = [owner, ui]
  const lanesComplete=all.every(a=>a.length===3 && a.every((entry,i)=>entry.round===i+1 && entry.verified===true)) &&
    ui.every((r,i)=>r.mode===ROUNDS[i])
  return {plannedOwnerRounds:3,plannedUiModes:[...ROUNDS],owner,ui,sourceUnchanged,buildUnchanged,halted,
    verified:lanesComplete && sourceUnchanged && buildUnchanged && !halted}
}
function pathIn(parent,child){
  const rel=path.relative(parent,child)
  return !!rel && rel!=='..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel)
}
function regularFile(p){
  const info=fs.lstatSync(p)
  return info.isFile()&&!info.isSymbolicLink()
}
function manifest(root){
  const dir=path.join(root,'out')
  must(!fs.lstatSync(dir).isSymbolicLink()&&fs.realpathSync(dir)===dir,'BUILD_ROOT_CHANGED')
  const files=[]
  function walk(parent){
    for(const entry of fs.readdirSync(parent,{withFileTypes:true})){
      const full=path.join(parent,entry.name)
      must(!entry.isSymbolicLink(),'BUILD_LINK')
      if(entry.isDirectory())walk(full)
      else {must(entry.isFile(),'BUILD_INVALID_ENTRY');files.push([path.relative(dir,full).split(path.sep).join('/'),hash(fs.readFileSync(full))])}
    }
  }
  walk(dir)
  files.sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0)
  for(const required of ['main/index.js','main/local-agent.js','main/agent-flow-desktop.js','preload/index.js','renderer/index.html'])must(files.some(r=>r[0]===required),'BUILD_ENTRY_MISSING')
  return {files:files.length,digest:hash(JSON.stringify(files))}
}
function syntheticFocusReceipt(raw){
  // A strict projection: never export raw browser snapshots, paths, web content or arbitrary strings.
  if(!raw||raw.schema!=='focus-qa-v1'||raw.scriptBlob!==UI_BLOB||!/^\d+\.\d+\.\d+\.\d+$/.test(raw.browser))return null
  const observation=raw.observation
  if(!observation||typeof observation.armed!=='boolean'||!Array.isArray(observation.ring)||observation.ring.length>180)return null
  const cats=['none','body','other','remove','overflow','more','panel','strip','canvas']
  const kinds=['focusin','focusout','mouseover','mouseout','pointerover','pointerout','keydown','keyup','click','raf','t0','t50','t175','t350','t750','end']
  function clean(x) {
    if(!x||!Number.isSafeInteger(x.seq)||x.seq<1||!Number.isSafeInteger(x.ms)||x.ms<0||!kinds.includes(x.kind)||
      !cats.includes(x.target)||!cats.includes(x.active)||!cats.includes(x.first)||!['none','list','detail'].includes(x.panel)||
      typeof x.removePresent!=='boolean'||typeof x.visible!=='boolean'||
      ![null,0,1,'Enter','Escape','Tab',...cats].includes(x.detail))return null
    return {seq:x.seq,ms:x.ms,kind:x.kind,target:x.target,detail:x.detail,active:x.active,panel:x.panel,first:x.first,removePresent:x.removePresent,visible:x.visible}
  }
  const ring=observation.ring.map(clean), last=clean(observation.last)
  if(!last||ring.some(x=>!x)||ring.some((x,i)=>i>0&&(x.seq<=ring[i-1].seq||x.ms<ring[i-1].ms))||ring.some(x=>x.kind==='end')||
    last.kind!=='end'||ring.length&&last.seq<=ring.at(-1).seq)return null
  return {browser:raw.browser,armed:observation.armed,ring,last}
}
function focusCoverage(focus) {
  if(!focus?.armed)return false
  const first=focus.ring.findIndex(x=>x.kind==='keydown'&&x.target==='more'&&x.detail==='Enter')
  const item=focus.ring.findIndex(x=>x.kind==='keydown'&&x.target==='overflow'&&x.detail==='Enter')
  return first>=0&&item>first
}
async function childRun(root,args,env,log,limit) {
  const fd=fs.openSync(log,'wx')
  return await new Promise((resolve)=>{
    let child,spawned=false,closed=false,settled=false,timedOut=false,killConfirmed=false,drain
    const end=(code,signal,launchFailed=false)=>{
      if(settled)return
      settled=true;clearTimeout(timer);clearTimeout(drain);fs.closeSync(fd)
      resolve({code:code??null,signal:signal??null,timedOut,killConfirmed,launchFailed,rawLogSha256:hash(fs.readFileSync(log))})
    }
    const timer=setTimeout(()=>{
      timedOut=true
      killConfirmed=stopOwnedTree(child,spawned,closed)
      drain=setTimeout(()=>end(null,null),10000)
    },limit)
    try {
      child=spawn(process.execPath,args,{cwd:root,env,stdio:['ignore',fd,fd],windowsHide:true})
      child.once('spawn',()=>{spawned=true})
      child.once('error',()=>end(null,null,true))
      child.once('close',(code,signal)=>{closed=true;end(code,signal)})
    } catch { end(null,null,true) }
  })
}
async function serveUi(root,isolated,publicRoot,check,write,records) {
  const url='http://127.0.0.1:5194'
  const poll=async()=>{try{return (await fetch(url,{signal:AbortSignal.timeout(1000)})).ok}catch{return false}}
  // Exact original Vite invocation and initial warmup; no model/API calls.
  must(!(await poll()),'UI_PORT_ALREADY_LIVE')
  const vite=path.join(path.dirname(require.resolve('vite/package.json')),'bin','vite.js')
  const server=spawn(process.execPath,[vite,'--config','vite.browser.config.ts','--host','127.0.0.1','--port','5194','--strictPort'],{cwd:root,stdio:'ignore',windowsHide:true})
  let serverSpawned=false, serverExited=false, serverFault=false, stopped=false
  server.once('spawn',()=>{serverSpawned=true})
  server.once('exit',()=>{serverExited=true})
  server.once('error',()=>{serverFault=true})
  try {
    const deadline=Date.now()+30000
    while(true){
      must(!serverExited&&!serverFault,'UI_SERVER_FAILED')
      if(await poll())break
      must(Date.now()<=deadline,'UI_SERVER_TIMEOUT')
      await new Promise(r=>setTimeout(r,250))
    }
    // Same warm semantics as the original full UI verifier.
    const warm=await require('../qa-browser.cjs').launchQaBrowser()
    try {
      const page=await warm.newPage()
      await page.goto(url,{timeout:90000})
      await page.waitForSelector('.tl-canvas',{timeout:90000})
      await page.waitForTimeout(2000)
      await page.close()
    } finally {await warm.close()}
    for(let i=0;i<ROUNDS.length;i++){
      check()
      const round=i+1,mode=ROUNDS[i]
      const dir=fs.mkdtempSync(path.join(isolated,'ui-diagnostic-'))
      const file=path.join(dir,'focus.json'),log=path.join(dir,'stdout.log')
      const env={...process.env,CANVAS_QA_URL:url,BROWSER_ORIGIN:url,CANVAS_QA_OUTPUT_ROOT:dir}
      delete env.FOCUS_QA_RECEIPT
      const args=[UI]
      if(mode==='instrumented'){
        env.FOCUS_QA_RECEIPT=file
        args.unshift('-r',path.join(root,PREFIX+'cleanup-focus-probe.cjs'))
      }
      const child=await childRun(root,args,env,log,1200000)
      let focus=null,receiptSha=null
      if(mode==='instrumented'&&fs.existsSync(file)&&regularFile(file)&&fs.statSync(file).size<=196608){
        const raw=fs.readFileSync(file);receiptSha=hash(raw)
        try{focus=syntheticFocusReceipt(JSON.parse(raw))}catch{}
      }
      const hasReceipt=mode==='original'||focusCoverage(focus)
      const result={round,mode,code:child.code,signal:child.signal,rawLogSha256:child.rawLogSha256,receiptSha,
        timedOut:child.timedOut,killConfirmed:child.killConfirmed,launchFailed:child.launchFailed,hasReceipt,focus,
        // A precise line-site observation here distinguishes this original failure from unrelated red assertions.
        originalFocusSite:/test-browser-node-references\.cjs:57:16\b/.test(fs.readFileSync(log,'utf8')),
        verified:child.code===0&&child.signal===null&&!child.timedOut&&!child.launchFailed&&hasReceipt}
      write('ui-diagnostic-'+round+'.json',result)
      records.push({round,mode,verified:result.verified,timedOut:result.timedOut,launchFailed:result.launchFailed})
      check()
      // Exact original full-verifier fail-stop on a wrapper timeout, even if kill was confirmed.
      // Ordinary Playwright assertion red is a normal process exit and does not halt either lane.
      must(!child.timedOut, 'UI_PROCESS_TIMEOUT')
      must(child.signal===null, 'UI_PROCESS_SIGNAL')
      must(!child.launchFailed, 'UI_PROCESS_LAUNCH_FAILED')
    }
  } finally {
    const treeConfirmed = !serverExited&&!serverFault&&stopOwnedTree(server,serverSpawned,serverExited)
    const until=Date.now()+10000
    do{
      if((serverExited||serverFault)&&!(await poll())){stopped=true;break}
      await new Promise(r=>setTimeout(r,250))
    }while(Date.now()<until)
    must(stopped&&treeConfirmed,'UI_SERVER_CLEANUP_UNCONFIRMED')
  }
}
// Deliberately separate lane control to test fail-stop and nonblocking assertion reds.
// No exception text from a child operation is exported unless it is a fixed enum.
async function runLanes({serve,analyze,check,write,has}) {
  const ui=[],owner=[]
  const failStops=['UI_PORT_ALREADY_LIVE','UI_SERVER_FAILED','UI_SERVER_TIMEOUT',
    'UI_SERVER_CLEANUP_UNCONFIRMED','UI_PROCESS_TIMEOUT','UI_PROCESS_SIGNAL','UI_PROCESS_LAUNCH_FAILED']
  let halted=null
  try{await serve(ui)}catch(error){halted=failStops.includes(error?.message)?error.message:'UI_DIAGNOSTIC_BLOCKED'}
  // The original verifier forbids further work after a wrapper timeout or
  // unproved cleanup. Never let a subsequent lane mask a polluted environment.
  for(let i=ui.length;i<3;i++){
    const blocked={round:i+1,mode:ROUNDS[i],verified:false,blocked:halted??'UI_INCOMPLETE'}
    ui.push(blocked);const name='ui-diagnostic-'+(i+1)+'.json'
    if(!has(name))write(name,blocked)
  }
  let ownerBlocked=!!halted
  for(let round=1;round<=3;round++){
    check()
    const name='owner-diagnostic-'+round+'.json'
    if(ownerBlocked){
      const blocked={round,verified:false,blocked:halted??'EARLIER_OWNER_CLEANUP_UNCONFIRMED'}
      owner.push(blocked);write(name,blocked);continue
    }
    try {
      const record=analyze(round)
      owner.push({round,verified:record.verified,error:record.error})
      // Original nonzero assertion exit with a complete, clean report may continue;
      // wrapper errors / absent report / unproved cleanup cannot.
      if(!record.receiptSha||record.unsafeToContinue===true)ownerBlocked=true
    } catch {
      ownerBlocked=true
      const blocked={round,verified:false,blocked:'OWNER_INVOCATION_FAILED'}
      owner.push(blocked)
      if(!has(name))write(name,blocked)
    }
    check()
  }
  check()
  return summary(owner,ui,true,true,halted)
}
async function main(){
  const root=fs.realpathSync('.'), [publicRoot,isolated]=process.argv.slice(2).map(p=>fs.realpathSync(p))
  const env=process.env,sha=env.GITHUB_SHA
  must(process.platform==='win32'&&env.GITHUB_ACTIONS==='true'&&env.RUNNER_ENVIRONMENT==='github-hosted'&&env.CANVAS_V2_ISOLATED_RUNNING==='1'&&env.GITHUB_REF===BRANCH&&/^[a-f0-9]{40}$/.test(sha),'WRONG_HOSTED_QA')
  const git=(...args)=>execFileSync('git',args,{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe'],maxBuffer:16*1024*1024})
  const rev=(...args)=>git(...args).toString().trim()
  const checkSource=()=>{
    must(rev('rev-parse','HEAD')===sha&&rev('show','-s','--format=%P','HEAD')===BASE&&rev('rev-parse',BASE+'^{tree}')===TREE&&
      !git('status','--porcelain=v1','-uall').length&&exactAdditions(git('diff','--name-status','--no-renames','-z',BASE,'HEAD'))&&
      rev('rev-parse','HEAD:'+UI)===UI_BLOB&&rev('hash-object','--',UI)===UI_BLOB,'CANDIDATE_DRIFT')
    for(const name of EXPECT){
      must(/^100644 blob [a-f0-9]{40}\t/.test(git('ls-tree','HEAD','--',name).toString())&&regularFile(path.join(root,name)),'QA_FILE_MODE')
    }
  }
  checkSource()
  const isolation=JSON.parse(fs.readFileSync(path.join(publicRoot,'isolation.json'),'utf8'))
  must(isolation.sha===sha&&isolation.status==='active'&&isolation.fixtureOnly===true&&isolation.humanApproval==='not-performed'&&isolation.installedPackage===false&&
    isolation.sandbox==='hosted-windows-firewall'&&/^v22\./.test(process.version)&&isolation.node22Version===process.version,'ISOLATION_UNPROVEN')
  const node24=env.CANVAS_V2_NODE24_PATH
  must(typeof node24==='string'&&path.isAbsolute(node24)&&regularFile(node24)&&node24.toLowerCase()!==process.execPath.toLowerCase()&&
    /^v24\./.test(isolation.node24Version)&&hash(fs.readFileSync(node24))===isolation.node24Sha256&&
    execFileSync(node24,['--version'],{timeout:10000,stdio:['ignore','pipe','ignore'],windowsHide:true}).toString().trim()===isolation.node24Version,'RUNTIME_MISMATCH')
  must(root!==publicRoot&&root!==isolated&&publicRoot!==isolated&&!pathIn(isolated,publicRoot)&&!pathIn(publicRoot,isolated)&&!pathIn(root,publicRoot)&&!pathIn(root,isolated),'ROOT_OVERLAP')
  for(const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','CANVAS_DATA_DIR']){
    const p=fs.realpathSync(env[key]);must(p===isolated||pathIn(isolated,p),'PRIVATE_ROOT_REQUIRED')
  }
  for(const key of ['CANVAS_LOCAL_AGENT_INSTALL_ROOT','CANVAS_AGENT_DESKTOP_BUILD_DIR','ELECTRON_RUN_AS_NODE','CANVAS_LICENSE_DEV_BYPASS','CANVAS_ACCEPTANCE_HUMAN_REVIEW','CANVAS_DISTRIBUTION','CANVAS_QA_BROWSER_CHANNEL','CANVAS_QA_URL','BROWSER_ORIGIN','FOCUS_QA_RECEIPT','CANVAS_QA_GATE_PORT','CANVAS_AGENT_PROBE_KEY'])must(!env[key],'QA_OVERRIDE_PRESENT')
  function write(name,value){
    must(/^(?:build|owner-diagnostic-[1-3]|ui-diagnostic-[1-3]|summary)\.json$/.test(name),'PUBLIC_FILE_NAME')
    fs.writeFileSync(path.join(publicRoot,name),JSON.stringify({source:BASE,sourceTree:TREE,head:sha,run:env.GITHUB_RUN_ID,buildReceipt:initial??null,...value},null,2)+'\n',{flag:'wx'})
  }
  must(!fs.existsSync(path.join(root,'out')),'PREEXISTING_BUILD')
  const log=path.join(isolated,'build.log'),fd=fs.openSync(log,'wx')
  let result
  try {
    // Same fixed pnpm command/toolchain and QA mode as the original full gate.
    result=spawnSync('pnpm',['run','build:qa'],{cwd:root,shell:true,env:{...env,CANVAS_OWNER:'1'},stdio:['ignore',fd,fd],windowsHide:true,timeout:1200000})
  } finally {fs.closeSync(fd)}
  checkSource()
  let initial
  if(result.status===0&&!result.error&&result.signal===null)initial=manifest(root)
  write('build.json',{exit:result.status,signal:result.signal,rawLogSha256:hash(fs.readFileSync(log)),build:initial??null,verified:!!initial})
  must(!!initial,'QA_BUILD_FAILED')
  const check=()=>{checkSource();must(same(manifest(root),initial),'QA_BUILD_DRIFT')}
  const resultSummary=await runLanes({
    serve:ui=>serveUi(root,isolated,publicRoot,check,write,ui),
    analyze:round=>analyzeRound(publicRoot,isolated,round,initial),
    check,write,has:name=>fs.existsSync(path.join(publicRoot,name))
  })
  write('summary.json',{...resultSummary,humanApproval:'not-performed',paidRequestsAuthorized:0,nativeScope:'source QA hosted Windows; not packaged distribution'})
  console.log('Targeted diagnostic only:',resultSummary.verified?'6/6':'not all original rounds passed')
  process.exitCode=resultSummary.verified?0:1
}
if(require.main===module)main().catch(()=>{console.error('CLEANUP_DUAL_DIAGNOSTIC_BLOCKED');process.exitCode=1})
module.exports={exactAdditions,summary,pathIn,manifest,syntheticFocusReceipt,focusCoverage,runLanes,EXPECT,ROUNDS}
