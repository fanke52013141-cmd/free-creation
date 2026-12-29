/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Real Windows Electron (personal QA build), real preload/main/gateway/SQLite;
// controllable HTTP providers bound exclusively to loopback, no user DB or real keys.
// Run with CANVAS_OWNER=1 after build:qa; --fixture-self-test tests HTTP only.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { mkdtemp, mkdir, readFile, writeFile, rm } = require('node:fs/promises')
const { createServer } = require('node:http')
const { tmpdir } = require('node:os')
const { basename, dirname, join, resolve } = require('node:path')
const { createCanvas } = require('@napi-rs/canvas')
const { _electron } = require('playwright')
const { cli, ok, startMcp, mcpOk, sleep, root } = require('./lib/e2e-transport.cjs')
const { revealNativeAction } = require('./lib/reveal-native-action.cjs')
const operations = ['image-gen', 'video', 'speech', 'ai-process', 'chat']
const marker = (op) => `QA_BG_${op.replaceAll('-', '_').toUpperCase()}`
const answer = (op) => `QA_COMPLETE_${op}`
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const out = resolve(root, 'qa/background-native')
const fixtureVideo = 'doubao-seedance-2-0-260128'
const fixtureSpeech = 'seed-audio-1.0'
const fixtureText = 'gpt-4o-mini'
const onlyLoopback = (url) => new URL(url).hostname === '127.0.0.1'
async function waitFor(predicate, label, limit = 75_000) {
  const deadline = Date.now() + limit
  do { const value = await predicate(); if (value) return value; await sleep(150) } while (Date.now() < deadline)
  throw new Error(`TIMEOUT:${label}`)
}
async function makeFixture() {
  const bytes = {
    'image-gen': createCanvas(64, 64).toBuffer('image/png'),
    video: await readFile(join(root, 'test/fixtures/agent-video.mp4')),
    speech: await readFile(join(root, 'test/fixtures/agent-audio.wav'))
  }
  const facts = { posts: [], cancelled: [], closedEarly: [], unexpected: [], validationRequests: 0, polls: 0, downloads: 0 }
  const pending = new Map()
  let setup = true
  const json = (res, body, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  function chat(res, body, text) {
    if (body.stream) {
      const chunk = (delta, finish_reason) => ({ id:'qa-fixture', object:'chat.completion.chunk', created:1, model:fixtureText, choices:[{index:0,delta,finish_reason}] })
      res.writeHead(200, {'content-type':'text/event-stream'}).end(`data: ${JSON.stringify(chunk({ role:'assistant', content:text }, null))}\n\ndata: ${JSON.stringify(chunk({}, 'stop'))}\n\ndata: [DONE]\n\n`)
    } else json(res, {id:'qa-fixture',object:'chat.completion',created:1,model:fixtureText,choices:[{index:0,message:{role:'assistant',content:text},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:2,total_tokens:4}})
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    try {
      if (req.method === 'DELETE') { facts.cancelled.push(url.pathname); return json(res, {}, 200) }
      if (req.method === 'GET' && url.pathname === '/video/v3/contents/generations/tasks/qa-video') {
        facts.polls++; return json(res, { id:'qa-video', status:'succeeded', content:{video_url:`${base()}/download/video` } })
      }
      if (req.method === 'GET' && url.pathname === '/download/video') {
        facts.downloads++; return res.writeHead(200, {'content-type':'video/mp4','content-length':bytes.video.length}).end(bytes.video)
      }
      const chunks = []
      for await (const chunk of req) { chunks.push(chunk); if (chunks.reduce((a,b)=>a+b.length,0)>1_000_000) throw new Error('FIXTURE_INPUT_BUDGET') }
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = JSON.parse(raw || '{}')
      if (req.method !== 'POST') throw new Error('UNEXPECTED_METHOD')
      const op = operations.find((item) => raw.includes(marker(item)))
      if (setup && !op && url.pathname === '/text/v1/chat/completions') { facts.validationRequests++; return chat(res, body, 'QA model validation') }
      const expected = { 'image-gen':'/image/v1/images/generations',video:'/video/v3/contents/generations/tasks',speech:'/audio/api/v3/tts/create','ai-process':'/text/v1/chat/completions',chat:'/text/v1/chat/completions' }
      if (!op || setup || expected[op] !== url.pathname) throw new Error('UNEXPECTED_TEST_REQUEST')
      facts.posts.push(op)
      if (pending.has(op) || facts.posts.filter((item)=>item===op).length!==1) throw new Error('DUPLICATE_PROVIDER_SUBMIT')
      res.once('close', () => { if (!res.writableEnded) facts.closedEarly.push(op) })
      pending.set(op, () => {
        pending.delete(op)
        if (res.destroyed || res.writableEnded) throw new Error(`PROVIDER_REQUEST_NOT_LIVE:${op}`)
        if (op === 'image-gen') return json(res, { data:[{url:`data:image/png;base64,${bytes[op].toString('base64')}`} ] })
        if (op === 'video') return json(res, { id:'qa-video' })
        if (op === 'speech') return json(res, { code:0, audio:bytes[op].toString('base64') })
        return chat(res, body, answer(op))
      })
    } catch (error) { facts.unexpected.push(String(error.message)); if (!res.headersSent) json(res,{error:{message:'controlled fixture rejected request'}},400); else res.destroy() }
  })
  function base() { return `http://127.0.0.1:${server.address().port}` }
  await new Promise((done,reject) => {server.once('error',reject);server.listen(0,'127.0.0.1',done)})
  return { base:base(), bytes, facts, pending, finishSetup:()=>{setup=false}, release:(op)=>{assert.ok(pending.has(op),`NO_PENDING_${op}`); pending.get(op)()}, close:async()=>{server.closeAllConnections();await new Promise(done=>server.close(done))} }
}
async function fixtureSelfTest() {
  const f=await makeFixture()
  try {
    const initial=await fetch(f.base+'/text/v1/chat/completions',{method:'POST',body:JSON.stringify({stream:false,messages:[{role:'user',content:'test'}]})})
    assert.equal(initial.status,200); assert.match((await initial.json()).choices[0].message.content,/QA model validation/)
    f.finishSetup()
    const paths=['/image/v1/images/generations','/video/v3/contents/generations/tasks','/audio/api/v3/tts/create','/text/v1/chat/completions','/text/v1/chat/completions']
    for (const [i,op] of operations.entries()) {
      const response=fetch(f.base+paths[i],{method:'POST',body:JSON.stringify({prompt:marker(op),stream:op==='chat'})})
      await waitFor(()=>f.pending.has(op),`fixture_${op}`,3000)
      f.release(op); const result=await response; assert.equal(result.status,200)
      const body=await result.text()
      if(op==='image-gen') assert.match(body,/data:image\/png;base64,/)
      else if(op==='speech') assert.equal(sha256(Buffer.from(JSON.parse(body).audio,'base64')),sha256(f.bytes.speech))
      else if(op==='video') { assert.equal(JSON.parse(body).id,'qa-video'); const state=await(await fetch(f.base+'/video/v3/contents/generations/tasks/qa-video')).json(); assert.ok(onlyLoopback(state.content.video_url)); assert.equal(sha256(Buffer.from(await(await fetch(state.content.video_url)).arrayBuffer())),sha256(f.bytes.video)) }
      else assert.match(body,new RegExp(answer(op)))
    }
    assert.deepEqual(f.facts.posts,operations); assert.deepEqual(f.facts.closedEarly,[]); assert.deepEqual(f.facts.cancelled,[]); assert.deepEqual(f.facts.unexpected,[])
    console.log(JSON.stringify({scope:'fixture HTTP only; NOT native acceptance',ok:true,...f.facts}))
  } finally {await f.close()}
}
async function runNative() {
  assert.equal(process.platform, 'win32', 'Native Windows acceptance must run on Windows')
  assert.equal(process.env.CANVAS_OWNER, '1', 'Personal QA build/test with CANVAS_OWNER=1 required')
  const sha=execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim()
  if(process.env.GITHUB_SHA) assert.equal(sha,process.env.GITHUB_SHA,'candidate SHA mismatch')
  await mkdir(out,{recursive:true})
  const dir=await mkdtemp(join(tmpdir(),'canvas-background-all-qa-'))
  const fixture=await makeFixture()
  const receipt={sha,platform:process.platform,scope:'native Windows Electron personal QA build; real UI/main/preload/SQLite; loopback HTTP only',ok:false,cases:[],facts:fixture.facts,setup:[],limitations:['QA build, not extracted release package','no real provider or paid task','application remains open while project changes','only the five specified single-node types']}
  let app,mcp,page
  const invoke=async(op,input)=>ok(await cli(dir,op.split('.'),input),op)
  const disk=async(id)=>JSON.parse(await readFile(join(dir,'projects',id,'project.json'),'utf8'))
  const readRecord=async(p)=>(await disk(p.id)).tldrawSnapshot.store[p.nodeId]
  const canvas=(p)=>page.locator(`[data-local-agent-project="${p.id}"] .tl-canvas`)
  const card=(p)=>page.locator(`.node-card-wrap[data-node-id="${p.nodeId}"]`)
  async function create(name,ops) {
    const id=(await invoke('project.create',{name})).meta.id
    await invoke('project.open',{projectId:id}); await canvas({id}).waitFor()
    const version=(await invoke('project.get',{projectId:id})).meta.graphVersion
    const patch=await invoke('graph.patch',{projectId:id,expectedGraphVersion:version,ops})
    const nodeId=patch.created.find(item=>item.ref==='probe')?.nodeId
    assert.ok(nodeId,`missing ${name} probe`)
    return {name,id,nodeId}
  }
  async function openGui(p) { await page.getByRole('button',{name:`打开项目 ${p.name}`,exact:true}).click();await canvas(p).waitFor() }
  async function switchGui(p) { await page.getByRole('button',{name:'项目',exact:true}).click();await page.getByRole('region',{name:'切换项目'}).getByRole('button',{name:p.name,exact:true}).click();await canvas(p).waitFor() }
  try {
    const env={...process.env,CANVAS_DATA_DIR:dir,NO_PROXY:'127.0.0.1,localhost',no_proxy:'127.0.0.1,localhost'}
    delete env.ELECTRON_RUN_AS_NODE
    app=await _electron.launch({executablePath:require('electron'),args:[root,'--local-agent-access',`--user-data-dir=${join(dir,'chromium')}`],env})
    page=await app.firstWindow();page.setDefaultTimeout(35_000)
    await page.getByRole('button',{name:'新建项目',exact:true}).waitFor()
    const provider=async(specId,path,model,modality)=>{
      assert.ok(onlyLoopback(fixture.base+path))
      const r=await page.evaluate(input=>window.api.gateway.saveProvider(input),{name:`QA ${modality}`,specId,baseURL:fixture.base+path,apiKey:'offline-qa-placeholder',models:[{id:model,name:model,modality}]})
      assert.ok(r.ok,r.error?.message);assert.equal(r.data.baseURL,fixture.base+path);return r.data
    }
    const image=await provider('toapis','/image/v1','gpt-image-2','image')
    const video=await provider('seedance','/video/v3',fixtureVideo,'video')
    const speech=await provider('volc-speech','/audio',fixtureSpeech,'audio')
    const text=await provider('relay','/text/v1',fixtureText,'text')
    // This is actual validation against our loopback text endpoint. No fake verified DB row.
    const defs=await page.evaluate(id=>window.api.models.listDefinitions(id),`legacy-${text.id}`)
    assert.ok(defs.ok,defs.error?.message)
    const def=defs.data.find(item=>item.modelId===fixtureText);assert.ok(def,'missing migrated text definition')
    const verified=await page.evaluate(input=>window.api.models.validate(input),{connectionId:def.connectionId,modelDefinitionId:def.id,operation:'text.generate',allowCost:true})
    assert.ok(verified.ok,verified.error?.message);assert.equal(verified.data.status,'verified',verified.data.message)
    for (const featureKey of ['text.process','chat.generate']) {
      const binding=await page.evaluate(input=>window.api.models.saveBinding(input),{featureKey,connectionId:def.connectionId,modelDefinitionId:def.id,operation:'text.generate'})
      assert.ok(binding.ok,binding.error?.message)
    }
    receipt.setup.push('real loopback text model validated/bound; all providers are isolated localhost')
    fixture.finishSetup()
    const textKey=`${text.id}::${fixtureText}`
    const b=await create('QA Background B',[{action:'node.create',ref:'probe',nodeType:'text',x:240,y:160,text:'B sentinel',title:'B sentinel'}])
    const bOriginal=await readRecord(b);assert.equal(bOriginal.props.text,'B sentinel')
    // Public CLI and MCP share the real main IPC. No replacement of window.api or executor.
    mcp=await startMcp(dir)
    for (const op of operations) {
      const name=`QA Background ${op}`
      const config={ 'image-gen':{providerKey:image.id,modelKey:`${image.id}::gpt-image-2`,count:1}, video:{modelKey:`${video.id}::${fixtureVideo}`,mode:'text'}, speech:{backend:'volc',providerId:speech.id,modelId:fixtureSpeech,voiceId:''}, 'ai-process':{modelKey:textKey,system:'Respond briefly',mode:'text'},chat:{} }[op]
      const textValue=op==='chat'?JSON.stringify({modelKey:textKey,messages:[],autoCompress:false}):op==='ai-process'?'':marker(op)
      const ops=[{action:'node.create',ref:'probe',nodeType:op,title:name,x:320,y:160,text:textValue,config}]
      if(op==='ai-process') ops.unshift({action:'node.create',ref:'input',nodeType:'text',title:'QA input',x:0,y:160,text:marker(op)})
      if(op==='ai-process') ops.push({action:'edge.create',from:{nodeId:'input',portId:'out-text'},to:{nodeId:'probe',portId:'in-text'}})
      const a=await create(name,ops); const row={operation:op,projectId:a.id,nodeId:a.nodeId,phase:'created',ok:false};receipt.cases.push(row)
      await card(a).waitFor()
      await card(a).hover()
      // A tall speech card can extend under the intentionally fixed bottom dock
      // at 1024x720. Navigate the canvas as a user would, then click the actual
      // same node button with normal Playwright pointer actionability checks.
      const label={'image-gen':'生成图片',video:'生成视频',speech:'合成语音','ai-process':'运行节点',chat:'打开悬浮对话'}[op]
      const mainAction=card(a).getByRole('button',{name:label,exact:true})
      row.pointerReveal=[]
      row.zoomOutSteps=await revealNativeAction(page,mainAction,{
        samples:row.pointerReveal,
        onObscured:()=>page.screenshot({path:join(out,`${op}-pointer-obscured.png`)}),
        onRevealed:()=>page.screenshot({path:join(out,`${op}-pointer-revealed.png`)})
      })
      await mainAction.click()
      if(op==='chat') {
        await page.getByRole('textbox',{name:'输入消息'}).fill(marker(op))
        await page.getByRole('button',{name:'发送消息',exact:true}).click()
      }
      await waitFor(()=>fixture.pending.has(op),`live provider request ${op}`,90_000);row.phase='submitted';row.requestsBeforeNavigation=fixture.facts.posts.filter(item=>item===op).length
      assert.equal(row.requestsBeforeNavigation,1)
      if(op==='chat') await page.getByRole('button',{name:'收起对话窗',exact:true}).click()
      // Two actual navigation paths, alternating project list and quick switch.
      if(op==='image-gen'||op==='speech') {
        await page.getByRole('button',{name:'回到主页',exact:true}).click()
        await page.getByRole('button',{name:`打开项目 ${a.name}`,exact:true}).waitFor()
        await openGui(b);row.navigation='home-then-B'
      } else {await switchGui(b);row.navigation='quick-switch-B'}
      row.phase='departed';assert.equal(fixture.facts.closedEarly.length,0);assert.ok(fixture.pending.has(op))
      await page.screenshot({path:join(out,`${op}-departed.png`)})
      // Actual provider only completes after leaving A, while B is active.
      fixture.release(op)
      const result=await waitFor(async()=>{const r=await readRecord(a);return r?.meta?.nodeRun?.status==='success'?r:null},`origin persisted ${op}`,110_000)
      assert.equal(fixture.facts.posts.filter(item=>item===op).length,1);assert.deepEqual(fixture.facts.cancelled,[]);assert.deepEqual(fixture.facts.closedEarly,[]);assert.deepEqual(fixture.facts.unexpected,[])
      const bAfter=await readRecord(b);assert.equal(bAfter.props.text,bOriginal.props.text);assert.equal(bAfter.props.nodeType,bOriginal.props.nodeType);assert.equal(bAfter.meta?.nodeRun,undefined);assert.equal(bAfter.meta?.nodeResult,undefined)
      row.phase='persisted';row.runId=result.meta.nodeRun.runId
      if(['image-gen','video','speech'].includes(op)) {
        const nodeResult=typeof result.meta.nodeResult==='string'?JSON.parse(result.meta.nodeResult):result.meta.nodeResult
        assert.ok(nodeResult?.selectedMediaId,'expected persisted media result')
        const media=await app.evaluate(({app},input)=>{
          const require=process.getBuiltinModule('module').createRequire(app.getAppPath()+'/package.json')
          const db=new(require('better-sqlite3'))(input.dir+'/app.db',{readonly:true})
          try{return db.prepare('SELECT id,path,kind,size_bytes FROM media WHERE id=?').get(input.mediaId)}finally{db.close()}
        },{dir,mediaId:nodeResult.selectedMediaId})
        assert.ok(media?.path.startsWith(`projects/${a.id}/media/`),'wrong SQLite project ownership')
        const contents=await readFile(join(dir,media.path));assert.equal(contents.length,media.size_bytes);assert.equal(sha256(contents),sha256(fixture.bytes[op]),'materialized bytes differ from loopback artifact');row.artifact={kind:media.kind,size:contents.length,sha256:sha256(contents)}
      } else if(op==='chat') {
        const last=JSON.parse(result.props.text).messages.at(-1);assert.equal(last.completion,'complete');assert.equal(last.content,answer(op))
      } else assert.match(JSON.stringify(result.meta.nodeResult),new RegExp(answer(op)))
      // Read both interfaces with the real host before visually re-opening the original.
      const cliRead=await invoke('project.get',{projectId:a.id});assert.equal(cliRead.meta.id,a.id)
      const mcpRead=mcpOk(await mcp.call('project.get',{projectId:a.id}),'mcp project.get');assert.equal(mcpRead.meta.id,a.id);assert.equal(mcpRead.meta.graphVersion,cliRead.meta.graphVersion)
      await switchGui(a);await card(a).locator('.node-status-success').waitFor()
      assert.equal((await readRecord(a)).meta.nodeRun.status,'success')
      await page.screenshot({path:join(out,`${op}-reopened.png`)})
      row.phase='reopened';row.requests=1;row.ok=true
      await writeFile(join(out,'receipt.json'),JSON.stringify(receipt,null,2))
    }
    assert.deepEqual(fixture.facts.posts,operations);assert.equal(fixture.pending.size,0);assert.ok(fixture.facts.polls>=1);assert.equal(fixture.facts.downloads,1);receipt.ok=true
  } catch(error) {receipt.error=String(error.stack??error).split(dir).join('[isolated QA data]');if(page)await page.screenshot({path:join(out,'failure.png')}).catch(()=>{});throw error}
  finally {
    try {await mcp?.close();await app?.close()} finally {await fixture.close();await writeFile(join(out,'receipt.json'),JSON.stringify(receipt,null,2));if(dirname(resolve(dir))===resolve(tmpdir())&&basename(dir).startsWith('canvas-background-all-qa-'))await rm(dir,{recursive:true,force:true,maxRetries:6,retryDelay:200})}
  }
  console.log(JSON.stringify({ok:receipt.ok,sha,scope:receipt.scope,cases:receipt.cases.length,facts:fixture.facts}))
}
;(process.argv.includes('--fixture-self-test')?fixtureSelfTest():runNative()).catch(error=>{console.error(error);process.exitCode=1})
