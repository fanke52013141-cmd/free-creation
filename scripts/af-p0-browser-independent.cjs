/* Independent P0 browser acceptance. Browser mock, not native Electron or a live broker. */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require('playwright')

const url = process.env.CANVAS_QA_URL || 'http://127.0.0.1:5378'
const out = process.env.CANVAS_QA_OUTPUT_ROOT || '/tmp/af-p0-ui-qa'
const ids = {
  expert: 'shape:p0-qa-expert',
  proc: 'shape:p0-qa-process',
  chat: 'shape:p0-qa-chat',
  fixed: 'shape:p0-qa-fixed',
  ordinary: 'shape:p0-qa-ordinary',
  review: 'shape:p0-qa-review'
}
const titles = {
  expert: 'P0专家',
  proc: 'P0独立技能处理',
  chat: 'P0独立聊天',
  fixed: 'P0锁定格式',
  ordinary: 'P0普通处理',
  review: 'P0仅审核'
}
const checks = []
const invariant = (id, body) =>
  body().then(
    (fact) => checks.push({ id, passed: true, fact: fact ?? null }),
    (error) => checks.push({ id, passed: false, error: String(error).slice(0, 900) })
  )

;(async () => {
  fs.mkdirSync(out, { recursive: true })
  const browser = await chromium.launch({
    executablePath: process.env.CANVAS_QA_BROWSER_BIN || '/usr/bin/chromium',
    headless: true,
    args: ['--disable-dev-shm-usage', '--no-sandbox']
  })
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } })
  page.setDefaultTimeout(3500)
  const pageErrors = []
  const networkAttempts = []
  page.on('pageerror', (error) => {
    if (
      error.message !== 'The source image cannot be decoded.' &&
      !error.stack?.includes('fetchTranslation')
    )
      pageErrors.push(error.message)
  })
  await page.route('**/*', (route) => {
    const addr = new URL(route.request().url())
    if ((addr.protocol !== 'https:' && addr.protocol !== 'http:') || addr.origin === url)
      return route.continue()
    networkAttempts.push(addr.origin)
    return route.abort()
  })
  try {
    await page.goto(url, { timeout: 40000 })
    await page.waitForSelector('.tl-canvas', { timeout: 32000 })
    await page.evaluate(
      async ({ ids, titles }) => {
        const ed = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
        const panel = (await import('/src/stores/nodePanel.ts')).useNodePanelStore.getState()
        ed.deleteShapes([...ed.getCurrentPageShapeIds()])
        const binding = {
          skills: [
            { id: 'qa-pinned-skill', version: '1', contentHash: 'sha256:' + 'a'.repeat(64) }
          ],
          tools: [],
          autoInstall: false
        }
        const expert = {
          schemaVersion: 1,
          role: 'specialist',
          interactionMode: 'autonomous',
          tools: [{ id: 'node.execute', version: '1' }],
          skills: [],
          allowedNodeIds: [],
          maxSteps: 3,
          relations: []
        }
        const fixed = {
          mode: 'json',
          featureKey: 'text.process',
          jsonSchema: { id: 'storyboard.shots', version: 2 },
          flowJsonModel: {
            featureKey: 'text.process',
            expectedModelKey: 'qa::fixed',
            requestBudgetBytes: 8192
          }
        }
        const review = {
          schemaVersion: 1,
          rulesVersion: '1',
          rejectPolicy: 'stop',
          reviewMode: 'text-json',
          gatedNodeIds: [ids.proc],
          relations: []
        }
        const nodes = [
          ['expert', 'agent', expert],
          ['proc', 'ai-process', { mode: 'text', piCapabilities: binding }],
          ['chat', 'chat', { piCapabilities: binding }],
          ['fixed', 'ai-process', fixed],
          ['ordinary', 'ai-process', { mode: 'text' }],
          ['review', 'ai-review', review]
        ]
        for (const [i, [key, nodeType, config]] of nodes.entries()) {
          ed.createShape({
            id: ids[key],
            type: 'node-card',
            x: 220 + (i % 3) * 310,
            y: 110 + Math.floor(i / 3) * 210,
            props: { nodeType, title: titles[key], config: JSON.stringify(config), w: 260, h: 185 }
          })
        }
        ed.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
        const calls = []
        const models = []
        window.api.gateway.chatStart = async (payload) => {
          models.push(payload?.nodeAgent?.kind ?? 'unknown')
          return { ok: false, error: { code: 'QA_MOCK', message: 'Local acceptance fixture' } }
        }
        window.api.listSkills = async () => ({ ok: true, data: [] })
        window.api.piCapabilities = async (params) => {
          calls.push({ nodeId: params.nodeId, action: params.action })
          return {
            ok: true,
            data: {
              binding,
              skills: [
                {
                  ...binding.skills[0],
                  name: 'P0验收技能',
                  description: '已有能力依旧可见',
                  installed: true,
                  enabled: true,
                  trusted: false,
                  resources: []
                }
              ],
              servers: []
            }
          }
        }
        window.qaP0 = {
          calls,
          models,
          config(key) {
            return ed.getShape(ids[key]).props.config
          },
          open(key) {
            panel.open('contract', ids[key], 'settings')
          },
          targets(keys) {
            const node = ed.getShape(ids.expert)
            const config = JSON.parse(node.props.config)
            ed.updateShape({
              id: ids.expert,
              type: 'node-card',
              props: {
                config: JSON.stringify({ ...config, allowedNodeIds: keys.map((key) => ids[key]) })
              }
            })
          }
        }
      },
      { ids, titles }
    )
    const config = (key) => page.evaluate((key) => window.qaP0.config(key), key)
    const rawBefore = await config('proc')
    const rawChat = await config('chat')
    const rawFixed = await config('fixed')
    const pickerButton = () => page.getByRole('button', { name: /^选择节点能力：/ }).first()
    const picker = page.getByRole('dialog', { name: '节点能力', exact: true })
    const open = (key) => page.evaluate((key) => window.qaP0.open(key), key)
    const setTargets = (targets) =>
      page.evaluate((targets) => window.qaP0.targets(targets), targets)
    const waitEnabled = () => page.locator('button.cap-summary:not(:disabled)').waitFor()
    const waitDisabled = () => page.locator('button.cap-summary:disabled').waitFor()
    const dismiss = async () => {
      if (await picker.isVisible()) {
        await page.keyboard.press('Escape')
        await picker.waitFor({ state: 'hidden' })
      }
    }
    const shot = async (name) =>
      page.screenshot({ path: path.join(out, name + '.png'), animations: 'disabled' })

    await invariant('P0-UI01 独立能力不受只审核关系影响', async () => {
      await open('proc')
      await pickerButton().waitFor()
      assert.equal(await pickerButton().isEnabled(), true)
      await pickerButton().click()
      await picker.waitFor()
      const actions = await page.evaluate(() => window.qaP0.calls)
      assert.ok(actions.some((call) => call.action === 'list' && call.nodeId === ids.proc))
      return '独立可打开，读取既有目录；不修改授权'
    })

    await invariant('P0-UI02 弹窗未确认时被正式声明控制，自动收起且屏蔽变更', async () => {
      await setTargets(['proc'])
      await waitDisabled()
      assert.equal(await pickerButton().isDisabled(), true)
      await picker.waitFor({ state: 'hidden' })
      const hint = page
        .locator('.ai-process-settings')
        .getByText(/Agent Flow|受控|流程/)
        .first()
      assert.equal(await hint.isVisible(), true)
      assert.equal(await config('proc'), rawBefore)
      await shot('p0-ui02-controlled-process')
      return '原始 JSON 字符串未改；编辑弹层未保留'
    })

    await invariant('P0-UI03 解除声明控制后恢复原授权，不自动打开旧弹窗', async () => {
      await setTargets([])
      await waitEnabled()
      assert.equal(await pickerButton().isEnabled(), true)
      assert.equal(await picker.isVisible(), false)
      assert.equal(await config('proc'), rawBefore)
      await pickerButton().click()
      await picker.waitFor()
      await page.keyboard.press('Escape')
      await picker.waitFor({ state: 'hidden' })
      return '显式再打开成功，原有已绑定能力不丢'
    })

    await dismiss()
    await invariant('P0-UI04 目标选择器阻止新关联，不影响普通处理和固定 JSON', async () => {
      await open('expert')
      const field = page.locator('fieldset').filter({
        has: page.locator('legend').filter({ hasText: '允许处理的节点' })
      })
      const targetBox = (title) => field.getByRole('checkbox', { name: new RegExp(title) })
      assert.equal(await targetBox(titles.proc).isDisabled(), true)
      assert.equal(await targetBox(titles.chat).isDisabled(), true)
      assert.equal(await targetBox(titles.ordinary).isEnabled(), true)
      assert.equal(await targetBox(titles.fixed).isEnabled(), true)
      assert.equal(await targetBox(titles.proc).isChecked(), false)
      assert.equal(await targetBox(titles.chat).isChecked(), false)
      await shot('p0-ui04-target-select')
    })

    await invariant('P0-UI05 旧误配置关联可解除且不会自动清空授权', async () => {
      await setTargets(['proc', 'chat'])
      await open('expert')
      const target = page
        .locator('fieldset')
        .filter({
          has: page.locator('legend').filter({ hasText: '允许处理的节点' })
        })
        .getByRole('checkbox', { name: new RegExp(titles.proc) })
      assert.equal(await target.isChecked(), true)
      assert.equal(await target.isEnabled(), true)
      await target.uncheck()
      await page.waitForFunction(
        (id) => !JSON.parse(window.qaP0.config('expert')).allowedNodeIds.includes(id),
        ids.proc
      )
      assert.equal(await config('proc'), rawBefore)
      await shot('p0-ui05-old-reference-removable')
    })

    await dismiss()
    await invariant('P0-UI06 独立对话脱离已保存旧受控关联后原授权仍可用', async () => {
      await setTargets(['chat'])
      await open('chat')
      await waitDisabled()
      assert.equal(await pickerButton().isDisabled(), true)
      await setTargets([])
      await waitEnabled()
      assert.equal(await pickerButton().isEnabled(), true)
      assert.equal(await config('chat'), rawChat)
      await pickerButton().click()
      await picker.waitFor()
      await page.keyboard.press('Escape')
      await picker.waitFor({ state: 'hidden' })
    })

    await dismiss()
    await invariant('P0-UI07 固定格式不显示能力授权弹层，受控或独立均锁定', async () => {
      await setTargets(['fixed'])
      await open('fixed')
      const panel = page.locator('.node-settings.ai-process-settings')
      await panel.waitFor()
      assert.equal(await pickerButton().count(), 0)
      assert.ok((await panel.innerText()).includes('qa::fixed'))
      await setTargets([])
      assert.equal(await pickerButton().count(), 0)
      assert.equal(await config('fixed'), rawFixed)
      await shot('p0-ui07-fixed-json')
    })

    await dismiss()
    await invariant('P0-UI08 界面读取没有模型请求、未写入授权或外网', async () => {
      assert.deepEqual(await page.evaluate(() => window.qaP0.models), [])
      const calls = await page.evaluate(() => window.qaP0.calls)
      assert.ok(calls.length >= 1)
      assert.ok(calls.every((call) => call.action === 'list'))
      assert.deepEqual(networkAttempts, [])
      assert.deepEqual(pageErrors, [])
      assert.equal(await config('proc'), rawBefore)
      assert.equal(await config('chat'), rawChat)
      return calls
    })
  } finally {
    const result = {
      revision: process.env.CANVAS_QA_REVISION ?? 'unspecified',
      chromium: browser.version(),
      passed: checks.filter((check) => check.passed).length,
      total: checks.length,
      checks,
      pageErrors
    }
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(result, null, 2) + '\n')
    console.log(JSON.stringify(result))
    await browser.close()
  }
  if (checks.some((check) => !check.passed)) process.exitCode = 1
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
