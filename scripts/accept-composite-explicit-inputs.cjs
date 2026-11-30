/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Acceptance (IA v3, 2026-11-30「保存与设计接口分离」):
//   A.  封装弹窗：只读接口摘要（默认剥离两张资产源、合并为一个多值图片输入）→ 直接保存，发布 manifest 与摘要一致
//   A2. 「保存并去编辑接口」：发布后经 canvas-edit-request store 自动打开全屏编辑器
//   B.  全屏编辑器「公开输入」弹层：源卡转外部输入 → 公开内部端口 → 改名/默认值 → 保存草稿落盘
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
      await page.click('[data-testid="wf-kind-composite"]')
    }

    // ---------- A. 只读摘要 + 直接保存 ----------
    await setupCanvas()
    await openSaveDialog()
    await page.waitForSelector('[data-testid="wf-readonly"]', { timeout: 10000 })
    const a1 = await page.evaluate(() => ({
      hint: document.querySelector('.wf-readonly-hint')?.textContent.trim() ?? '',
      internal: [...document.querySelectorAll('.wf-readonly .wf-ro-line')].find((el) => el.textContent.includes('内部节点'))?.textContent.trim() ?? '',
      inputs: [...document.querySelectorAll('[data-testid^="wf-ro-input-"]')].map((el) => el.textContent.trim()),
      outputs: [...document.querySelectorAll('[data-testid^="wf-ro-output-"]')].map((el) => el.textContent.trim())
    }))
    assert.match(a1.hint, /只读/)
    assert.match(a1.internal, /1 个/, 'both image sources peeled by default, only gen remains')
    assert.equal(a1.inputs.length, 1)
    assert.match(a1.inputs[0], /图片输入/)
    assert.match(a1.inputs[0], /图片/)
    assert.match(a1.inputs[0], /必填/)
    assert.equal(a1.outputs.length, 1)
    assert.match(a1.outputs[0], /图片/)
    // 弹窗里不得出现任何编辑控件。
    assert.equal(await page.locator('.wf-readonly input, .wf-readonly button').count(), 0)
    await page.fill('input[placeholder="例如：角色设定到分镜"]', '验收组合')
    await page.screenshot({ path: path.join(outDir, 'A-save-dialog.png') })
    await page.click('[data-testid="wf-save-direct"]')
    await page.waitForFunction(() => window.__acc.publish.length === 1, null, { timeout: 10000 })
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
    console.log('A PASS', JSON.stringify({ a1, published }))

    // ---------- A2. 保存并去编辑接口 ----------
    // 让 versionGet 能返回刚发布的 manifest，openCanvasEdit 才会成功铺开。
    await page.evaluate(() => {
      const composite = window.api.composite
      // publish 已被上面的采集包装过；再包一层把每次发布的 manifest 存进 map，
      // 让 versionGet 能按任意新 capabilityId 取回（A2 发布的是新能力）。
      window.__acc.versionStore = {}
      const publishMock = composite.publish.bind(composite)
      composite.publish = (input) => {
        window.__acc.versionStore[input.manifest.capabilityId] = structuredClone(input.manifest)
        return publishMock(input)
      }
      composite.versionGet = (input) =>
        Promise.resolve({
          ok: true,
          data: window.__acc.versionStore[input.capabilityId]
            ? {
                capabilityId: input.capabilityId,
                version: input.version ?? '1.0',
                manifest: structuredClone(window.__acc.versionStore[input.capabilityId]),
                contentHash: '0'.repeat(64),
                publishedAt: Date.now()
              }
            : null
        })
    })
    await page.evaluate(async () => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      const editor = useEditorStore.getState().editor
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      editor.createShape({
        id: 'shape:acc-text2',
        type: 'node-card',
        x: 120,
        y: 180,
        props: { nodeType: 'text', title: '说明', w: 360, h: 300, text: '固定说明' }
      })
      editor.createShape({
        id: 'shape:acc-gen2',
        type: 'node-card',
        x: 620,
        y: 160,
        props: { nodeType: 'image-gen', title: '生图', w: 440, h: 460, text: '另一个夹具' }
      })
      editor.setSelectedShapes(['shape:acc-text2', 'shape:acc-gen2'])
    })
    // A 发布后侧栏处于展开状态，先收起，多选工具栏才会出现保存入口。
    await page.click('[aria-label="关闭面板"]')
    await openSaveDialog()
    await page.waitForSelector('[data-testid="wf-readonly"]', { timeout: 10000 })
    await page.fill('input[placeholder="例如：角色设定到分镜"]', '验收编辑')
    await page.click('[data-testid="wf-save-edit"]')
    // 弹窗关闭且全屏编辑器打开。
    await page.waitForSelector('.workflow-save-dialog', { state: 'detached', timeout: 10000 })
    await page.waitForSelector('[data-testid="nf-inputs-toggle"]', { timeout: 10000 })
    const remainingRequest = await page.evaluate(async () => {
      const store = await import('/src/stores/canvas-edit-request.ts')
      return store.useCanvasEditRequestStore.getState().request
    })
    assert.equal(remainingRequest, null, 'edit request must be consumed after opening')
    // 退出编辑器，回到画布。
    await page.click('.nf-action-bar button[title="退出编辑，返回画布"]')
    await page.waitForSelector('[data-testid="nf-inputs-toggle"]', { state: 'detached', timeout: 10000 })
    console.log('A2 PASS')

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
    await page.waitForSelector('[aria-label="编辑节点 验收剥离"]', { timeout: 10000 })
    await page.click('[aria-label="编辑节点 验收剥离"]')
    await page.waitForSelector('[data-testid="nf-inputs-toggle"]', { timeout: 10000 })
    const cardsBefore = await page.evaluate(() => document.querySelectorAll('.node-card-wrap').length)
    await page.click('[data-testid="nf-inputs-toggle"]')
    await page.waitForSelector('[data-testid="nf-inputs-pop"]')
    await page.waitForSelector('[data-testid="nf-inputs-peelable"] .nf-candidate-row', { timeout: 10000 })
    const b1 = await page.evaluate(() => ({
      peelable: document.querySelectorAll('[data-testid="nf-inputs-peelable"] .nf-candidate-row').length,
      addable: [...document.querySelectorAll('[data-testid="nf-inputs-addable"] .nf-candidate-row')].map((r) =>
        r.textContent.trim()
      ),
      current: document.querySelectorAll('[data-testid="nf-inputs-current"] .nf-input-row').length
    }))
    assert.equal(b1.peelable, 2)
    assert.ok(b1.addable.some((t) => /提示词包/.test(t)))
    assert.ok(b1.addable.some((t) => /生图 · 提示词文本/.test(t)))
    // 人物源卡转外部输入：删卡 + 新增公开输入。
    await page
      .locator('[data-testid="nf-inputs-peelable"] .nf-candidate-row', { hasText: '人物' })
      .first()
      .locator('button', { hasText: '转为外部输入' })
      .click()
    await page.waitForFunction((before) => document.querySelectorAll('.node-card-wrap').length === before - 1, cardsBefore, {
      timeout: 10000
    })
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="nf-inputs-current"] .nf-input-row').length === 1)
    // 公开提示词包（JSON）与提示词（text）。
    await page
      .locator('[data-testid="nf-inputs-addable"] .nf-candidate-row')
      .filter({ hasText: /^生图 · 提示词包/ })
      .first()
      .locator('button', { hasText: '公开' })
      .click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="nf-inputs-current"] .nf-input-row').length === 2)
    await page
      .locator('[data-testid="nf-inputs-addable"] .nf-candidate-row')
      .filter({ hasText: /^生图 · 提示词文本/ })
      .first()
      .locator('button', { hasText: '公开' })
      .click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="nf-inputs-current"] .nf-input-row').length === 3)
    // 改名（第 1 行）+ 文本输入默认值（第 3 行）。
    const currentRows = page.locator('[data-testid="nf-inputs-current"] .nf-input-row')
    await currentRows.nth(0).locator('.nf-input-label').fill('参考图改名')
    await currentRows.nth(2).locator('.nf-input-default').fill('默认提示词')
    await page.screenshot({ path: path.join(outDir, 'B-editor-pop.png') })
    // 保存草稿并核对落盘 manifest。
    await page.locator('.nf-action-bar .nf-btn', { hasText: '保存' }).click()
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
        edges: m.graph.edges.length
      }
    })
    assert.equal(draft.inputs.length, 3)
    assert.equal(draft.inputs[0].label, '参考图改名')
    assert.equal(draft.inputs[0].type, 'image')
    assert.equal(draft.inputs[0].required, true)
    assert.deepEqual(draft.inputs[0].targets, [{ nodeId: 'n3', portId: 'in-images' }])
    assert.equal(draft.inputs[1].type, 'json')
    assert.deepEqual(draft.inputs[1].targets, [{ nodeId: 'n3', portId: 'in-prompt' }])
    assert.equal(draft.inputs[2].type, 'text')
    assert.equal(draft.inputs[2].defaultValue, '默认提示词')
    assert.deepEqual(draft.inputs[2].targets, [{ nodeId: 'n3', portId: 'in-text' }])
    // 人物卡已剥离：内部只剩风格图与生图，一根连线。
    assert.deepEqual(draft.nodes, ['n2', 'n3'])
    assert.equal(draft.edges, 1)
    console.log('B PASS', JSON.stringify({ b1, draft }))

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
