/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Acceptance (NF-5.1, 2026-11-30 用户裁决「常量在流内，变量在流外；封装/编辑时显式确认公开输入」):
//   A. 封装弹窗：源卡二选一 → 输入清单实时变化 → 只框生图默认 0 输入 → 可选端口按需勾选 → 保存发布的 manifest 输入与界面一致
//   B. 编辑页「公开输入」弹层：源卡一键转为外部输入（删卡）→ 添加内部端口 → 保存草稿落盘
// 真实浏览器（vite browser 构建 + browserMock），不用 fake 成功回执：断言来自 DOM 与 draftSave/publish 实际收到的 manifest。
const { launchQaBrowser } = require('./qa-browser.cjs')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

const outDir = path.resolve(__dirname, '..', 'qa', 'composite-explicit-inputs')
fs.mkdirSync(outDir, { recursive: true })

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

    // ---------- A. 封装弹窗 ----------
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
    await page.mouse.move(20, 20)
    await page.waitForSelector('[data-tool="node-library"]', { timeout: 10000 })
    await page.click('[data-tool="node-library"]')
    await page.waitForSelector('[data-testid="wf-kind-composite"]')
    // 进入组合模式：默认两张资产源都「每次使用时传入」，合并成一个多值图片输入。
    await page.click('[data-testid="wf-kind-composite"]')
    await page.waitForSelector('.wf-summary', { timeout: 10000 })
    const a1 = await page.evaluate(() => {
      const sourceCards = [...document.querySelectorAll('[data-testid^="wf-source-"]')]
      return {
        summary: document.querySelector('.wf-summary')?.textContent.trim() ?? '',
        sources: sourceCards.map((card) => card.querySelector('.wf-segmented [aria-checked="true"]')?.textContent.trim()),
        exposed: sourceCards.map((card) => ({
          target: card.querySelector('.wf-target')?.textContent.trim() ?? '',
          required: card.querySelector('.wf-check input')?.checked ?? false,
          type: card.querySelector('.wf-type-badge')?.textContent.trim() ?? ''
        })),
        outputs: [...document.querySelectorAll('.wf-output-row')].map((row) => row.textContent.trim())
      }
    })
    assert.deepEqual(a1.sources, ['每次使用时传入', '每次使用时传入'])
    assert.equal(a1.exposed.length, 2)
    for (const item of a1.exposed) {
      assert.match(item.target, /生图 · 参考图/)
      assert.equal(item.required, true)
      assert.equal(item.type, '图片')
    }
    // 合并输入的基数：两张图合并后锁定为多值（界面不渲染切换 select，读卡片钩子属性）。
    const sourceCards = page.locator('[data-testid^="wf-source-"]')
    const cardinality = await sourceCards
      .first()
      .locator('.wf-card-detail')
      .getAttribute('data-cardinality')
    assert.equal(cardinality, 'many')
    assert.match(a1.summary, /使用时需要提供 1 项内容/, 'two peeled images merge into one input')
    assert.match(a1.outputs.join(' '), /生图/)
    // 风格图改为固定在流程里 → 仍 1 项输入（只剩人物），风格图留在流里。
    await sourceCards.nth(1).getByRole('radio', { name: '固定在流程里' }).click()
    await page.waitForFunction(() => {
      const cards = document.querySelectorAll('[data-testid^="wf-source-"]')
      return cards[1].querySelector('.wf-segmented [aria-checked="true"]')?.textContent.trim() === '固定在流程里'
    })
    const a2 = await page.evaluate(() => ({
      incoming: [...document.querySelectorAll('[data-testid^="wf-source-"] .wf-segmented [aria-checked="true"]')].filter((el) => el.textContent.trim() === '每次使用时传入').length,
      summary: document.querySelector('.wf-summary')?.textContent.trim() ?? ''
    }))
    assert.equal(a2.incoming, 1)
    assert.match(a2.summary, /使用时需要提供 1 项内容/)
    // 人物图也固定在流程里 → 0 输入，可直接运行。
    await sourceCards.nth(0).getByRole('radio', { name: '固定在流程里' }).click()
    await page.waitForFunction(() => !document.querySelector('[data-testid^="wf-source-"] .wf-target'))
    const a3 = await page.evaluate(() => document.querySelector('.wf-summary')?.textContent.trim() ?? '')
    assert.match(a3, /不需要额外提供内容，可直接运行/)
    // 可选输入全部可见（不再折叠）：勾选「提示词包」→ 公开 1 个 JSON 输入。
    const promptRow = page.locator('.wf-optional-row', { hasText: '提示词包' }).first()
    // 勾选后该端口立即离开「可选」列表（受控 checkbox 会随行卸载），用 click 而不是 check。
    await promptRow.locator('input[type="checkbox"]').click()
    await page.waitForSelector('[data-testid^="wf-input-port:"]', { timeout: 10000 })
    const a4 = await page.evaluate(() => {
      const card = document.querySelector('[data-testid^="wf-input-port:"]')
      return {
        type: card.querySelector('.wf-type-badge')?.textContent.trim() ?? '',
        target: card.querySelector('.wf-target')?.textContent.trim() ?? '',
        defaultField: !!card.querySelector('.wf-setting-wide'),
        technical: card.querySelector('.wf-technical')?.textContent.trim() ?? ''
      }
    })
    // 真实生图节点的 in-prompt 是 JSON（prompt.bundle）：类型与数据格式在「设置」里，JSON 无默认值框。
    assert.equal(a4.type, 'JSON')
    assert.match(a4.target, /生图/)
    assert.equal(a4.defaultField, false)
    assert.match(a4.technical, /prompt\.bundle@1/)
    // 改名在「设置」里进行。
    const inputCard = page.locator('[data-testid^="wf-input-port:"]')
    await inputCard.locator('.wf-row-settings summary').click()
    await inputCard.locator('.wf-setting-field input').first().fill('人物提示词')
    await page.fill('input[placeholder="例如：角色设定到分镜"]', '验收组合')
    await page.screenshot({ path: path.join(outDir, 'A-save-dialog.png') })
    // 保存并发布：draftSave/publish 收到的 manifest 必须与界面一致。
    await page.getByRole('button', { name: '保存并发布' }).click()
    await page.waitForFunction(() => window.__acc.publish.length === 1, null, { timeout: 10000 })
    const published = await page.evaluate(() => {
      const m = window.__acc.publish[0]
      return {
        inputs: m.inputs.map((input) => ({ id: input.id, label: input.label, type: input.type, required: input.required, schemaRef: input.schemaRef, targets: input.targets })),
        nodes: m.graph.nodes.map((node) => ({ id: node.id, nodeType: node.nodeType, media: node.mediaRefs?.length ?? 0 })),
        edges: m.graph.edges.length,
        outputs: m.outputs.length
      }
    })
    assert.equal(published.inputs.length, 1)
    assert.equal(published.inputs[0].label, '人物提示词')
    assert.equal(published.inputs[0].type, 'json')
    assert.match(published.inputs[0].schemaRef.id, /^prompt\.bundle$/)
    assert.deepEqual(published.inputs[0].targets, [{ nodeId: 'n3', portId: 'in-prompt' }])
    // 两张图片固定内置：都在内部图里且带 mediaRefs；剥离不会发生。
    assert.deepEqual(published.nodes.map((node) => node.nodeType), ['image', 'image', 'image-gen'])
    assert.deepEqual(published.nodes.map((node) => node.media), [1, 1, 0])
    assert.equal(published.edges, 2)
    assert.equal(published.outputs, 1)
    await page.waitForSelector('.workflow-save-dialog', { state: 'detached', timeout: 10000 })
    console.log('A PASS', JSON.stringify({ a1, a2, a3, a4, published }))

    // ---------- B. 编辑页「公开输入」弹层 ----------
    // 基准复用 A 段刚发布的 manifest（真实注册表端口快照）：去掉公开输入，只留 两张图 → 生图。
    await page.evaluate(() => {
      const base = structuredClone(window.__acc.publish[0])
      const manifest = {
        ...base,
        capabilityId: 'acc-peel',
        name: '验收剥离',
        version: '1.0',
        inputs: []
      }
      window.__acc.manifest = manifest
      const composite = window.api.composite
      composite.search = () => Promise.resolve({ ok: true, data: [{ id: 'acc-peel', name: '验收剥离', description: '', tags: [], latestVersion: '1.0', archived: false, createdAt: Date.now(), updatedAt: Date.now() }] })
      composite.draftGet = () => Promise.resolve({ ok: true, data: null })
      composite.versionGet = (input) => Promise.resolve({ ok: true, data: input.capabilityId === 'acc-peel' ? { capabilityId: 'acc-peel', version: '1.0', manifest: structuredClone(window.__acc.manifest), contentHash: '0'.repeat(64), publishedAt: Date.now() } : null })
      window.__acc.draft = []
    })
    await page.click('[aria-label="打开节点流"]')
    await page.waitForSelector('[aria-label="编辑节点 验收剥离"]', { timeout: 10000 })
    await page.click('[aria-label="编辑节点 验收剥离"]')
    await page.waitForSelector('[data-testid="nf-inputs-toggle"]', { timeout: 10000 })
    const toggleLabel0 = (await page.textContent('[data-testid="nf-inputs-toggle"]')).trim()
    assert.equal(toggleLabel0, '公开输入')
    const cardsBefore = await page.evaluate(() => document.querySelectorAll('.node-card-wrap').length)
    await page.click('[data-testid="nf-inputs-toggle"]')
    await page.waitForSelector('[data-testid="nf-inputs-pop"]')
    await page.waitForSelector('[data-testid="nf-inputs-peelable"] .nf-candidate-row', { timeout: 10000 })
    const b1 = await page.evaluate(() => ({
      peelable: [...document.querySelectorAll('[data-testid="nf-inputs-peelable"] .nf-candidate-row')].map((row) => row.textContent.trim()),
      addable: [...document.querySelectorAll('[data-testid="nf-inputs-addable"] .nf-candidate-row')].map((row) => row.textContent.trim()),
      current: document.querySelectorAll('[data-testid="nf-inputs-current"] .nf-input-row').length
    }))
    assert.equal(b1.peelable.length, 2, 'both fixed image cards are peelable candidates')
    assert.match(b1.peelable[0], /人物/)
    // 第一张源卡「转为外部输入」：删卡 + 新增公开输入接管生图的参考图（风格图仍留在流里）。
    await page.locator('[data-testid="nf-inputs-peelable"] .nf-candidate-row', { hasText: '人物' }).first().locator('button', { hasText: '转为外部输入' }).click()
    await page.waitForFunction((before) => document.querySelectorAll('.node-card-wrap').length === before - 1, cardsBefore, { timeout: 10000 })
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="nf-inputs-current"] .nf-input-row').length === 1, null, { timeout: 10000 })
    const b2 = await page.evaluate(() => ({
      row: document.querySelector('[data-testid="nf-inputs-current"] .nf-input-row')?.textContent.trim() ?? '',
      chips: [...document.querySelectorAll('[data-testid="nf-inputs-current"] .nf-chip')].map((el) => el.textContent.trim()),
      toggle: document.querySelector('[data-testid="nf-inputs-toggle"]')?.textContent.trim() ?? ''
    }))
    assert.match(b2.row, /生图 · 参考图/)
    assert.ok(b2.chips.includes('图片'), 'peeled image source becomes an image input')
    assert.match(b2.toggle, /公开输入 \(1\)/)
    // 添加内部节点的输入端口：公开「提示词包」（真实端口 in-prompt；按行文本精确匹配，避免与其它提示词类端口混淆）。
    await page.locator('[data-testid="nf-inputs-addable"] .nf-candidate-row').filter({ hasText: /^生图 · 提示词包/ }).first().locator('button', { hasText: '公开' }).click()
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="nf-inputs-current"] .nf-input-row').length === 2, null, { timeout: 10000 })
    await page.screenshot({ path: path.join(outDir, 'B-editor-pop.png') })
    // 保存草稿：落盘的 manifest 输入必须与弹层一致。
    await page.locator('.nf-action-bar .nf-btn', { hasText: '保存' }).click()
    await page.waitForFunction(() => window.__acc.draft.length === 1, null, { timeout: 10000 })
    const draft = await page.evaluate(() => {
      const m = window.__acc.draft[0]
      return {
        capabilityId: m.capabilityId,
        inputs: m.inputs.map((input) => ({ id: input.id, type: input.type, required: input.required, targets: input.targets })),
        nodes: m.graph.nodes.map((node) => node.id),
        edges: m.graph.edges.length
      }
    })
    assert.equal(draft.capabilityId, 'acc-peel')
    assert.equal(draft.inputs.length, 2)
    assert.deepEqual(draft.inputs[0].targets, [{ nodeId: 'n3', portId: 'in-images' }])
    assert.equal(draft.inputs[0].required, true)
    assert.deepEqual(draft.inputs[1].targets, [{ nodeId: 'n3', portId: 'in-prompt' }])
    // 人物卡已剥离，风格图固定内置，生图保留：内部图 2 节点 1 条线。
    assert.deepEqual(draft.nodes, ['n2', 'n3'])
    assert.equal(draft.edges, 1)
    console.log('B PASS', JSON.stringify({ b1, b2, draft }))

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
