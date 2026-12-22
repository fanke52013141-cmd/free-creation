/* P3 independent Chromium: production canvas + workbench UI with an isolated fake desktop bridge.
 * Real pointer/keyboard interactions; no claim about native IPC, source persistence or paid models. */
const { chromium } = require('playwright')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const url = new URL(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5397').origin
const out = process.env.CANVAS_QA_OUTPUT_ROOT || '/tmp/af-p3-qa-browser'
const checks = []
async function test(name, perform) {
  try {
    await perform()
    checks.push({ name, passed: true })
  } catch (error) {
    checks.push({ name, passed: false, error: String(error).slice(0, 1280) })
  }
}
;(async () => {
  fs.mkdirSync(out, { recursive: true })
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CANVAS_QA_BROWSER_BIN || '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  })
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } })
  page.setDefaultTimeout(5000)
  const outside = []
  const errors = []
  page.on('pageerror', (error) => {
    if (error.message !== 'The source image cannot be decoded.' &&
        !error.stack?.includes('fetchTranslation')) errors.push(error.message)
  })
  await page.route('**/*', (route) => {
    const uri = new URL(route.request().url())
    if (!['http:', 'https:'].includes(uri.protocol) || uri.origin === url) return route.continue()
    outside.push(uri.origin)
    return route.abort()
  })
  try {
    await page.goto(url, { timeout: 40_000 })
    await page.waitForSelector('.tl-canvas', { timeout: 32_000 })
    await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const panel = (await import('/src/stores/nodePanel.ts')).useNodePanelStore.getState()
      const ID = { collab: 'shape:qa-p3-coop', ai: 'shape:qa-p3-ai', human: 'shape:qa-p3-human' }
      const hash = (seed) => 'sha256:' + seed.repeat(64)
      const v1 = { assetId: 'p3-candidate-draft', versionId: 'p3-candidate-v1', sourceNodeId: ID.collab, sourcePortId: 'out-text' }
      const v2 = { ...v1, versionId: 'p3-adopted-v2' }
      const aiRef = { ...v1, assetId: 'p3-ai-delivery', versionId: 'p3-ai-v1', sourceNodeId: ID.ai }
      const rawContents = new Map([[v1.versionId, '仅候选 V1：尚未采用 🎬'], [aiRef.versionId, '独立的纯 AI 正式结果']])
      const cfg = (mode) => ({
        schemaVersion: 1,
        role: 'specialist',
        interactionMode: mode,
        modelDefinitionId: 'qa-p3-offline',
        skills: [],
        tools: [{ id: 'node.execute', version: '1' }],
        allowedNodeIds: [],
        maxSteps: 3,
        relations: []
      })
      const shapeProps = {
        human: { nodeType: 'human-task', title: 'P3 纯人工', config: JSON.stringify({
          schemaVersion: 1, outputType: 'text', instructions: '用户手动填写'
        }) },
        ai: { nodeType: 'agent', title: 'P3 纯 AI', config: JSON.stringify(cfg('autonomous')) },
        collab: { nodeType: 'agent', title: 'P3 人机协作', config: JSON.stringify(cfg('collaborative')) }
      }
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      for (const [index, key] of Object.keys(ID).entries()) editor.createShape({
        id: ID[key], type: 'node-card', x: 25 + index * 340, y: 150,
        props: { ...shapeProps[key], text: '独立 P3 验收原始配置' }
      })
      const baseline = (p = 'decision-pending') => {
        const task = {
          state: 'waiting',
          waitKind: 'human',
          taskId: 'p3-review-current',
          waitRevision: 1,
          decisions: 2,
          tools: 1,
          humanGate: {
            gateId: hash('a'), taskId: 'p3-review-current', waitRevision: 1, roleId: 'owner',
            allowed: ['edit', 'approve', 'reject', 'respond'],
            candidates: [v1], proposalRefs: [v1], purpose: 'adoption'
          }
        }
        const scope = {
          runId: 'p3-run', taskId: task.taskId, waitRevision: task.waitRevision,
          definitionRevision: hash('b'), gateId: task.humanGate.gateId
        }
        return {
          task, goal: '只核对冻结过的输入', revision: 0, messages: [],
          inputs: [], candidates: [v1], workingDraft: rawContents.get(v1.versionId),
          effectiveInputs: {
            state: 'ready', taskId: task.taskId, waitRevision: 1, planHash: hash('c'),
            budget: { limitBytes: 1024, usedBytes: 9, visibleBytes: 0 }, entries: []
          },
          discussionContext: {
            protocol: 'scoped-v2', state: 'ready',
            planHash: hash('c'), definitionRevision: hash('b'), round: 1,
            requestBudgetBytes: 32768, events: []
          },
          workbench: {
            scope, phase: p, inputs: { state: 'ready', count: 0 },
            candidateRefs: [v1], proposedRefs: [v1],
            declarations: [],
            delivery: { state: 'none', refs: [] }
          }
        }
      }
      const flags = { view: baseline(), calls: [], runs: [], staleResume: false, holdAi: false }
      const finish = (chosen = v2) => {
        const data = flags.view
        const { task } = data
        data.task = { state: 'completed', waitKind: null, taskId: task.taskId, waitRevision: task.waitRevision, decisions: 2, tools: 1 }
        delete data.workbench.scope.gateId
        delete data.workbench.decision
        data.workbench.phase = 'delivered'
        data.workbench.delivery = { state: 'confirmed', refs: [chosen], source: 'task-ledger' }
        return data.task
      }
      window.api.models.listDefinitions = async () => ({ ok: true, data: [{
        id: 'qa-p3-offline', connectionId: 'qa-p3-connection', enabled: true,
        capabilities: [{ operation: 'text.generate' }], agentToolCallingValidation: { status: 'verified' }
      }] })
      window.api.models.listConnections = async () => ({ ok: true, data: [{
        id: 'qa-p3-connection', enabled: true, protocol: 'openai-compatible'
      }] })
      window.api.flowAgentCollaboration = async ({ nodeId }) => ({
        ok: true,
        data: nodeId === ID.collab ? structuredClone(flags.view) : null
      })
      window.api.inspectFlowAgent = async ({ nodeId }) => ({
        ok: true,
        data: nodeId === ID.collab
          ? structuredClone(flags.staleResume ? { ...flags.view.task, waitRevision: 99 } : flags.view.task)
          : null
      })
      window.api.readFlowAsset = async ({ projectId, versionId }) => {
        const text = rawContents.get(versionId)
        const ref = [v1, v2, aiRef].find((item) => item.versionId === versionId)
        if (!ref || !text) return { ok: false, error: { code: 'ASSET_VERSION_MISSING', message: '找不到指定版本' } }
        return { ok: true, data: {
          projectId, ref, digest: hash('d'), ordinal: versionId === v2.versionId ? 2 : 1,
          graphVersion: 1, createdAt: 0, value: { kind: 'text', text }
        } }
      }
      window.api.cooperateFlowAgent = async (input) => {
        flags.calls.push(structuredClone(input))
        const data = flags.view
        data.revision++
        if (input.action === 'note' || input.action === 'discuss') {
          data.messages.push({ eventId: input.eventId, kind: input.action, text: input.text,
            actor: { kind: 'user', roleId: 'owner' },
            ...(input.action === 'discuss' ? { reply: '仅讨论，没有交付' } : {}) })
        } else if (input.action === 'submit') {
          const action = input.decision
          if (action === 'edit') rawContents.set(v2.versionId, input.editedOutput?.text)
          const selectedRefs = action === 'edit' ? [v2] : action === 'approve' ? [v1] : []
          const state = 'pending-resume'
          data.task.humanDecisionPending = {
            action, gateId: data.task.humanGate.gateId, taskId: data.task.taskId,
            waitRevision: data.task.waitRevision, state
          }
          data.workbench.decision = { action, state, selectedRefs }
          data.workbench.phase = ['approve', 'edit'].includes(action) ? 'delivery-pending' : 'decision-pending'
          data.workbench.delivery = { state: ['approve', 'edit'].includes(action) ? 'pending' : 'none', refs: [] }
        }
        return { ok: true, data: structuredClone(data) }
      }
      window.api.runFlowAgent = async (input) => {
        flags.runs.push(structuredClone(input))
        if (input.nodeId !== ID.collab && flags.holdAi) await new Promise((resolve) => { flags.releaseAi = resolve })
        if (input.nodeId !== ID.collab) return { ok: true, data: {
          task: { state: 'completed', waitKind: null, taskId: 'p3-ai-task', waitRevision: 0, decisions: 2, tools: 1 },
          refs: [aiRef], outputs: { 'out-text': { kind: 'text', text: rawContents.get(aiRef.versionId) } }
        } }
        const decision = flags.view.task.humanDecisionPending
        if (!decision || input.action !== 'continue' || input.expectedTaskId !== decision.taskId ||
            input.expectedWaitRevision !== decision.waitRevision)
          return { ok: false, error: { code: 'RESUME_CONFLICT', message: '过期，不继续' } }
        const chosen = flags.view.workbench.decision.selectedRefs[0]
        if (decision.action === 'reject') {
          const { task, workbench } = flags.view
          flags.view.task = { state: 'blocked', waitKind: null, taskId: task.taskId, waitRevision: 1, decisions: 2, tools: 1, code: 'HUMAN_REJECTED' }
          delete workbench.scope.gateId
          delete workbench.decision
          workbench.phase = 'rejected'
          workbench.code = 'HUMAN_REJECTED'
          return { ok: true, data: { task: flags.view.task, refs: [], outputs: {} } }
        }
        return { ok: true, data: { task: finish(chosen), refs: [chosen], outputs: {
          'out-text': { kind: 'text', text: rawContents.get(chosen.versionId) }
        } } }
      }
      window.qaP3 = {
        ID, flags,
        open(kind = 'collab') { panel.open('stage-studio', ID[kind], 'collaboration') },
        close() { panel.close() },
        setPhase(which) {
          flags.view = baseline()
          flags.staleResume = false
          if (which === 'stale') flags.view.workbench.scope.taskId = 'p3-superseded'
          if (which === 'legacy') {
            delete flags.view.workbench
            delete flags.view.discussionContext
            delete flags.view.effectiveInputs
            delete flags.view.task.humanGate
          }
          if (which === 'note') {
            flags.view.task.state = 'running'
            flags.view.task.waitKind = null
            delete flags.view.task.humanGate
            delete flags.view.workbench.scope.gateId
            flags.view.workbench.phase = 'running'
            flags.view.discussionContext = { protocol: 'scoped-v2', state: 'unavailable', code: 'AGENT_NOT_WAITING' }
          }
        },
        shape(kind) { return structuredClone(editor.getShape(ID[kind])) },
        placed(versionId) { return editor.getCurrentPageShapes().filter((s) => s.meta.agentAssetVersionId === versionId).length },
        resetRunCounters() { flags.runs.length = 0; flags.calls.length = 0 }
      }
      window.qaP3.open('human')
    })
    const dialog = page.getByRole('dialog', { name: '环节聚焦工作台' })
    const phase = dialog.locator('[data-agent-phase]').first()
    const inputs = dialog.locator('[data-agent-section="inputs"]')
    const candidate = dialog.locator('[data-agent-section="candidate"]')
    const delivery = dialog.locator('[data-agent-section="delivery"]')
    const state = delivery.locator('[data-agent-delivery-state]')
    const primary = dialog.locator('[data-agent-primary]').first()
    const versions = delivery.locator('[data-agent-delivery-version]')
    const composer = dialog.getByPlaceholder(/输入指令|输入问题|记录笔记/)
    const calls = () => page.evaluate(() => window.qaP3.flags.calls)
    const runs = () => page.evaluate(() => window.qaP3.flags.runs)
    const capture = (name) => page.screenshot({ path: path.join(out, name + '.png'), animations: 'disabled' })
    async function remount(which = 'base', mode = 'collab') {
      await page.evaluate((which) => { window.qaP3.setPhase(which); window.qaP3.close() }, which)
      await dialog.waitFor({ state: 'hidden' })
      await page.evaluate((mode) => window.qaP3.open(mode), mode)
      await dialog.waitFor()
    }

    await test('P3 UI 01 纯人没有模型入口，手工输入待交付与正式产出分开', async () => {
      await dialog.getByRole('heading', { name: 'P3 纯人工', exact: true }).waitFor()
      await inputs.waitFor()
      await delivery.waitFor()
      assert.equal(await dialog.getByRole('button', { name: '发送给 AI', exact: true }).count(), 0)
      const draft = dialog.getByRole('textbox', { name: '人工交付内容', exact: true })
      assert.equal(await candidate.locator('[data-agent-primary="submit-human"]').count(), 1)
      await draft.fill('P3 人工填写 🎭')
      assert.equal(await delivery.getByText('P3 人工填写 🎭', { exact: true }).count(), 0)
      assert.equal(await state.getAttribute('data-agent-delivery-state'), 'none')
      await capture('p3-01-human')
      await primary.click()
      await page.waitForFunction(() => Boolean(window.qaP3.shape('human').meta.humanTaskPending))
      const pending = await page.evaluate(() => JSON.parse(window.qaP3.shape('human').meta.humanTaskPending))
      assert.deepEqual(pending.value, { kind: 'text', text: 'P3 人工填写 🎭' })
      assert.equal((await runs()).length, 0)
    })
    await test('P3 UI 02 纯 AI 不要求人工采用，运行发出一个开始请求', async () => {
      await remount('base', 'ai')
      await dialog.getByRole('heading', { name: 'P3 纯 AI', exact: true }).waitFor()
      await inputs.waitFor()
      assert.equal(await dialog.getByRole('button', { name: /采用当前提案|拒绝本轮/ }).count(), 0)
      const before = (await runs()).length
      await page.evaluate(() => { window.qaP3.flags.holdAi = true })
      await primary.click()
      await page.waitForFunction((before) => window.qaP3.flags.runs.length === before + 1, before)
      assert.equal((await runs()).at(-1).action, 'start')
      assert.equal((await calls()).length, 0)
      await dialog.locator('[data-agent-phase="running"]').first().waitFor()
      await dialog.locator('[data-agent-config-frozen]').waitFor()
      const settingsText = dialog.getByRole('textbox', { name: '提示词 / 指令', exact: true })
      assert.equal(await settingsText.getAttribute('readonly'), '')
      const fixed = await settingsText.inputValue()
      await settingsText.press('End')
      await settingsText.press('A')
      assert.equal(await settingsText.inputValue(), fixed)
      await capture('p3-02-ai')
      await page.evaluate(() => { window.qaP3.flags.holdAi = false; window.qaP3.flags.releaseAi() })
    })
    await test('P3 UI 03 协作候选非交付，冻结提示可见且存在独立的输入候选正式区', async () => {
      await remount()
      await phase.locator('strong').getByText('等待人工决定', { exact: true }).waitFor()
      await inputs.waitFor()
      await candidate.getByText('候选不是正式交付', { exact: true }).waitFor()
      await dialog.locator('[data-agent-config-frozen]').waitFor()
      assert.equal(await state.getAttribute('data-agent-delivery-state'), 'none')
      assert.equal(await versions.count(), 0)
      assert.match(await dialog.locator('[data-agent-config-frozen]').innerText(), /新版模板|完成或停止/)
      assert.equal(await dialog.getByRole('button', { name: '高级设置', exact: true }).isDisabled(), true)
      await candidate.getByRole('button', { name: '选择交付候选', exact: true }).waitFor()
      assert.equal(await candidate.getByText('仅候选 V1：尚未采用 🎬', { exact: true }).count(), 1)
      assert.equal(await dialog.locator('[data-agent-primary]:visible').count(), 1)
      await capture('p3-03-candidate-and-frozen')
    })
    await test('P3 UI 04 AI 回复和本地笔记都不能冒充候选、裁决或交付', async () => {
      await remount()
      const send = dialog.getByRole('button', { name: '发送给 AI', exact: true })
      const before = (await calls()).length
      await composer.fill('仅问一句')
      await send.click()
      await dialog.getByText('仅讨论，没有交付', { exact: true }).waitFor()
      const discussed = (await calls())[before]
      assert.deepEqual([discussed.action, discussed.decision, discussed.selectedOutputs], ['discuss', undefined, undefined])
      assert.equal(await state.getAttribute('data-agent-delivery-state'), 'none')
      assert.equal(await versions.count(), 0)
      await remount('note')
      await composer.fill('仅记笔记')
      await dialog.getByRole('button', { name: '保存为笔记', exact: true }).click()
      await page.waitForFunction((before) => window.qaP3.flags.calls.length === before + 2, before)
      const note = (await calls()).at(-1)
      assert.deepEqual([note.action, note.decision, note.selectedOutputs], ['note', undefined, undefined])
      assert.equal(await versions.count(), 0)
    })
    await test('P3 UI 05 编辑生成待续跑 V2；过期不派发；续跑严格使用同一 V2', async () => {
      await remount()
      const beforeRuns = (await runs()).length
      const old = await page.evaluate(() => window.qaP3.shape('collab').props)
      await candidate.getByRole('button', { name: '选择交付候选', exact: true }).click()
      await candidate.getByRole('button', { name: '编辑后采用', exact: true }).click()
      await candidate.getByRole('textbox', { name: '修改交付版本', exact: true }).fill('从 V1 编辑成 V2 🎬')
      await primary.click()
      const pending = delivery.locator('[data-agent-delivery-state="pending"]')
      await pending.waitFor()
      assert.match(await pending.innerText(), /继续|采用/)
      assert.equal(await versions.first().getAttribute('data-agent-delivery-version'), 'p3-adopted-v2')
      assert.equal(await delivery.locator('[data-agent-delivery-state="confirmed"]').count(), 0)
      // Closed <details> may contain the adopted preview; it is not a visible confirmed delivery.
      assert.equal(await delivery.getByText('从 V1 编辑成 V2 🎬', { exact: true }).isVisible(), false)
      assert.equal((await runs()).length, beforeRuns)
      const req = (await calls()).at(-1)
      assert.deepEqual([req.action, req.decision, req.selectedOutputs?.[0]?.versionId, req.editedOutput?.text],
        ['submit', 'edit', 'p3-candidate-v1', '从 V1 编辑成 V2 🎬'])
      const now = await page.evaluate(() => window.qaP3.shape('collab').props)
      assert.equal(now.config, old.config)
      assert.equal(now.text, old.text)
      await capture('p3-05-v2-accepted-not-delivered')

      await page.evaluate(() => { window.qaP3.flags.staleResume = true })
      await primary.click()
      await page.getByText('已提交决定对应的流程已变化，请重新核对。').waitFor({ state: 'attached', timeout: 2200 }).catch(() => null)
      assert.equal((await runs()).length, beforeRuns)
      assert.equal(await delivery.locator('[data-agent-delivery-state="confirmed"]').count(), 0)
      await page.evaluate(() => { window.qaP3.flags.staleResume = false })
      await primary.click()
      await delivery.locator('[data-agent-delivery-state="confirmed"]').waitFor()
      assert.equal(await versions.first().getAttribute('data-agent-delivery-version'), 'p3-adopted-v2')
      assert.equal(await delivery.locator('[data-agent-delivery-version="p3-candidate-v1"]').count(), 0)
      await delivery.getByText('从 V1 编辑成 V2 🎬', { exact: true }).waitFor()
      await page.waitForFunction(() => window.qaP3.placed('p3-adopted-v2') === 1)
      assert.equal(await page.evaluate(() => window.qaP3.placed('p3-candidate-v1')), 0)
      const resumed = (await runs()).at(-1)
      assert.deepEqual([resumed.action, resumed.expectedTaskId, resumed.expectedWaitRevision], ['continue', 'p3-review-current', 1])
      assert.equal((await runs()).length, beforeRuns + 1)
      await capture('p3-06-v2-formally-delivered')
    })
    await test('P3 UI 06 拒绝不交付、不自动执行；保留可理解的后续提示', async () => {
      await remount()
      const beforeRuns = (await runs()).length
      await dialog.getByRole('button', { name: '拒绝本轮交付', exact: true }).click()
      await primary.getByText(/继续/).waitFor()
      assert.equal((await calls()).at(-1).decision, 'reject')
      assert.equal((await runs()).length, beforeRuns)
      assert.equal(await versions.count(), 0)
      assert.match(await state.innerText(), /拒绝|未采用|没有正式交付/)
      await primary.click()
      await dialog.locator('[data-agent-phase="rejected"]').first().waitFor()
      assert.equal((await runs()).length, beforeRuns + 1)
      assert.equal(await versions.count(), 0)
      assert.match(await dialog.innerText(), /继续|返工|重做/)
      await capture('p3-07-rejected')
    })
    await test('P3 UI 07 错轮投影不沿用历史候选和交付，也不能拍下旧裁决', async () => {
      await remount('stale')
      await dialog.locator('[data-agent-phase="stale"]').first().waitFor()
      assert.equal(await inputs.locator('[data-agent-primary="recheck"]').count(), 1)
      assert.equal(await dialog.locator('[data-agent-primary="recheck"]').count(), 1)
      const warning = await inputs.getByText(/本轮固定输入已失效/).boundingBox()
      const reload = await inputs.locator('[data-agent-primary="recheck"]').boundingBox()
      assert.ok(warning && reload && Math.abs(reload.y - warning.y) < 90)
      assert.equal(await state.getAttribute('data-agent-delivery-state'), 'unavailable')
      assert.equal(await versions.count(), 0)
      assert.equal(await dialog.getByRole('button', { name: '选择交付候选', exact: true }).count(), 0)
      if (await primary.count()) {
        const previous = (await calls()).length + (await runs()).length
        const action = await primary.getAttribute('data-agent-primary')
        if (action === 'recheck') await primary.click()
        else assert.equal(await primary.isDisabled(), true)
        assert.equal((await calls()).length + (await runs()).length, previous)
      }
      await capture('p3-08-stale-scope')
    })
    await test('P3 UI 08 旧未分域模式可继续编辑工作草稿、不虚报正式交付', async () => {
      await remount('legacy')
      const field = candidate.getByRole('textbox', { name: '交付草稿', exact: true })
      await field.waitFor()
      await field.fill('保留原有协作语义')
      assert.equal(await field.inputValue(), '保留原有协作语义')
      assert.equal(await versions.count(), 0)
      assert.equal(await delivery.locator('[data-agent-delivery-state="confirmed"]').count(), 0)
      await capture('p3-09-legacy-draft')
    })
    const report = { boundary: 'real Chromium, synthetic desktop bridge only', outcomes: checks, extraNetwork: outside, pageErrors: errors }
    fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify(report, null, 2))
    for (const check of checks) console.log(check.passed ? 'PASS' : 'FAIL', check.name, check.error || '')
    if (checks.some(({ passed }) => !passed) || outside.length || errors.length) process.exitCode = 1
  } finally {
    await browser.close()
  }
})().catch((error) => { console.error(error); process.exitCode = 1 })
