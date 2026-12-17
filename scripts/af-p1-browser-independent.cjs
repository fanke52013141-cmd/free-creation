/* P1: genuine Chromium + local desktop transport substitute; no live credential or service. */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require('playwright')

const url = process.env.CANVAS_QA_URL || 'http://127.0.0.1:5392'
const out = process.env.CANVAS_QA_OUTPUT_ROOT || '/tmp/af-p1-ui-qa'
const checks = []
const actions = []
const test = async (label, run) => {
  try {
    const result = await run()
    checks.push({ label, passed: true, result: result ?? null })
  } catch (error) {
    checks.push({ label, passed: false, error: String(error).slice(0, 960) })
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
  const network = []
  const errors = []
  page.setDefaultTimeout(3600)
  page.on('pageerror', (error) => {
    if (
      error.message !== 'The source image cannot be decoded.' &&
      !error.stack?.includes('fetchTranslation')
    )
      errors.push(error.message)
  })
  await page.route('**/*', (route) => {
    const request = new URL(route.request().url())
    if (!['http:', 'https:'].includes(request.protocol) || request.origin === url)
      return route.continue()
    network.push(request.origin)
    return route.abort()
  })
  try {
    await page.goto(url, { timeout: 38000 })
    await page.waitForSelector('.tl-canvas', { timeout: 32000 })
    await page.evaluate(async () => {
      const ed = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const panel = (await import('/src/stores/nodePanel.ts')).useNodePanelStore.getState()
      const app = (await import('/src/stores/app.ts')).useAppStore
      const originalProject = app.getState().currentProject.id
      ed.deleteShapes([...ed.getCurrentPageShapeIds()])
      const hash = (letter) => 'sha256:' + letter.repeat(64)
      const ids = {
        process: 'shape:p1-ui-process',
        chat: 'shape:p1-ui-chat',
        expert: 'shape:p1-ui-expert'
      }
      const same = { id: 'shared-id', version: '1', name: '同名分镜', contentHash: hash('a') }
      const pending = {
        id: 'pending',
        version: '2',
        name: '已核准但未安装',
        contentHash: hash('b')
      }
      const disabled = {
        id: 'disabled',
        version: '1',
        name: '旧版停用规则',
        contentHash: hash('c')
      }
      const more = { id: 'more', version: '1', name: '第二页独有条目', contentHash: hash('d') }
      const late = { id: 'late-resp', version: '1', name: '前一次失效请求', contentHash: hash('e') }
      const external = { id: 'b-only', version: '1', name: '只属于 B 项目', contentHash: hash('f') }
      const row = (source, item, installed = true, enabled = true) => ({
        pin: { source, id: item.id, version: item.version, contentHash: item.contentHash },
        name: item.name,
        installed,
        enabled,
        availability: !installed ? 'pending-install' : enabled ? 'ready' : 'disabled',
        resourceCount: item === same ? 1 : 0
      })
      const pp = [
        ...[
          [same, true, true],
          [pending, false, true],
          [disabled, true, false]
        ].map(([item, installed, enabled]) => ({
          ...item,
          enabled,
          installed,
          trusted: !installed,
          description: '合成测试行',
          resources: item === same ? ['references/example.md'] : []
        }))
      ]
      const normal = [
        row('flow', same),
        row('pi', same),
        row('pi', pending, false),
        row('pi', disabled, true, false)
      ]
      const expertSettings = {
        schemaVersion: 1,
        role: 'specialist',
        interactionMode: 'autonomous',
        skills: [],
        tools: [{ id: 'node.execute', version: '1' }],
        allowedNodeIds: [],
        maxSteps: 3,
        relations: []
      }
      const flags = {
        mode: 'normal',
        grant: 'none',
        manager: [],
        calls: [],
        models: [],
        delayed: null,
        initialProject: originalProject,
        expertConfig: JSON.stringify(expertSettings)
      }
      const success = (skills, errors = [], total = skills.length) => ({
        ok: true,
        data: { skills, errors, total }
      })
      window.api.listSkillCatalog = async ({ projectId, offset = 0, limit }) => {
        flags.calls.push({ projectId, offset, limit })
        if (flags.mode === 'corrupt')
          return success(
            [row('flow', same)],
            [{ source: 'pi', errorCode: 'SKILL_CATALOG_SOURCE_CORRUPT' }]
          )
        if (flags.mode === 'paged')
          return offset === 0
            ? success([row('flow', same)], [], 2)
            : success([row('flow', more)], [], 2)
        if (flags.mode === 'delayed' && !flags.delayed) {
          await new Promise((resolve) => {
            flags.delayed = resolve
          })
          return success([row('flow', late)])
        }
        if (projectId !== originalProject) return success([row('flow', same), row('pi', external)])
        return success(normal)
      }
      window.api.piCapabilities = async ({ projectId, action, nodeId, kind }) => {
        flags.manager.push({ projectId, action, nodeId, kind })
        const currentHash = flags.grant === 'exact' ? same.contentHash : hash('0')
        const skills = projectId === originalProject ? pp : []
        const granted =
          flags.grant === 'none' || nodeId !== ids.process
            ? []
            : [{ id: same.id, version: same.version, contentHash: currentHash }]
        return { ok: true, data: { skills, servers: [], binding: { skills: granted, tools: [] } } }
      }
      window.api.listSkills = async () => ({ ok: true, data: [] })
      window.api.flowAgentCatalog = async () => ({
        ok: true,
        data: {
          models: [],
          tools: [],
          skills: [
            { id: same.id, version: same.version, name: same.name, description: '旧 Flow 目录' }
          ]
        }
      })
      window.api.gateway.chatStart = async (request) => {
        flags.models.push(request?.nodeAgent?.kind ?? 'unknown')
        return { ok: false, error: { code: 'QA_ONLY', message: 'Test fixture' } }
      }
      for (const [i, [key, nodeType]] of [
        ['process', 'ai-process'],
        ['chat', 'chat'],
        ['expert', 'agent']
      ].entries()) {
        ed.createShape({
          id: ids[key],
          type: 'node-card',
          x: 170 + i * 320,
          y: 160,
          props: {
            nodeType,
            title: 'P1 ' + key,
            config: key === 'expert' ? flags.expertConfig : JSON.stringify({ mode: 'text' })
          }
        })
      }
      ed.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
      window.qaP1 = {
        flags,
        ids,
        settings(key) {
          panel.open('contract', ids[key], 'settings')
        },
        config(key) {
          return ed.getShape(ids[key]).props.config
        }
      }
    })
    const manager = page.getByRole('dialog', { name: '能力中心', exact: true })
    const opener = page.getByRole('button', { name: '能力中心', exact: true })
    const row = (where, source, id) =>
      where.locator('[data-skill-source="' + source + '"][data-skill-id="' + id + '"]')
    const openSettings = (key) => page.evaluate((key) => window.qaP1.settings(key), key)
    const change = (params) =>
      page.evaluate((params) => Object.assign(window.qaP1.flags, params), params)
    const close = async () => {
      if (await manager.isVisible()) {
        await page.keyboard.press('Escape')
        await manager.waitFor({ state: 'hidden' })
      }
    }
    const open = async (key = 'process') => {
      await close()
      await openSettings(key)
      await opener.click()
      await manager.waitFor()
    }
    const shot = (name) =>
      page.screenshot({ path: path.join(out, name + '.png'), animations: 'disabled' })
    const config = (key) => page.evaluate((key) => window.qaP1.config(key), key)
    const saved = {
      process: await config('process'),
      chat: await config('chat'),
      expert: await config('expert')
    }

    await test('P1-UI01 两库同标识同版本同摘要分开显示，不串操作', async () => {
      await open()
      const flow = row(manager, 'flow', 'shared-id')
      const pi = row(manager, 'pi', 'shared-id')
      await flow.waitFor()
      await pi.waitFor()
      assert.match(await flow.innerText(), /Flow 技能.*已安装/s)
      assert.match(await pi.innerText(), /Pi 项目技能.*已安装/s)
      assert.match(await flow.innerText(), /同名或同标识/)
      assert.match(await pi.innerText(), /同名或同标识/)
      assert.equal(await flow.getByRole('button', { name: /停用|启用|授权|安装/ }).count(), 0)
      assert.equal(await pi.getByRole('button', { name: /停用技能/ }).count(), 1)
      await shot('p1-ui01-two-distinct-sources')
    })

    await test('P1-UI02 待安装、停用、已安装未授权都明确区分', async () => {
      await open()
      const pending = row(manager, 'pi', 'pending')
      const disabled = row(manager, 'pi', 'disabled')
      const installed = row(manager, 'pi', 'shared-id')
      await pending.waitFor()
      await disabled.waitFor()
      assert.match(await pending.innerText(), /待安装/)
      assert.match(await disabled.innerText(), /已停用/)
      assert.match(await installed.innerText(), /仅安装、启用不等于授权/)
      for (const target of [pending, disabled, installed])
        assert.doesNotMatch(await target.innerText(), /本节点已授权此版本/)
    })

    await test('P1-UI03 展开版本详情核对完整摘要与资源数量，不露正文', async () => {
      await open()
      for (const source of ['flow', 'pi']) {
        const item = row(manager, source, 'shared-id')
        await item.waitFor()
        await item.getByText(/版本详情.*1 个参考文件/).click()
        assert.ok((await item.innerText()).includes('sha256:' + 'a'.repeat(64)))
        assert.doesNotMatch(await item.innerText(), /QA-SENSITIVE|instructions|package_json/)
      }
      await shot('p1-ui03-exact-digests')
    })

    await test('P1-UI04 仅同节点同哈希真实授权显示已授权；过期授权和其他节点不继承', async () => {
      await change({ grant: 'stale' })
      await open()
      const installed = row(manager, 'pi', 'shared-id')
      await installed.waitFor()
      assert.doesNotMatch(await installed.innerText(), /本节点已授权此版本/)
      await close()
      await change({ grant: 'exact' })
      await open()
      await installed.waitFor()
      assert.match(
        await installed.innerText(),
        /本节点已授权此版本.*不适用于其他节点或 Agent Flow/s
      )
      assert.doesNotMatch(await row(manager, 'flow', 'shared-id').innerText(), /本节点已授权此版本/)
      await shot('p1-ui04-explicit-node-grant')
      await open('chat')
      await installed.waitFor()
      assert.doesNotMatch(await installed.innerText(), /本节点已授权此版本/)
    })

    await test('P1-UI05 目录显式报告 Pi 来源损坏时不展示旧 Pi 授权或操作', async () => {
      await change({ mode: 'corrupt', grant: 'exact' })
      await open()
      await manager
        .getByRole('alert')
        .filter({ hasText: /无法校验|损坏/ })
        .waitFor()
      assert.equal(await row(manager, 'flow', 'shared-id').count(), 1)
      assert.equal(await manager.locator('[data-skill-source="pi"]').count(), 0)
      assert.doesNotMatch(await manager.innerText(), /本节点已授权此版本/)
      await shot('p1-ui05-source-quarantine')
    })

    await test('P1-UI06 专家只能查阅 Pi、不能把 Pi 版本绑定为 Flow 技能', async () => {
      await close()
      await change({ mode: 'normal', grant: 'none' })
      await openSettings('expert')
      const info = page.locator('[data-flow-pi-skills]')
      await info.waitFor()
      await info.locator('summary').click()
      const item = row(info, 'pi', 'shared-id')
      await item.waitFor()
      assert.match(await item.innerText(), /仅供查看|不可在这里绑定/)
      assert.equal(await item.getByRole('checkbox').count(), 0)
      assert.equal(await item.getByRole('button', { name: /绑定|授权|安装/ }).count(), 0)
      assert.equal(await config('expert'), saved.expert)
      await shot('p1-ui06-flow-expert-metadata-only')
    })

    await test('P1-UI07 分页提示非全部，按下加载后第二页可见', async () => {
      await change({ mode: 'paged' })
      await open()
      const more = manager.getByRole('button', { name: '加载更多技能' })
      await more.waitFor()
      await more.click()
      const second = row(manager, 'flow', 'more')
      await second.waitFor()
      assert.match(await second.innerText(), /第二页独有/)
      const calls = await page.evaluate(() => window.qaP1.flags.calls)
      assert.ok(calls.some(({ offset }) => offset === 1))
    })

    await test('P1-UI08 旧请求晚到不覆盖刷新后的新目录或授权状态', async () => {
      await close()
      await change({ mode: 'delayed', delayed: null, grant: 'none' })
      await open()
      await page.waitForFunction(() => typeof window.qaP1.flags.delayed === 'function')
      await close()
      await change({ mode: 'normal' })
      await open()
      await row(manager, 'flow', 'shared-id').waitFor()
      await page.evaluate(async () => {
        window.qaP1.flags.delayed()
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      })
      assert.equal(await row(manager, 'flow', 'late-resp').count(), 0)
      await row(manager, 'flow', 'shared-id').waitFor()
    })

    await test('P1-UI09 仅目录读取，无授权变更、模型、外网或页面异常', async () => {
      await close()
      const state = await page.evaluate(() => ({
        calls: window.qaP1.flags.calls,
        manager: window.qaP1.flags.manager,
        models: window.qaP1.flags.models
      }))
      actions.push(...state.calls)
      assert.ok(state.calls.length > 0)
      assert.ok(state.manager.every(({ action }) => action === 'list'))
      assert.deepEqual(state.models, [])
      assert.deepEqual(network, [])
      assert.deepEqual(errors, [])
      assert.equal(await config('process'), saved.process)
      assert.equal(await config('chat'), saved.chat)
      assert.equal(await config('expert'), saved.expert)
    })
  } finally {
    const result = {
      revision: process.env.CANVAS_QA_REVISION ?? 'unspecified',
      chromium: browser.version(),
      passed: checks.filter((item) => item.passed).length,
      total: checks.length,
      checks,
      actions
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
