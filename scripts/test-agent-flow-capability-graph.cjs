/* eslint-disable @typescript-eslint/no-require-imports */
// ② capability 图节点桌面验收：真实渲染器执行 capability 图节点（复用 node.execute 账本端口）。
// 确定性夹具模型，无真实供应商、无费用。运行：node scripts/test-agent-flow-capability-graph.cjs
const { spawn } = require('node:child_process')
const { createServer } = require('node:http')
const { mkdtemp, readFile, writeFile, mkdir } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join, resolve, dirname } = require('node:path')
const { qaOutputPath } = require('./qa-output.cjs')

function reserveLoopbackPort() {
  return new Promise((resolvePort, reject) => {
    const probe = require('node:net').createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port
      probe.close((error) => (error ? reject(error) : resolvePort(port)))
    })
  })
}
;(async () => {
  const directory = await mkdtemp(join(tmpdir(), 'canvas-flow-agent-'))
  const extra = process.argv.includes('--v2-routing-extra')
  const d5=process.env.CANVAS_D5_SUPPLEMENTAL==='1'
  if(d5&&!extra)throw Error('D5_REQUIRES_ISOLATED_E6')
  const v2 = extra || process.argv.includes('--v2-routing')
  if (v2 && (process.env.CANVAS_AGENT_PROBE_KEY || process.env.CANVAS_AGENT_DESKTOP_BUILD_DIR || process.env.CANVAS_LOCAL_AGENT_INSTALL_ROOT)) throw new Error('V2_NATIVE_FIXTURE_ONLY')
  const evidence = qaOutputPath(extra ? 'qa/v2-e6-routing-extra/desktop' : v2 ? 'qa/v2-e6-routing/desktop' : 'qa/agent-capability-graph/desktop')
  await mkdir(evidence, { recursive: true })
  const parallel = v2 ? require('./foundation-v2/parallel-native-fixture.cjs').createParallelFixture(directory) : null
  const extension=extra ? require('./foundation-v2/e6-native-extra-fixture.cjs').extraFixture(directory) : null
  let requests = 0, d5Arrivals = 0
  const provider = createServer(async (request, response) => {
    try {
      if(d5)require('node:fs').writeFileSync(join(directory,'d5-request-count.txt'),String(++d5Arrivals))
      let body = ''
      for await (const chunk of request) body += chunk
      const ordinal=++requests
      if (ordinal > (extra ? 100 : v2 ? 64 : 40)) throw new Error('FIXTURE_BUDGET')
      const json = JSON.parse(body)
      const image=extension?.image(request,json)
      if(image){response.writeHead(200,{'Content-Type':'application/json'});response.end(JSON.stringify(image));return}
      const names = (json.tools ?? []).map((tool) => tool.function.name)
      const userContent = json.messages.filter((message) => message.role === 'user').at(-1).content
      const extraDecision=extension?.decide(userContent,names)
      const input = extraDecision ? null : JSON.parse(userContent)
      let name, args
      const decision = extraDecision || (parallel ? await parallel(input) : null)
      if (decision) {
        name = decision.name; args = decision.args
      } else if (names.includes('dispatch_agent')) {
        // 图模式协调器不应调用主控决策模型；若调用则直接完成（验收会断言 modelCalls）。
        name = 'finish_flow'
        args = { outputs: input.completed?.at(-1)?.outputs ?? [] }
      } else if (input.receipts.length < 2) {
        name = 'execute_node'
        args = { targetNodeId: input.targets[0].nodeId }
      } else {
        name = 'finish_task'
        args = { outputs: input.receipts.at(-1).outputRefs }
      }
      const chunks = [
        { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call-${ordinal}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
        { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }
      ]
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n')
    } catch {
      response.writeHead(400)
      response.end('{}')
    }
  })
  const rendererPort = await reserveLoopbackPort()
  const rendererUrl = `http://127.0.0.1:${rendererPort}`
  const server = spawn(process.execPath, [join(dirname(require.resolve('vite/package.json')), 'bin/vite.js'), '--config', 'vite.browser.config.ts', '--host', '127.0.0.1', '--port', String(rendererPort), '--strictPort'], { stdio: 'ignore', windowsHide: true })
  try {
    await new Promise((done, reject) => { provider.once('error', reject); provider.listen(0, '127.0.0.1', done) })
    const deadline = Date.now() + 30000
    while (true) {
      if (server.exitCode !== null) throw new Error('CAP_VITE_UNAVAILABLE')
      try {
        const [indexResponse, editorModuleResponse] = await Promise.all([fetch(rendererUrl), fetch(`${rendererUrl}/src/stores/editor.ts`)])
        const moduleType = editorModuleResponse.headers.get('content-type') ?? ''
        if (indexResponse.ok && editorModuleResponse.ok && !moduleType.includes('text/html')) break
      } catch { /* readiness */ }
      if (Date.now() > deadline) throw new Error('CAP_VITE_TIMEOUT')
      await new Promise((done) => setTimeout(done, 250))
    }
    const env = { ...process.env, CANVAS_V2_ROUTING_NATIVE: v2 ? '1' : '0', CANVAS_V2_ROUTING_EXTRA: extra ? '1':'0', CANVAS_AGENT_RENDERER_URL: rendererUrl, CANVAS_AGENT_FIXTURE_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1` }
    delete env.ELECTRON_RUN_AS_NODE
    const launch = phase => new Promise((done, reject) => {
      const child = spawn(require('electron'), [resolve('out/main/agent-flow-desktop.js'), `--agent-directory=${directory}`, '--agent-phase='+phase, '--capability-graph', ...(!v2 ? ['--synthetic-capability-review'] : [])], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
      let stderr = ''
      child.stderr.on('data', (chunk) => { stderr += chunk })
      const timer = setTimeout(() => { child.kill(); reject(new Error('CAP_ELECTRON_TIMEOUT')) }, v2 ? 720000 : 240000)
      child.on('error', (error) => { clearTimeout(timer); reject(error) })
      child.on('exit', (code, signal) => { clearTimeout(timer); if (stderr) require('node:fs').writeFileSync(join(directory, 'harness-'+phase+'-stderr.log'), stderr); done({ code, signal }) })
    })
    const captureD5Progress=async phase=>{if(d5)await require('node:fs/promises').copyFile(join(directory,`d5-${phase}-progress.txt`),join(evidence,`d5-${phase}-progress.txt`)).catch(e=>{if(e.code!=='ENOENT')throw e})}
    const exit=await launch('execute').finally(()=>captureD5Progress('execute'))
    if (v2) {
      const { copyFile } = require('node:fs/promises')
      try { await copyFile(join(directory,'v2-routing-partial.json'),join(evidence,'v2-routing-partial.json')) } catch (e) { if (e.code !== 'ENOENT') throw e }
    }
    let report
    try { report = JSON.parse(await readFile(join(directory,'execute-report.json'),'utf8')) }
    catch(error) {
      if (v2) {
        await require('node:fs/promises').copyFile(join(directory,'harness-execute-stderr.log'),join(evidence,'harness-stderr.log')).catch(()=>{})
        throw new Error('V2_DESKTOP_NO_REPORT: exit='+exit.code+' signal='+exit.signal)
      }
      throw error
    }
    await writeFile(join(evidence, 'execute-report.json'), JSON.stringify(report, null, 2))
    if (exit.code !== 0 || report.status !== 'pass') throw new Error(`CAP_ACCEPTANCE_FAILED: code=${exit.code} report=${JSON.stringify(report).slice(0, 300)}`)
    if(extra){
      const before=requests
      const reopened=await launch('reopen').finally(()=>captureD5Progress('reopen'))
      const reopenedReport=JSON.parse(await readFile(join(directory,'reopen-report.json'),'utf8'))
      await writeFile(join(evidence,'reopen-report.json'),JSON.stringify(reopenedReport,null,2))
      if(reopened.code!==0||reopenedReport.status!=='pass'||requests!==before)throw Error('E6_REOPEN_FAILED')
      if(d5){
        const phases=[]
        for(const phase of ['execute','reopen'])phases.push(JSON.parse(await readFile(join(directory,`d5-${phase}.json`),'utf8')))
        await writeFile(join(evidence,'d5-readonly-summary.json'),JSON.stringify(phases,null,2))
      }
      await writeFile(join(evidence,'supplier-reopen-check.json'),JSON.stringify({before,after:requests,addedRequests:requests-before},null,2))
    }
    console.log(`Capability graph desktop passed: ${evidence}`)
  } finally {
    server.kill()
    provider.close()
  }
})().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1 })