/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// 浏览器验收：首次保存确认后发布；编辑已有版本时，在保存面板设置输入和运行策略。
// 真实浏览器（vite browser 构建 + browserMock），不用 fake 成功回执：断言来自 DOM 与 draftSave/publish 实际收到的 manifest。
const { launchQaBrowser } = require('./qa-browser.cjs')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

const outDir = path.resolve(__dirname, '..', 'qa', 'composite-explicit-inputs')
fs.mkdirSync(outDir, { recursive: true })

// vite 浏览器构建的 root 是 src/renderer，src/shared 在 root 之外，
// 页面里直接动态导入 /src/shared 会 404；统一走 Vite 的 /@fs 绝对路径。
const fsModuleUrl = (relative) => `/@fs/${path.resolve(__dirname, '..', relative).replace(/\\/g, '/')}`
const inputPlanUrl = fsModuleUrl('src/shared/composite/input-plan.ts')
const buildManifestUrl = fsModuleUrl('src/renderer/src/composite/build-manifest.ts')

;(async () => {
  const browser = await launchQaBrowser()
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } })
  const consoleErrors = []
  page.on('pageerror', (error) => consoleErrors.push(String(error)))
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  try {
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5196')
    await page.waitForSelector('.tl-canvas')
    await page.waitForFunction(async () => {
      const { getNodeType } = await import('/src/nodes/registry.tsx')
      return !!(getNodeType('image') && getNodeType('image-gen'))
    })

    // 捕获保存/发布实际收到的 manifest（mock IPC 仍走真实 IPC 形状）。
    await page.evaluate(() => {
      window.__acc = { draft: [], publish: [] }
      const composite = window.api.composite
      const draftSave = composite.draftSave.bind(composite)
      composite.draftSave = (input) => {
        window.__acc.draft.push(input.manifest)
        return draftSave(input)
      }
      const publish = composite.publish.bind(composite)
      composite.publish = (input) => {
        window.__acc.publish.push(input.manifest)
        return publish(input)
      }
    })

    // 画布夹具：两张图片 → 生图（多值参考图端口）。
    const setupCanvas = async () => {
      await page.evaluate(async () => {
        const { useEditorStore } = await import('/src/stores/editor.ts')
        const { createEdge } = await import('/src/canvas/graph.ts')
        const editor = useEditorStore.getState().editor
        editor.deleteShapes([...editor.getCurrentPageShapeIds()])
        editor.createShape({
          id: 'shape:acc-person',
          type: 'node-card',
          x: 100,
          y: 120,
          props: { nodeType: 'image', title: '人物', w: 400, h: 460, mediaId: 'm-acc-1', mediaPath: 'media/acc-1.png', mediaMime: 'image/png' }
        })
        editor.createShape({
          id: 'shape:acc-style',
          type: 'node-card',
          x: 100,
          y: 640,
          props: { nodeType: 'image', title: '风格', w: 400, h: 460, mediaId: 'm-acc-2', mediaPath: 'media/acc-2.png', mediaMime: 'image/png' }
        })
        editor.createShape({
          id: 'shape:acc-gen',
          type: 'node-card',
          x: 760,
          y: 120,
          props: { nodeType: 'image-gen', title: '生图', w: 440, h: 460, text: '生成这个人物的三视图' }
        })
        if (!createEdge(editor, { shapeId: 'shape:acc-person', portId: 'out-image' }, { shapeId: 'shape:acc-gen', portId: 'in-images' }))
          throw new Error('edge person->gen failed')
        if (!createEdge(editor, { shapeId: 'shape:acc-style', portId: 'out-image' }, { shapeId: 'shape:acc-gen', portId: 'in-images' }))
          throw new Error('edge style->gen failed')
        editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
        editor.setSelectedShapes(['shape:acc-person', 'shape:acc-style', 'shape:acc-gen'])
      })
    }
    const openSaveDialog = async () => {
      await page.mouse.move(20, 20)
      await page.waitForSelector('[data-tool="node-library"]', { timeout: 10000 })
      await page.click('[data-tool="node-library"]')
      await page.waitForSelector('[data-testid="wf-kind-composite"]')
      assert.match(await page.getByTestId('wf-kind-template').innerText(), /展开为多个节点/)
      assert.match(await page.getByTestId('wf-kind-composite').innerText(), /封装为一个节点/)
      await page.click('[data-testid="wf-kind-composite"]')
    }

    // 同类型输出必须能对应回实际节点，元数据校验不得抹掉图预览。
    await setupCanvas()
    await page.evaluate(async () => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      useEditorStore.getState().editor.setSelectedShapes(['shape:acc-person', 'shape:acc-style'])
    })
    await openSaveDialog()
    const summary = page.getByRole('region', { name: '输出', exact: true })
    await summary.getByText('人物 · 图片', { exact: true }).waitFor()
    await summary.getByText('风格 · 图片', { exact: true }).waitFor()
    const idField = page.getByPlaceholder('character-design')
    await idField.fill('非法 ID')
    assert.equal(await idField.getAttribute('aria-invalid'), 'true')
    assert.equal(await summary.getByRole('listitem').count(), 2)
    assert.equal(await page.getByTestId('wf-save-direct').isDisabled(), true)
    assert.equal(await page.getByText('还没有可交付的结果', { exact: false }).count(), 0)
    await page.screenshot({ path: path.join(outDir, 'A1-output-names-invalid-id.png') })
    await page.keyboard.press('Escape')
    const exitConfirm = page.getByRole('dialog', { name: '退出节点流保存？', exact: true })
    await exitConfirm.getByRole('button', { name: '继续编辑', exact: true }).click()
    assert.equal(await idField.inputValue(), '非法 ID')
    await idField.fill('')
    await page.getByRole('dialog', { name: '保存节点', exact: true }).getByRole('button', { name: '取消', exact: true }).click()
    await page.getByRole('dialog', { name: '保存节点', exact: true }).waitFor({ state: 'hidden' })
    // 取消不打开节点库；仅成功保存的回调会打开侧栏。

    await setupCanvas()
    await openSaveDialog()
    await page.waitForSelector('[data-testid="composite-save-inputs"]')
    assert.equal(await page.getByText('添加公开输入', { exact: true }).count(), 0)
    await page.fill('input[placeholder="例如：角色设定到分镜"]', '验收组合')
    await page.screenshot({ path: path.join(outDir, 'A-configure-save.png') })
    assert.equal(await page.getByTestId('save-port-in-images').isVisible(), true)
    for (const name of ['输入', '输出', '其他', '版本与标识'])
      assert.equal(await page.getByRole('region', { name, exact: true }).isVisible(), true)
    await page.setViewportSize({ width: 1600, height: 600 })
    const saveBody = page.locator('.wf-save-modal .modal-shell-body')
    const scrollable = await saveBody.evaluate((body) =>
      getComputedStyle(body).overflowY === 'auto' && body.scrollHeight > body.clientHeight
    )
    assert.equal(scrollable, true)
    for (const height of [600, 768]) {
      await page.setViewportSize({ width: height === 600 ? 1600 : 1366, height })
      const nav = page.getByRole('navigation', { name: '保存设置分区' })
      for (const [label, target] of [['版本', '版本与标识'], ['运行', '其他'], ['输出', '输出'], ['输入', '输入']]) {
        await nav.getByRole('button', { name: label, exact: true }).focus()
        await page.keyboard.press('Enter')
        assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), target)
        const button = await page.getByTestId('wf-save-direct').boundingBox()
        assert.ok(button && button.y + button.height <= height)
      }
    }
    await page.setViewportSize({ width: 1600, height: 900 })
    await page.evaluate(() => {
      const validate = window.api.composite.validate.bind(window.api.composite)
      window.api.composite.validate = () => {
        window.api.composite.validate = validate
        return Promise.resolve({ ok: true, data: { ok: false, issues: [{ code: 'TEST_INVALID', message: '测试校验未通过' }] } })
      }
    })
    await page.getByRole('button', { name: '保存并加入节点库', exact: true }).click()
    await page.getByRole('alert').getByText('测试校验未通过').waitFor()
    assert.deepEqual(await page.evaluate(() => [window.__acc.draft.length, window.__acc.publish.length]), [0, 0])
    assert.equal(await page.locator('input[placeholder="例如：角色设定到分镜"]').inputValue(), '验收组合')
    await page.evaluate(() => {
      const validate = window.api.composite.validate.bind(window.api.composite)
      window.api.composite.validate = async (input) => {
        window.api.composite.validate = validate
        await new Promise((resolve) => { window.__acc.finishValidation = resolve })
        return validate(input)
      }
    })
    await page.getByTestId('wf-save-direct').click()
    await page.waitForFunction(() => typeof window.__acc.finishValidation === 'function')
    const locked = page.getByRole('dialog', { name: '保存节点', exact: true })
    for (const field of [locked.getByPlaceholder('例如：角色设定到分镜'), locked.getByPlaceholder('character-design'), locked.getByPlaceholder('1.0'),
      locked.getByRole('button', { name: '关闭' }), locked.getByRole('button', { name: '取消' }), locked.getByTestId('wf-save-direct')])
      assert.equal(await field.isDisabled(), true, `应锁定：${field}`)
    // Chrome 以 fieldset.disabled 继承禁用；Playwright 对 fieldset 元素本身不实现 isDisabled。
    assert.equal(await locked.locator('fieldset').evaluate((fieldset) => fieldset.disabled), true, 'fieldset.disabled')
    assert.equal(await locked.getByRole('combobox').first().isDisabled(), true, '内部控件必须继承禁用')
    await page.keyboard.press('Escape')
    assert.equal(await locked.isVisible(), true)
    await page.screenshot({ path: path.join(outDir, 'A2-locked-submit.png') })
    await page.evaluate(() => window.__acc.finishValidation())
    await page.waitForFunction(() => window.__acc.publish.length === 1)
    const published = await page.evaluate(() => {
      const m = window.__acc.publish[0]
      return {
        inputs: m.inputs.map((input) => ({ id: input.id, label: input.label, type: input.type, cardinality: input.cardinality, required: input.required, targets: input.targets })),
        nodes: m.graph.nodes.map((node) => node.nodeType),
        edges: m.graph.edges.length,
        outputs: m.outputs.length
      }
    })
    assert.equal(published.inputs.length, 1)
    assert.equal(published.inputs[0].type, 'image')
    assert.equal(published.inputs[0].cardinality, 'many')
    assert.equal(published.inputs[0].required, true)
    assert.deepEqual(published.inputs[0].targets, [{ nodeId: 'n3', portId: 'in-images' }])
    assert.deepEqual(published.nodes, ['image-gen'])
    assert.equal(published.edges, 0)
    assert.equal(published.outputs, 1)
    await page.waitForSelector('.workflow-save-dialog', { state: 'detached', timeout: 10000 })
    console.log('A PASS', JSON.stringify(published))
    await page.click('[aria-label="关闭面板"]')

    // ---------- B. 全屏编辑器弹层 ----------
    await setupCanvas()
    // 构建一份「两张图片都固定内置」的基准 manifest（模拟旧弹窗的 keep-fixed 决策）。
    await page.evaluate(
      async ({ inputPlanUrl, buildManifestUrl }) => {
        const { useEditorStore } = await import('/src/stores/editor.ts')
        const { deriveGraph } = await import('/src/canvas/graph.ts')
        const { defineCompositeInputs, inputPlanGraphFromCanvas } = await import(inputPlanUrl)
        const { buildCompositeManifestFromGraph } = await import(buildManifestUrl)
      const editor = useEditorStore.getState().editor
      const graph = deriveGraph(editor)
      const selectedNodeIds = ['shape:acc-person', 'shape:acc-style', 'shape:acc-gen']
      const planGraph = inputPlanGraphFromCanvas({ nodes: graph.nodes, edges: graph.edges, selectedNodeIds })
      const plan = defineCompositeInputs(planGraph, {
        dispositions: {
          'shape:acc-person': 'keep-fixed',
          'shape:acc-style': 'keep-fixed'
        }
      })
      const built = buildCompositeManifestFromGraph({
        capabilityId: 'acc-peel',
        name: '验收剥离',
        version: '1.0',
        nodes: graph.nodes,
        edges: graph.edges,
        selectedNodeIds,
        inputPlan: plan
      })
      if (!built.ok) throw new Error(built.issues.map((i) => i.message).join('；'))
      window.__acc.manifest = built.manifest
      window.__acc.draft = []
      const composite = window.api.composite
      composite.search = () =>
        Promise.resolve({
          ok: true,
          data: [
            { id: 'acc-peel', name: '验收剥离', description: '', tags: [], latestVersion: '1.0', archived: false, createdAt: Date.now(), updatedAt: Date.now() }
          ]
        })
      composite.draftGet = () => Promise.resolve({ ok: true, data: null })
      composite.versionGet = (input) =>
        Promise.resolve({
          ok: true,
          data:
            input.capabilityId === 'acc-peel'
              ? {
                  capabilityId: 'acc-peel',
                  version: '1.0',
                  manifest: structuredClone(window.__acc.manifest),
                  contentHash: '0'.repeat(64),
                  publishedAt: Date.now()
                }
              : null
        })
    },
    { inputPlanUrl, buildManifestUrl })
    await page.click('[aria-label="打开节点流"]')
    await page.waitForSelector('[aria-label="编辑内部节点 验收剥离"]', { timeout: 10000 })
    await page.click('[aria-label="编辑内部节点 验收剥离"]')
    const save = page.getByTestId('nf-save-open')
    await save.waitFor()
    await page.evaluate(() => {
      window.api.composite.versionList = async () => ({ ok: true, data:
        ['1.0', '0.9'].map((version) => ({ version, publishedAt: Date.now() })) })
    })
    await page.getByRole('button', { name: '历史版本', exact: true }).click()
    const oldVersion = page.locator('.nf-version-row').filter({ hasText: 'v0.9' })
    assert.equal(await oldVersion.getByRole('button', { name: '载入编辑器' }).isVisible(), true)
    await oldVersion.getByRole('button', { name: '用此版发布新版' }).click()
    await page.getByRole('dialog', { name: '用 v0.9 发布新版？' }).getByRole('button', { name: '取消' }).click()
    assert.equal(await page.evaluate(() => window.__acc.publish.length), 1)
    await page.getByLabel('关闭历史版本').click()
    const cardsBefore = await page.locator('.node-card-wrap').count()
    await save.click()
    let modal = page.getByRole('dialog', { name: '保存节点流', exact: true })
    await modal.getByRole('radiogroup', { name: '人物的取值来源' }).getByText('运行时提供').click()
    assert.equal(await page.locator('.node-card-wrap').count(), cardsBefore)
    await modal.getByRole('button', { name: '返回编辑', exact: true }).click()
    assert.equal(await page.evaluate(() => window.__acc.draft.length), 0)
    assert.equal(await page.locator('.node-card-wrap').count(), cardsBefore)
    await save.click()
    modal = page.getByRole('dialog', { name: '保存节点流', exact: true })
    await modal.getByRole('radiogroup', { name: '人物的取值来源' }).getByText('运行时提供').click()
    await modal.getByTestId('save-port-in-prompt').getByText('运行时提供').click()
    await modal.getByTestId('save-port-in-text').getByText('运行时提供').click()
    await modal.getByTestId('save-port-in-images').locator('..').getByRole('textbox', { name: '公开名称' }).fill('参考图改名')
    await modal.getByRole('textbox', { name: '默认值' }).fill('默认提示词')
    await modal.getByLabel('遇到失败').selectOption('continue')
    await modal.getByLabel('最多同时运行').selectOption('2')
    await page.screenshot({ path: path.join(outDir, 'B-configure-draft.png') })
    await modal.getByRole('button', { name: '保存草稿', exact: true }).last().click()
    await page.waitForFunction(() => window.__acc.draft.length === 1, null, { timeout: 10000 })
    const draft = await page.evaluate(() => {
      const m = window.__acc.draft[0]
      return {
        inputs: m.inputs.map((input) => ({
          label: input.label,
          type: input.type,
          required: input.required,
          targets: input.targets,
          defaultValue: input.defaultValue
        })),
        nodes: m.graph.nodes.map((node) => node.id),
        edges: m.graph.edges.length,
        policy: m.executionPolicy
      }
    })
    assert.equal(draft.inputs.length, 3)
    assert.equal(draft.inputs[0].label, '参考图改名')
    assert.equal(draft.inputs[0].type, 'image')
    assert.equal(draft.inputs[0].required, true)
    // 人物在内部固定风格图之前连入。公开输入须插回第 0 个内部值之前，不能丢顺序。
    assert.deepEqual(draft.inputs[0].targets, [{ nodeId: 'n3', portId: 'in-images', afterInternal: 0 }])
    assert.equal(draft.inputs[1].type, 'json')
    assert.deepEqual(draft.inputs[1].targets, [{ nodeId: 'n3', portId: 'in-prompt' }])
    assert.equal(draft.inputs[2].type, 'text')
    assert.equal(draft.inputs[2].defaultValue, '默认提示词')
    assert.deepEqual(draft.inputs[2].targets, [{ nodeId: 'n3', portId: 'in-text' }])
    // 人物卡已剥离：内部只剩风格图与生图，一根连线。
    assert.deepEqual(draft.nodes, ['n2', 'n3'])
    assert.equal(draft.edges, 1)
    assert.equal(draft.policy.onBranchFailure, 'continue')
    assert.equal(draft.policy.maxConcurrency, 2)
    console.log('B PASS', JSON.stringify(draft))

    await save.click()
    await modal.getByTestId('composite-publish-impact').getByText('新增必填项「参考图改名」').waitFor()
    const shortcut = modal.getByRole('button', { name: /查看.*项升级影响/ })
    assert.match(await shortcut.innerText(), /v2\.0 · 新增必填 [1-9]\d* 项/)
    assert.match(await shortcut.getAttribute('title'), /新增必填项「参考图改名」/)
    const shortcutBox = await shortcut.boundingBox()
    const publishBox = await modal.getByRole('button', { name: '发布新版本', exact: true }).boundingBox()
    assert.ok(shortcutBox && publishBox && Math.abs(shortcutBox.y - publishBox.y) < 40)
    await page.screenshot({ path: path.join(outDir, 'C-publish-impact.png') })
    await shortcut.click()
    assert.equal(await page.evaluate(() => document.activeElement.dataset.testid), 'composite-publish-impact')
    await modal.getByRole('button', { name: '发布新版本', exact: true }).click()
    await page.waitForFunction(() => window.__acc.publish.length === 2)
    const release = await page.evaluate(() => window.__acc.publish[1])
    assert.equal(release.executionPolicy.onBranchFailure, 'continue')
    assert.deepEqual(release.inputs.map((input) => input.label), draft.inputs.map((input) => input.label))
    console.log('C PASS', release.version)

    // 既有噪音（与被测功能无关，均已在 HEAD 复现）：
    // - 夹具图片节点指向不存在的 media/acc-*.png：缩略图解码失败、随之的 fetch/网络错误、ERR_UNKNOWN_URL_SCHEME；
    // - 浏览器 QA 构建的 CSP 拦截 tldraw CDN（cdn.tldraw.com 翻译/图标）；
    // - HEAD 既有 React 警告：canvasPerfPolicy 在 NodeCardViewportGate 渲染期订阅 store 并冲刷历史，
    //   触发 CompositeCanvasEditor 既有 store.listen 里的 setDirty(true)（未在本次改动范围内）。
    // 其余控制台错误一律阻断。
    const realErrors = consoleErrors.filter(
      (text) =>
        !/crashpad|TransactNamedPipe|\[vite\]|Download the React DevTools|source image cannot be decoded|Failed to fetch|network error occurred|ERR_UNKNOWN_URL_SCHEME|Failed to load resource: the server responded with a status of 404|Content Security Policy|Fetch API cannot load https:\/\/cdn\.tldraw\.com/i.test(
          text
        ) &&
        !/Cannot update a component \((`CompositeCanvasEditor`|`%s`)\) while rendering a different component \((`NodeCardViewportGate`|`%s`)\)/.test(
          text
        )
    )
    const renderWarnings = consoleErrors.filter((text) => /Cannot update a component/.test(text))
    console.log('PRE-EXISTING RENDER WARNINGS', renderWarnings.length)
    assert.ok(renderWarnings.length <= 10, 'the pre-existing setDirty render warning must not explode')
    assert.deepEqual(realErrors, [], `console errors: ${realErrors.join(' | ')}`)
    console.log('ACCEPTANCE PASS')
  } finally {
    await browser.close()
  }
})().catch((error) => {
  console.error('ACCEPTANCE FAIL', error.message)
  process.exit(1)
})
