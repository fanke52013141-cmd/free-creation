/* eslint-disable @typescript-eslint/no-require-imports */
// 流程总览面板可视化验收：真实渲染器里跑到等待人工态，打开总览面板并截图（确定性夹具，无费用）。
const { spawn } = require('node:child_process')
const { createServer } = require('node:http')
const { mkdtemp, readFile, writeFile, mkdir, copyFile } = require('node:fs/promises')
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
  const evidence = qaOutputPath('qa/agent-flow-overview-visual/desktop')
  await mkdir(evidence, { recursive: true })
  let requests = 0
  const provider = createServer(async (request, response) => {
    try {
      let body = ''
      for await (const chunk of request) body += chunk
      if (++requests > 90) throw new Error('FIXTURE_BUDGET')
      const json = JSON.parse(body)
      const names = (json.tools ?? []).map((tool) => tool.function.name)
      const userContent = json.messages.filter((message) => message.role === 'user').at(-1).content
      let chunks
      if (names.length === 0) {
        chunks = [
          { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { content: 'private-fov-discussion-reply' }, finish_reason: null }] },
          { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
        ]
      } else {
        let name, args
        if (names.includes('review_assets')) {
          const passed = String(userContent).startsWith('交付：')
          name = 'review_assets'
          args = { passed, feedback: passed ? '符合交付要求' : '缺少交付：前缀', issues: passed ? [] : [{ subjectIndex: 0, feedback: '补齐交付：前缀' }] }
        } else {
          const input = JSON.parse(userContent)
          if (names.includes('dispatch_agent')) {
            name = 'finish_flow'
            args = { outputs: input.completed?.at(-1)?.outputs ?? [] }
          } else if (input.receipts.length < 2) {
            const target = input.rework
              ? input.targets.find((t) => t.nodeId === 'shape:e2-repair').nodeId
              : input.targets[0].nodeId
            name = 'execute_node'
            args = { targetNodeId: target }
          } else if (input.mode === 'collaborative' && !input.humanAccepted) {
            name = 'wait_for_human'
            args = {}
          } else {
            name = 'finish_task'
            args = { outputs: input.receipts.at(-1).outputRefs }
          }
        }
        chunks = [
          { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call-${requests}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
          { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }
        ]
      }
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
      if (server.exitCode !== null) throw new Error('FOV_VITE_UNAVAILABLE')
      try {
        const [indexResponse, editorModuleResponse] = await Promise.all([fetch(rendererUrl), fetch(`${rendererUrl}/src/stores/editor.ts`)])
        const moduleType = editorModuleResponse.headers.get('content-type') ?? ''
        if (indexResponse.ok && editorModuleResponse.ok && !moduleType.includes('text/html')) break
      } catch { /* readiness */ }
      if (Date.now() > deadline) throw new Error('FOV_VITE_TIMEOUT')
      await new Promise((done) => setTimeout(done, 250))
    }
    const env = { ...process.env, CANVAS_AGENT_RENDERER_URL: rendererUrl, CANVAS_AGENT_FIXTURE_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1` }
    delete env.ELECTRON_RUN_AS_NODE
    const exit = await new Promise((done, reject) => {
      const child = spawn(require('electron'), [resolve('out/main/agent-flow-desktop.js'), `--agent-directory=${directory}`, '--agent-phase=execute', '--flow-overview-visual'], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
      let stderr = ''
      child.stderr.on('data', (chunk) => { stderr += chunk })
      const timer = setTimeout(() => { child.kill(); reject(new Error('FOV_ELECTRON_TIMEOUT')) }, 300000)
      child.on('error', (error) => { clearTimeout(timer); reject(error) })
      child.on('exit', (code, signal) => { clearTimeout(timer); if (stderr) require('node:fs').writeFileSync(join(directory, 'harness-stderr.log'), stderr); done({ code, signal }) })
    })
    const report = JSON.parse(await readFile(join(directory, 'execute-report.json'), 'utf8'))
    await writeFile(join(evidence, 'execute-report.json'), JSON.stringify(report, null, 2))
    try { await copyFile(join(directory, 'flow-overview.png'), join(evidence, 'flow-overview.png')) } catch { /* screenshot optional */ }
    for (const file of report.report?.stateScreenshots ?? []) await copyFile(join(directory, file), join(evidence, file))
    if (exit.code !== 0 || report.status !== 'pass') throw new Error(`FOV_ACCEPTANCE_FAILED: code=${exit.code} report=${JSON.stringify(report).slice(0, 400)}`)
    const contextForm = report.report.contextForm
    if (!contextForm?.rendered || !contextForm.emptyDisabled || !contextForm.nonemptyEnabled || !contextForm.dispatched)
      throw new Error('FOV_CONTEXT_FORM_EVIDENCE_MISSING')
    if (!contextForm.oversizeDisabled || !contextForm.oversizeInert ||
        contextForm.oversizedBytes !== 1202 || contextForm.budgetLimit !== 1024)
      throw new Error('FOV_CONTEXT_BUDGET_EVIDENCE_MISSING')
    const labels = new Map(report.report.fixtureStates.map(({ state, label }) => [state, label]))
    for (const state of labels.keys()) {
      if (!report.report.stateScreenshots.includes(`flow-overview-state-${state}.png`))
        throw new Error(`FOV_STATE_SCREENSHOT_MISSING:${state}`)
    }
    for (const [state, label] of [
      ['waiting-human', '等待人工'],
      ['waiting-tool', '等待工具结果'],
      ['waiting-host', '等待宿主恢复'],
      ['waiting-reconcile', '等待核对'],
      ['skipped', '已跳过'],
      ['stale', '旧交付已过期'],
      ['stalled', '流程停滞']
    ]) {
      if (labels.get(state) !== label) throw new Error(`FOV_STATE_LABEL_MISMATCH:${state}:${labels.get(state)}`)
    }
    console.log(`Flow overview visual captured: ${evidence}`)
  } finally {
    server.kill()
    provider.close()
  }
})().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1 })
