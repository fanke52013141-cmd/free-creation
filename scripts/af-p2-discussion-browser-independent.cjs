/* P2 Chromium independent interaction, with a loopback-only app and fake desktop receipts. */
const { chromium } = require('playwright')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const url = process.env.CANVAS_QA_URL || 'http://127.0.0.1:5396'
const out = process.env.CANVAS_QA_OUTPUT_ROOT || '/tmp/af-p2-qa-browser'
const checks = []
async function test(name, perform) {
  try {
    await perform()
    checks.push({ name, passed: true })
  } catch (error) {
    checks.push({ name, passed: false, error: String(error).slice(0, 960) })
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
  page.setDefaultTimeout(4500)
  const extraNetwork = []
  const errors = []
  page.on('pageerror', (error) => {
    if (
      error.message !== 'The source image cannot be decoded.' &&
      !error.stack?.includes('fetchTranslation')
    )
      errors.push(error.message)
  })
  await page.route('**/*', (route) => {
    const address = new URL(route.request().url())
    if (!['http:', 'https:'].includes(address.protocol) || address.origin === url)
      return route.continue()
    extraNetwork.push(address.origin)
    return route.abort()
  })
  try {
    await page.goto(url, { timeout: 40000 })
    await page.waitForSelector('.tl-canvas', { timeout: 32000 })
    await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const panel = (await import('/src/stores/nodePanel.ts')).useNodePanelStore.getState()
      const id = 'shape:p2-ui-expert'
      const kind = 'agent'
      const hash = (s) => 'sha256:' + s.repeat(64)
      const ref = (versionId) => ({
        assetId: 'p2-ui-draft',
        versionId,
        sourceNodeId: 'shape:qa-private-tool',
        sourcePortId: 'out-value'
      })
      const task = {
        state: 'waiting',
        waitKind: 'human',
        taskId: 'p2-ui-task',
        waitRevision: 1,
        decisions: 1,
        tools: 1
      }
      const draft =
        '不要发送这一段：P2_UI_RETAINED_ORIGINAL\n仅发送中间片段🎬\n保留尾部 ' + '另'.repeat(400)
      const messages = [
        { eventId: 'predecessor-hidden', kind: 'note', text: '父任务记录只供界面阅读' },
        {
          eventId: 'approved-history',
          kind: 'discuss',
          text: '本轮已选的反馈',
          reply: '回复保持原样'
        }
      ].map((item) => ({ ...item, actor: { kind: 'user', roleId: 'owner' } }))
      const view = {
        task,
        goal: '只核对已选分镜',
        revision: 1,
        candidates: [ref('version-1')],
        messages,
        inputs: [],
        workingDraft: draft,
        effectiveInputs: {
          state: 'ready',
          taskId: task.taskId,
          waitRevision: task.waitRevision,
          planHash: hash('a'),
          budget: { limitBytes: 1024, usedBytes: 0, visibleBytes: 0 },
          entries: []
        },
        discussionContext: {
          state: 'ready',
          protocol: 'scoped-v2',
          planHash: hash('a'),
          definitionRevision: hash('b'),
          round: 1,
          requestBudgetBytes: 32768,
          draft: {
            ref: ref('version-1'),
            digest: hash('c'),
            length: draft.length,
            bytes: new TextEncoder().encode(draft).length
          },
          events: [{ eventId: 'approved-history', bytes: 54 }]
        }
      }
      const flags = { view, calls: [], failOnce: false }
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      editor.createShape({
        id,
        type: 'node-card',
        x: 280,
        y: 130,
        props: {
          nodeType: kind,
          title: 'P2 验收专家',
          text: '只核对已选分镜',
          config: JSON.stringify({
            schemaVersion: 1,
            role: 'specialist',
            interactionMode: 'collaborative',
            modelDefinitionId: 'qa-sse',
            skills: [],
            tools: [{ id: 'node.execute', version: '1' }],
            allowedNodeIds: [],
            maxSteps: 3,
            relations: []
          })
        }
      })
      window.api.flowAgentCollaboration = async () => ({
        ok: true,
        data: structuredClone(flags.view)
      })
      window.api.cooperateFlowAgent = async (input) => {
        flags.calls.push(structuredClone(input))
        if (flags.failOnce) {
          flags.failOnce = false
          return {
            ok: false,
            error: { code: 'FLOW_DISCUSSION_SELECTION_STALE', message: '测试：须重新读取版本' }
          }
        }
        flags.view.revision++
        return { ok: true, data: structuredClone(flags.view) }
      }
      window.api.readFlowAsset = async () => ({
        ok: true,
        data: { ref: ref('version-1'), value: { kind: 'text', text: draft } }
      })
      window.qaP2 = {
        flags,
        id,
        open() {
          panel.open('stage-studio', id)
        },
        change() {
          flags.view.discussionContext.planHash = hash('d')
          flags.view.discussionContext.requestBudgetBytes = 512
          flags.view.discussionContext.draft.ref = ref('version-2')
          flags.view.discussionContext.draft.digest = hash('e')
          flags.view.effectiveInputs.planHash = hash('d')
          flags.view.candidates = [ref('version-2')]
          flags.view.revision++
        },
        toNote() {
          flags.view.task.state = 'running'
          flags.view.task.waitKind = null
          panel.close()
        }
      }
      window.qaP2.open()
    })
    const scope = page.locator('[data-scoped-discussion]')
    const summary = scope.locator('summary')
    const send = page.getByRole('button', { name: '发送给 AI', exact: true })
    const compose = page.getByPlaceholder('输入指令与 AI 共创…')
    const sent = () => page.evaluate(() => window.qaP2.flags.calls)
    const screenshot = (name) =>
      page.screenshot({ path: path.join(out, name + '.png'), animations: 'disabled' })
    async function openDisclosure() {
      await scope.waitFor()
      if ((await scope.locator('details').getAttribute('open')) === null) await summary.click()
    }
    await test('P2-UI01 默认无附带选择，不上传稿件或历史', async () => {
      await scope.waitFor()
      assert.match(await summary.innerText(), /本条消息、当前目标、已授权输入/)
      await openDisclosure()
      assert.equal(await scope.getByRole('radio', { name: '不发送工作稿' }).isChecked(), true)
      assert.equal(await scope.getByRole('checkbox').count(), 1)
      assert.equal(await scope.getByRole('checkbox').first().isChecked(), false)
      await screenshot('p2-ui01-default-minimal')
      await compose.fill('默认只讨论这一句')
      await send.click()
      await page.waitForFunction(() => window.qaP2.flags.calls.length === 1)
      const [request] = await sent()
      assert.ok(!request.discussionSelection)
      assert.equal(request.action, 'discuss')
    })
    await test('P2-UI02 明确选片段与历史后只发送 ref/digest、UTF-16 区间、eventId', async () => {
      await openDisclosure()
      await scope.getByRole('radio', { name: '仅发送选中的片段' }).check()
      const text = scope.getByRole('textbox', { name: '选择要发送的工作稿片段' })
      await text.focus()
      const range = await text.evaluate((element) => {
        const term = '仅发送中间片段🎬'
        const start = element.value.indexOf(term)
        const end = start + term.length
        element.setSelectionRange(start, end)
        element.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', bubbles: true }))
        return { start, end }
      })
      await scope.getByText(/将发送：.*仅发送中间片段/).waitFor()
      await scope.getByRole('checkbox', { name: '附带历史讨论 1' }).check()
      await compose.fill('有明确片段与记录')
      await screenshot('p2-ui02-explicit-slice')
      await send.click()
      await page.waitForFunction(() => window.qaP2.flags.calls.length === 2)
      const request = (await sent())[1]
      assert.deepEqual(request.discussionSelection.draft.slice, range)
      assert.deepEqual(request.discussionSelection.eventIds, ['approved-history'])
      assert.doesNotMatch(
        JSON.stringify(request),
        /P2_UI_RETAINED_ORIGINAL|本轮已选的反馈|回复保持原样/
      )
      assert.ok(!request.decision && !request.selectedOutputs)
    })
    await test('P2-UI03 作废后提示重新读取，保留输入但清除旧附带项', async () => {
      await openDisclosure()
      await scope.getByRole('radio', { name: '发送当前候选工作稿全文' }).check()
      await compose.fill('保留此输入')
      await page.evaluate(() => {
        window.qaP2.flags.failOnce = true
      })
      await send.click()
      const refresh = scope.getByRole('button', { name: '重新读取发送范围' })
      await refresh.waitFor()
      assert.equal(await send.isDisabled(), true)
      await page.evaluate(() => window.qaP2.change())
      await refresh.click()
      await openDisclosure()
      assert.equal(await scope.getByRole('radio', { name: '不发送工作稿' }).isChecked(), true)
      assert.equal(await scope.getByRole('checkbox').first().isChecked(), false)
      assert.equal(await compose.inputValue(), '保留此输入')
    })
    await test('P2-UI04 全文超预算时按钮锁定，按 Enter 不发送', async () => {
      await openDisclosure()
      const before = (await sent()).length
      await scope.getByRole('radio', { name: '发送当前候选工作稿全文' }).check()
      assert.equal(await send.isDisabled(), true)
      await compose.press('Enter')
      assert.equal((await sent()).length, before)
      await screenshot('p2-ui04-budget-block')
    })
    await test('P2-UI05 非可讨论状态明确写为笔记，不带讨论附加材料', async () => {
      await page.evaluate(() => window.qaP2.toNote())
      await scope.waitFor({ state: 'hidden' })
      await page.evaluate(() => window.qaP2.open())
      const note = page.getByRole('button', { name: '保存为笔记', exact: true })
      await note.waitFor()
      await compose.fill('只保存，不发送')
      const before = (await sent()).length
      await note.click()
      await page.waitForFunction((count) => window.qaP2.flags.calls.length > count, before)
      const last = (await sent()).at(-1)
      assert.equal(last.action, 'note')
      assert.ok(!last.discussionSelection)
    })
    await test('P2-UI06 没有外网、页异常，讨论没有发出批准动作', async () => {
      assert.deepEqual(extraNetwork, [])
      assert.deepEqual(errors, [])
      assert.ok((await sent()).length > 0)
      assert.ok((await sent()).every((entry) => ['discuss', 'note'].includes(entry.action)))
    })
  } finally {
    const result = {
      revision: process.env.CANVAS_QA_REVISION ?? 'unspecified',
      chromium: browser.version(),
      passed: checks.filter((item) => item.passed).length,
      total: checks.length,
      checks
    }
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(result, null, 2) + '\n')
    console.log(JSON.stringify(result))
    await browser.close()
  }
  if (checks.some((item) => !item.passed)) process.exitCode = 1
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
