/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const assert = require('node:assert/strict')
const { launchQaBrowser } = require('./qa-browser.cjs')

;(async () => {
  const browser = await launchQaBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } })
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5295', { waitUntil: 'domcontentloaded', timeout: 120000 })
    await page.locator('.node-palette').waitFor()
    // Isolated mock workspace. Editing the library must never insert shapes as a side effect.
    const button = name => page.getByRole('button', { name, exact: true })
    const canvasIds = () => page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      return [...editor.getCurrentPageShapeIds()].sort()
    })
    const before = await canvasIds()
    await button('打开节点流').click()
    await button('官方').click()
    await button('编辑 人物标准设定').click()
    const title = page.getByPlaceholder('输入新的节点流名称')
    await title.fill('本机设定')
    await title.press('Enter')
    await button('复制 本机设定').click()
    await button('插入 本机设定副本').waitFor()
    assert.equal(await button('我的').getAttribute('aria-pressed'), 'true')
    await button('官方').click()
    await button('编辑内部节点 本机设定').click()
    const flowEditor = page.getByRole('dialog', { name: '本机设定', exact: true })
    await flowEditor.getByTitle('退出编辑，返回画布').click()
    await flowEditor.waitFor({ state: 'hidden' })
    await button('删除 本机设定').click()
    await button('插入 本机设定').waitFor({ state: 'detached' })
    assert.deepEqual(await canvasIds(), before)
    await button('我的').click()
    await button('铺开画布 本机设定副本').click()
    await page.waitForFunction(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      return editor.getCurrentPageShapes().some(shape => shape.type === 'node-card')
    })
    assert.ok((await canvasIds()).length > before.length)
    await button('关闭面板').click()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.node-palette').waitFor()
    await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const { createEdge } = await import('/src/canvas/graph.ts')
      const { useGatewayStore } = await import('/src/stores/gateway.ts')
      const provider = { id: 'fixture', name: 'Fixture', specId: 'toapis', models: [
        { id: 'text', modality: 'text' }, { id: 'image', modality: 'image' }
      ] }
      useGatewayStore.setState({ providers: [provider], loaded: true })
      window.api.models.resolveBinding = async ({ operation }) => {
        const modelId = operation === 'text.generate' ? 'text' : 'image'
        return { ok: true, data: { providerId: 'fixture', modelId, modelKey: `fixture::${modelId}` } }
      }
      window.workflowCalls = []
      window.workflowImages = []
      let listener
      window.api.gateway.onEvent = (callback) => { listener = callback; return () => { listener = undefined } }
      window.api.gateway.chatStart = async (input) => {
        window.workflowCalls.push(input.messages.at(-1).content)
        setTimeout(() => {
          listener?.({ kind: 'chat-delta', taskId: 'fixture-chat', text: '生成一张海边的图' })
          listener?.({ kind: 'chat-done', taskId: 'fixture-chat' })
        }, 100)
        return { ok: true, data: { taskId: 'fixture-chat' } }
      }
      window.api.gateway.imageGenerate = async (input) => {
        window.workflowCalls.push(input.prompt)
        window.workflowImages.push(input.referenceMediaIds)
        const image = document.createElement('canvas')
        image.width = image.height = 16
        const blob = await new Promise((resolve) => image.toBlob(resolve, 'image/png'))
        return window.api.importMediaBuffer({ projectId: input.projectId, data: new Uint8Array(await blob.arrayBuffer()), mime: 'image/png', name: 'fixture.png' })
      }
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      const nodes = [['text', '文本'], ['ai-process', 'AI 处理'], ['image-gen', '生图']]
      for (const [index, [type, title]] of nodes.entries()) {
        editor.createShape({ id: `shape:workflow-${type}`, type: 'node-card', x: 240 + index * 380, y: 270, props: { nodeType: type, title } })
      }
      if (!createEdge(editor, { shapeId: 'shape:workflow-text', portId: 'out-text' }, { shapeId: 'shape:workflow-ai-process', portId: 'in-text' }) ||
          !createEdge(editor, { shapeId: 'shape:workflow-ai-process', portId: 'out-text' }, { shapeId: 'shape:workflow-image-gen', portId: 'in-text' })) throw Error('fixture wiring failed')
      editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
      editor.select(...nodes.map(([type]) => `shape:workflow-${type}`))
    })
    const plan = await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const { previewWorkflowInputs } = await import('/src/engine/executor.ts')
      return previewWorkflowInputs(editor, ['shape:workflow-image-gen'])
    })
    assert.equal(plan.nodeCount, 3)
    assert.deepEqual(plan.missing, [{ nodeId: 'shape:workflow-text', title: '文本', portId: 'in-text', label: '文本', type: 'text' }])
    await page.locator('.ms-run').click()
    const dialog = page.getByRole('dialog', { name: '补充运行输入' })
    await dialog.getByRole('textbox').fill('海边风景')
    await dialog.getByRole('button', { name: '开始运行' }).click()
    await page.waitForFunction(() => window.workflowCalls.length === 2)
    await page.getByText(/已运行所选流程/).waitFor()
    const state = await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const source = editor.getShapePageBounds('shape:workflow-image-gen')
      const image = editor.getCurrentPageShapes().find((s) => s.meta.artifactProducerId === 'shape:workflow-image-gen')
      const bounds = image && editor.getShapePageBounds(image.id)
      return {
        inProducerColumn: !!bounds && bounds.x === source.maxX + 100 && bounds.y === source.y,
        calls: window.workflowCalls,
        text: editor.getShape('shape:workflow-text').props.text,
        artifacts: editor.getCurrentPageShapes().filter((shape) => shape.type === 'node-card' && !shape.id.startsWith('shape:workflow-')).map((shape) => shape.props.nodeType)
      }
    })
    assert.deepEqual(state.calls, ['海边风景', '生成一张海边的图'])
    assert.equal(state.text, '')
    assert.deepEqual(state.artifacts, ['image'])
    assert.equal(state.inProducerColumn, true, '结果应在实际生图节点右方，不应回到文本节点下方')
    await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const { createEdge } = await import('/src/canvas/graph.ts')
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      editor.createShape({ id: 'shape:workflow-source', type: 'node-card', x: 240, y: 270, props: { nodeType: 'image', title: '原图' } })
      editor.createShape({ id: 'shape:workflow-gen', type: 'node-card', x: 620, y: 270, props: { nodeType: 'image-gen', title: '生图', text: '参考原图' } })
      if (!createEdge(editor, { shapeId: 'shape:workflow-source', portId: 'out-image' }, { shapeId: 'shape:workflow-gen', portId: 'in-images' })) throw Error('image wiring failed')
      editor.select('shape:workflow-source', 'shape:workflow-gen')
    })
    await page.locator('.ms-run').click()
    await dialog.getByRole('button', { name: '取消运行' }).click()
    await page.getByText('子图运行已停止', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.workflowCalls.length), 2)
    await page.locator('.ms-run').click()
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')
    await dialog.locator('input[type=file]').setInputFiles({ name: '参考图.png', mimeType: 'image/png', buffer: png })
    await dialog.getByRole('button', { name: '开始运行' }).click()
    await page.waitForFunction(() => window.workflowCalls.length === 3)
    assert.equal((await page.evaluate(() => window.workflowImages.at(-1))).length, 1)
    assert.equal(await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      return editor.getShape('shape:workflow-source').props.mediaId
    }), '')
    await page.waitForFunction(async () => (await import('/src/engine/store.ts')).useEngineStore.getState().phase === 'idle')
    const external = await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const { runWorkflowForNodes } = await import('/src/engine/executor.ts')
      const project = (await import('/src/stores/app.ts')).useAppStore.getState().currentProject
      const nodeId = 'shape:workflow-external'
      editor.createShape({ id: nodeId, type: 'node-card', x: 900, y: 270, props: { nodeType: 'text', text: '固定正文' } })
      const status = await runWorkflowForNodes(editor, project.id, [], [nodeId], {
        inputs: [{ nodeId, portId: 'in-text', value: { kind: 'text', text: '本次调用' } }]
      })
      return { status, text: editor.getShape(nodeId).props.text }
    })
    assert.deepEqual(external, { status: 'completed', text: '固定正文' })
    await page.evaluate(() => {
      const saved = {
        id: 'saved-fixture', name: '保存的文案模板', createdAt: 1, nodeCount: 3,
        edges: [{ fromIdx: 0, toIdx: 1, fromPort: 'out-text', toPort: 'in-text' }, { fromIdx: 1, toIdx: 2, fromPort: 'out-text', toPort: 'in-text' }],
        nodes: [
          { nodeType: 'text', title: '模板输入', dx: 0, dy: 0, w: 340, h: 260 },
          { nodeType: 'ai-process', title: '模板处理', dx: 380, dy: 0, w: 340, h: 260 },
          { nodeType: 'image-gen', title: '模板生图', dx: 760, dy: 0, w: 340, h: 260 }
        ]
      }
      window.api.workspace.listTemplates = async () => ({ ok: true, data: [saved, {
        ...saved, id: 'legacy-fixture', name: '旧文案模板', edges: [{ fromIdx: 0, toIdx: 1 }]
      }] })
    })
    await page.getByRole('button', { name: '打开节点流', exact: true }).click()
    await page.getByRole('textbox', { name: '搜索节点流' }).fill('文案模板')
    // Take the user's actual edit action. The isolated editor must never add
    // nodes to the main canvas, including when an old unmarked edge is rejected.
    const mainIds = () => page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      return [...editor.getCurrentPageShapeIds()].sort()
    })
    const originalIds = await mainIds()
    const openEditor = name => page.getByRole('button', { name: '编辑内部节点 ' + name, exact: true }).click()
    const editor = name => page.getByRole('dialog', { name, exact: true })
    const modern = '保存的文案模板'
    const legacy = '旧文案模板'
    const review = editor('核对旧模板连线')
    await openEditor(modern)
    await editor(modern).getByRole('heading', { name: modern, exact: true }).waitFor()
    assert.equal(await review.count(), 0)
    await editor(modern).getByTitle('退出编辑，返回画布').click()
    await editor(modern).waitFor({ state: 'hidden' })
    assert.deepEqual(await mainIds(), originalIds)
    await openEditor(legacy)
    await review.getByText(/模板输入 → 模板处理/).waitFor()
    await review.getByRole('button', { name: '取消', exact: true }).click()
    await review.waitFor({ state: 'hidden' })
    assert.equal(await editor(legacy).count(), 0)
    assert.deepEqual(await mainIds(), originalIds)
    await openEditor(legacy)
    await review.getByRole('button', { name: '跳过这些线并继续' }).click()
    await editor(legacy).getByRole('heading', { name: legacy, exact: true }).waitFor()
    await editor(legacy).getByTitle('退出编辑，返回画布').click()
    await editor(legacy).waitFor({ state: 'hidden' })
    assert.deepEqual(await mainIds(), originalIds)
    // 2026-11-23 用户裁决：条目卡片不再有「运行」按钮；点击卡片铺开到画布后运行。
    await page.locator('.flow-name').filter({ hasText: '保存的文案模板' }).first().click()
    // 面板收起后画布运行入口才可见。
    await page.getByRole('button', { name: '关闭面板' }).click()
    // 铺开后卡片本身不保持选中：显式选中模板刚插入的节点再运行。
    await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const target = editor.getCurrentPageShapes().filter((s) => s.type === 'node-card' && ['模板输入', '模板处理', '模板生图'].includes(s.props.title))
      editor.select(...target.map((s) => s.id))
    })
    await page.locator('.ms-run').click()
    await dialog.getByRole('textbox').fill('只用于模板运行')
    await dialog.getByRole('button', { name: /开始运行|继续运行/ }).click()
    await page.getByText('已运行所选流程（3 个节点）', { exact: true }).first().waitFor()
    console.log('Selected workflow: transient text, real graph edges, one final image, no intermediate document card')
  } finally {
    await browser.close()
  }
})().catch((error) => { console.error(error); process.exitCode = 1 })
