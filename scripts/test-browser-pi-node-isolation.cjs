/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Real editor, ports and executors. Only the provider/gateway is a local synthetic fixture.
const { isDeepStrictEqual } = require('node:util')
const fs = require('node:fs')
const path = require('node:path')
const { launchQaBrowser } = require('./qa-browser.cjs')
const { qaOutputPath } = require('./qa-output.cjs')
const out = qaOutputPath('qa/pi-node-isolation')
fs.mkdirSync(out, { recursive: true })
const checks = []
const reports = []
async function seed() {
  const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
  const { createEdge } = await import('/src/canvas/graph.ts')
  const { useGatewayStore } = await import('/src/stores/gateway.ts')
  useGatewayStore.setState({
    providers: [
      {
        id: 'pi-qa',
        name: '测试模型',
        specId: 'toapis',
        baseURL: 'https://fixture.invalid',
        hasApiKey: true,
        createdAt: 0,
        models: [
          { id: 'text-fixture', name: '本地文本', modality: 'text', operations: ['text.generate'] },
          {
            id: 'gpt-image-2-vip',
            name: '本地图片',
            modality: 'image',
            operations: ['image.generate']
          }
        ]
      }
    ],
    loaded: true
  })
  editor.deleteShapes([...editor.getCurrentPageShapeIds()])
  const initial = {
    messages: [],
    modelKey: 'pi-qa::text-fixture',
    autoCompress: false,
    conversations: [{ id: 'first', title: '脚本甲', messages: [], createdAt: 1, updatedAt: 1 }],
    activeConversationId: 'first',
    imageSkill: { enabled: true, modelKey: 'pi-qa::gpt-image-2-vip', resolution: '1k' }
  }
  const id = 'shape:pi-chat'
  editor.createShape({
    id: 'shape:pi-source',
    type: 'node-card',
    x: 70,
    y: 180,
    props: {
      nodeType: 'text',
      title: '上游脚本',
      text: '边界开头-甲-' + '镜头'.repeat(4990) + '-边界结尾-甲'
    }
  })
  editor.createShape({
    id,
    type: 'node-card',
    x: 470,
    y: 180,
    props: { nodeType: 'chat', title: '创作对话', text: JSON.stringify(initial) }
  })
  createEdge(
    editor,
    { shapeId: 'shape:pi-source', portId: 'out-text' },
    { shapeId: id, portId: 'in-text' }
  )
  editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
  const qa = (window.__piQa = {
    editor,
    id,
    calls: [],
    get: () => JSON.parse(editor.getShape(id).props.text)
  })
  window.api.models.resolveBinding = async ({ featureKey, operation }) => {
    const modelId = operation === 'image.generate' ? 'gpt-image-2-vip' : 'text-fixture'
    return {
      ok: true,
      data: { featureKey, operation, providerId: 'pi-qa', modelId, modelKey: 'pi-qa::' + modelId }
    }
  }
  const listeners = new Set()
  window.api.gateway.onEvent = (fn) => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }
  window.api.gateway.chatStart = async (input) => {
    const i = qa.calls.push(structuredClone(input)),
      taskId = 'pi-qa-' + i
    setTimeout(() => {
      if (qa.hold) {
        for (const fn of listeners) fn({ kind: 'chat-delta', taskId, text: '未完成-第' + i + '条' })
        qa.more = () => {
          for (const fn of listeners)
            fn({ kind: 'chat-delta', taskId, text: '\n\n下一段测试回复' })
        }
        qa.fail = () => {
          for (const fn of listeners) fn({ kind: 'chat-error', taskId, error: '合成故障' })
        }
        return
      }
      for (const fn of listeners) fn({ kind: 'chat-delta', taskId, text: '回复甲' + i })
      for (const fn of listeners) fn({ kind: 'chat-done', taskId })
    }, 80)
    return { ok: true, data: { taskId } }
  }
}
function measure() {
  const qa = window.__piQa
  const payloads = qa.calls.map(({ messages, system }) => JSON.stringify({ messages, system }))
  const copies = (s) => payloads.map((body) => body.split(s).length - 1)
  return {
    bytes: payloads.map((body) => new TextEncoder().encode(body).byteLength),
    copies: copies('边界开头-甲-'),
    tails: copies('-边界结尾-甲'),
    docCopies: copies('文档甲的内容指纹'),
    draftLength: qa
      .get()
      .messages.filter(({ role }) => role === 'user')
      .map((m) => m.content.length),
    history: payloads.map((body) => body.split('回复甲').length - 1)
  }
}
async function probe(browser, viewport) {
  const { width } = viewport
  const page = await browser.newPage({ viewport })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(7000)
  const screenshot = async (name) =>
    page.screenshot({ path: path.join(out, width + '-' + name + '.png') })
  const check = (name, actual, expected) =>
    checks.push({ width, name, actual, expected, pass: isDeepStrictEqual(actual, expected) })
  const btn = (name) => page.getByRole('button', { name, exact: true }).first()
  const pick = async (name, value) => {
    const selector = page.getByRole('combobox', { name, exact: true })
    if ((await selector.innerText()).trim() === value) return
    await selector.click()
    await page.getByRole('option', { name: value, exact: true }).first().click()
  }
  // Keep React and native input processing intact, but defer tldraw's
  // frame-throttled document listeners until after the selected UI is read.
  // This makes the race at the first user-visible interaction deterministic.
  const beforeDocumentNotifications = async (action) => {
    await page.evaluate(() => {
      const qa = window.__piQa
      const store = qa.editor.store
      const flush = store._flushHistory
      store._flushHistory = () => {}
      qa.releaseDocumentNotifications = () => {
        store._flushHistory = flush
        flush.call(store)
      }
    })
    try {
      return await action()
    } finally {
      await page.evaluate(() => {
        window.__piQa.releaseDocumentNotifications()
        delete window.__piQa.releaseDocumentNotifications
      })
    }
  }
  const input = page.locator('textarea[aria-label="输入消息"]')
  const mode = async () =>
    (await page.getByRole('combobox', { name: '发送方式', exact: true }).innerText()).trim()
  const attachment = page.getByLabel('已添加的附件').getByRole('button', {name:'预览附件 脚本甲的附件.txt', exact:true})
  const projection = async () =>
    page.evaluate(async () => {
      const qa = window.__piQa
      const outputs = (await import('/src/nodes/nodeValues.ts')).projectNodeOutputs(
        qa.editor.getShape(qa.id)
      )
      return [outputs['out-text']?.text, outputs['out-markdown']?.text]
    })
  const surfaces = async (name) => {
    const clipped = await page.evaluate(() => {
      const wrapper = document.querySelector('.chat-dialog')
      const bbox = wrapper.getBoundingClientRect()
      const missed = []
      for (const label of ['对话设置', '关闭对话', '输入消息', '发送消息', '发送方式']) {
        const e = wrapper.querySelector('[aria-label="' + label + '"]')
        if (!e) {
          missed.push(label)
          continue
        }
        const b = e.getBoundingClientRect()
        if (
          b.width < 10 ||
          b.height < 10 ||
          b.left < bbox.left - 1 ||
          b.right > bbox.right + 1 ||
          b.top < bbox.top - 1 ||
          b.bottom > bbox.bottom + 1
        )
          missed.push(label)
      }
      return missed
    })
    check('标题栏和发送控件无遮挡：' + name, clipped, [])
  }
  const send = async (text, index) => {
    await input.fill(text)
    await btn('发送消息').click()
    await page.waitForFunction(
      (round) =>
        window.__piQa.calls.length === round &&
        window.__piQa.get().messages.at(-1)?.content === '回复甲' + round,
      index
    )
  }
  try {
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5191', { timeout: 60000 })
    await page.locator('.node-palette').waitFor({ timeout: 55000 })
    await page.evaluate(seed)
    await btn(/^(打开对话|继续对话)$/).click()
    await input.fill('请画出镜头一')
    await pick('发送方式', '生图')
    await screenshot('chat-image')
    await btn('转为悬浮对话窗').click()
    await page.getByRole('dialog', { name: '悬浮对话' }).waitFor()
    check('浮窗保留草稿', await input.inputValue(), '请画出镜头一')
    check('浮窗保留模式', await mode(), '生图')
    await screenshot('floating-image')
    await pick('发送方式', '生图')
    await btn('最大化并打开完整对话工作台').click()
    await btn('对话设置').waitFor()
    check('工作台保留模式', await mode(), '生图')
    check('工作台保留草稿', await input.inputValue(), '请画出镜头一')
    await btn('对话设置').click()
    await page.getByRole('heading', { name: '对话设置' }).waitFor()
    check('打开设置不卸载输入区', await input.count(), 1)
    await surfaces('打开设置')
    await screenshot('settings')
    await page.keyboard.press('Escape')
    check('关闭设置草稿保留', await input.inputValue(), '请画出镜头一')
    await pick('发送方式', '对话')
    await input.fill('输入法组词')
    await input.dispatchEvent('keydown', {
      key: 'Enter',
      code: 'Enter',
      isComposing: true,
      bubbles: true
    })
    check('组词不发请求', await page.evaluate(() => window.__piQa.calls.length), 0)
    await page
      .locator('input[type=file]')
      .filter({ visible: false })
      .first()
      .setInputFiles({
        name: '脚本甲的附件.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('文档甲的内容指纹')
      })
    await attachment.waitFor()
    for (let i = 1; i <= 5; i++) await send('问题' + i, i)
    const metrics = await page.evaluate(measure)
    reports.push({ width, ...metrics })
    for (const key of ['copies', 'tails', 'docCopies'])
      check('只给一份：' + key, metrics[key], [1, 1, 1, 1, 1])
    check('不污染历史消息', metrics.draftLength, [3, 3, 3, 3, 3])
    check('正常保留历史回答', metrics.history, [0, 1, 2, 3, 4])
    await surfaces('发送五轮')
    await screenshot('five-turns')
    check('旧行为：自动输出两端口均取最新', await projection(), ['回复甲5', '回复甲5'])
    await page.getByRole('button', { name: '固定为下游输出' }).nth(1).click()
    await btn('恢复自动输出').waitFor()
    check('明确采用第二条后两端口同时变更', await projection(), ['回复甲2', '回复甲2'])
    const originalPin = await page.evaluate(() => window.__piQa.get().delivery)
    check(
      '固定结果版本和来源',
      !!originalPin?.versionId && originalPin?.sessionId === 'first',
      true
    )
    await surfaces('采用历史回复')
    await screenshot('adopted-output')
    await input.fill('甲的草稿')
    await pick('发送方式', '生图')
    await beforeDocumentNotifications(async () => {
      await btn('新建对话').click()
      check('新对话已写入新的 ID', await page.evaluate(() => window.__piQa.get().activeConversationId !== 'first'), true)
      check('空白新对话', await input.inputValue(), '')
      check('新对话默认模式', await mode(), '对话')
      check('新对话不展示甲附件', await attachment.count(), 0)
      await screenshot('new-conversation')
    })
    await pick('发送方式', '对话')
    await send('只用新会话', 6)
    const next = await page.evaluate(() => JSON.stringify(window.__piQa.calls[5]))
    check('新对话不发送甲附件', next.includes('文档甲的内容指纹'), false)
    check('新对话不发送甲回复', next.includes('回复甲1'), false)
    check(
      '跨会话继续生成仍保持原版本',
      await page.evaluate(() => window.__piQa.get().delivery),
      originalPin
    )
    check('跨会话两端口仍输出固定版本', await projection(), ['回复甲2', '回复甲2'])
    check('新对话没有带入固定输出', next.includes('回复甲2'), false)
    await btn('恢复自动输出').click()
    check('释放后改用当前会话最新回复', await projection(), ['回复甲6', '回复甲6'])
    await input.fill('乙的草稿')
    await pick('历史对话', '脚本甲')
    check('切回保留甲草稿', await input.inputValue(), '甲的草稿')
    check('切回保留甲模式', await mode(), '生图')
    check('切回保留甲附件', await attachment.count(), 1)
    check('自动输出跟随当前会话', await projection(), ['回复甲5', '回复甲5'])
    await pick('发送方式', '对话')
    await btn('编辑').click()
    const edit = page.getByRole('textbox', { name: '修改消息' })
    await edit.fill('修订问题一')
    check('编辑中禁止同时发送旧草稿', await btn('发送消息').isDisabled(), true)
    await btn('保存').click()
    const confirmation = page.getByRole('dialog', { name: '确认截断后续对话' })
    await confirmation.waitFor()
    const body = await confirmation.locator('.modal-shell-body').boundingBox()
    const outside = { x: 12, y: 100 }
    check('确认窗外命中自己的遮罩', await page.evaluate(({x,y}) =>
      document.elementFromPoint(x,y)?.classList.contains('modal-shell-overlay--confirm'), outside), true)
    const underlay = await page.evaluate(async (screen) => {
      const {editor} = window.__piQa
      const { createEdge, deriveGraph } = await import('/src/canvas/graph.ts')
      const { useEdgeSelectionStore } = await import('/src/stores/edgeSelection.ts')
      window.__piQa.edgeSelection = useEdgeSelectionStore
      const point = editor.screenToPage(screen)
      const sourceId = 'shape:overlay-underlay-source'
      const targetId = 'shape:overlay-underlay-target'
      const props = {w: 300, h: 300, title: '仅验收的遮罩底层连线'}
      editor.createShapes([
        {id:sourceId,type:'node-card',x:point.x-2300,y:point.y-150,
          props:{...props,nodeType:'text'},meta:{nodeHeightMode:'manual'}},
        {id:targetId,type:'node-card',x:point.x+2000,y:point.y-150,
          props:{...props,nodeType:'ai-process'},meta:{nodeHeightMode:'manual'}}
      ])
      if(!createEdge(editor,{shapeId:sourceId,portId:'out-text'},{shapeId:targetId,portId:'in-text'},false))
        throw Error('遮罩底层合成连线未建成')
      const edgeId = deriveGraph(editor).edges.find(edge=>edge.from.nodeId===sourceId).id
      useEdgeSelectionStore.getState().clear()
      return {edgeId, sourceId, targetId}
    }, outside)
    const underlayPath = page.locator('[data-edge-id="'+underlay.edgeId+'"] .data-edge-visible')
    await underlayPath.waitFor({state:'attached'})
    const center = await underlayPath.evaluate(el=>{
      const {x,y}=el.getPointAtLength(el.getTotalLength()/2)
      const point=new DOMPoint(x,y).matrixTransform(el.getScreenCTM())
      return {x:point.x,y:point.y}
    })
    check('遮罩点正下方确有可命中的底层连线', Math.hypot(center.x-outside.x,center.y-outside.y)<2, true)
    await page.mouse.move(body.x + body.width / 2, body.y + body.height / 2)
    await page.mouse.down()
    await page.mouse.move(outside.x, outside.y, { steps: 8 })
    await page.mouse.up()
    check('从确认正文拖出不会误关确认', await confirmation.count(), 1)
    if (await confirmation.count()) {
      await page.mouse.click(outside.x, outside.y)
      check('直接点击确认窗遮罩仅取消确认', await confirmation.count(), 0)
    } else {
      check('直接点击确认窗遮罩仅取消确认', '(拖拽已错误关闭)', 0)
    }
    check('遮罩取消不重发并保留修订', [
      await page.evaluate(() => window.__piQa.calls.length),
      await edit.inputValue()
    ], [6, '修订问题一'])
    check('遮罩手势不选择底层连线', await page.evaluate(() =>
      window.__piQa.edgeSelection.getState().selectedEdgeId), null)
    // If the old handler consumed the pointer, close for the remaining
    // checks without masking the failed backdrop/draft assertions above.
    if (await confirmation.count()) await page.keyboard.press('Escape')
    await page.evaluate(({edgeId,sourceId,targetId})=>{
      window.__piQa.editor.deleteShapes([edgeId,sourceId,targetId])
      window.__piQa.edgeSelection.getState().clear()
    }, underlay)
    await btn('保存').click()
    await confirmation.waitFor()
    await page.keyboard.press('Escape')
    check('取消截断归还焦点', await page.evaluate(() => document.activeElement?.textContent?.trim()), '保存')
    check('取消截断保留修订', await edit.inputValue(), '修订问题一')
    check('取消不重发', await page.evaluate(() => window.__piQa.calls.length), 6)
    const persistedBefore = await page.evaluate(() => window.__piQa.get())
    const readEdit = async () => (await edit.count()) ? edit.inputValue() : '(未打开编辑)'
    await btn('转为悬浮对话窗').click()
    await page.getByRole('dialog', {name:'悬浮对话',exact:true}).waitFor()
    check('切悬浮窗保留历史编辑草稿', await readEdit(), '修订问题一')
    await screenshot('historical-edit-floating')
    if (await edit.count()) await edit.focus()
    await page.keyboard.press('Escape')
    // Older UI discards the edit first and leaves the floating window open.
    if (await page.getByRole('dialog', {name:'悬浮对话',exact:true}).count())
      await btn('收起对话窗').click()
    await btn(/^(打开对话|继续对话)$/).click()
    check('Esc 收起并重开保留历史编辑草稿', await readEdit(), '修订问题一')
    await beforeDocumentNotifications(async () => {
      await pick('历史对话', '只用新会话')
      check('历史编辑不会串进其他会话', await edit.count(), 0)
      check('另一会话普通草稿保持隔离', await input.inputValue(), '乙的草稿')
    })
    await beforeDocumentNotifications(async () => {
      await pick('历史对话', '脚本甲')
      check('切回来源会话恢复历史修订', await readEdit(), '修订问题一')
    })
    check('历史修订切换不自动发送', await page.evaluate(() => window.__piQa.calls.length), 6)
    check('历史修订未保存不写入节点', await page.evaluate(() => window.__piQa.get()), persistedBefore)
    await screenshot('historical-edit-restored')
    if (await edit.count()) await btn('取消').click()
    check('显式取消清除历史修订', await edit.count(), 0)
    await btn('关闭对话').click()
    await page.locator('.chat-dialog').waitFor({ state: 'detached' })
    await screenshot('card')
    check('卡片展示最近回复', (await page.getByText(/回复甲5/).count()) > 0, true)
    await btn(/^(打开对话|继续对话)$/).click()
    const pins = page.getByRole('button', { name: '固定为下游输出' })
    await pins.first().click()
    await btn('恢复自动输出').waitFor()
    check('采用第一条', await projection(), ['回复甲1', '回复甲1'])
    await page.evaluate(() => {
      window.__piQa.hold = true
    })
    await input.fill('中途故障')
    await btn('发送消息').click()
    await page.waitForFunction(
      () => window.__piQa.get().messages.at(-1)?.completion === 'streaming'
    )
    const thread = page.locator('.chat-dialog-messages')
    await thread.evaluate(el => {
      el.scrollTop = 0
      el.dispatchEvent(new Event('scroll'))
    })
    await page.evaluate(() => window.__piQa.more())
    await page.getByText('下一段测试回复', { exact: true }).waitFor({ state: 'attached' })
    check('流式更新不打断查看历史', await thread.evaluate(el => el.scrollTop), 0)
    check('流式中不能新建对话', await btn('新建对话').isDisabled(), true)
    check('流式中不能采用半成品', await pins.count(), 5)
    check('固定结果在下一轮流式中依然可读', await projection(), ['回复甲1', '回复甲1'])
    await btn('转为悬浮对话窗').click()
    await page.getByRole('dialog', { name: '悬浮对话' }).waitFor()
    await input.fill('待发送的新草稿')
    check('跨窗口运行中不允许发送', await btn('发送消息').isDisabled(), true)
    await btn('最大化并打开完整对话工作台').click()
    await page.evaluate(() => window.__piQa.fail())
    await page.waitForFunction(
      () => document.querySelector('[aria-label="恢复自动输出"]')?.disabled === false
    )
    check('运行失败后下游仍取得原固定内容', await projection(), ['回复甲1', '回复甲1'])
    check('运行失败保留未发送草稿', await input.inputValue(), '待发送的新草稿')
    check('运行失败仍只可采用已成功回复', await pins.count(), 5)
    await screenshot('failed-stream')
    await btn('恢复自动输出').click()
    check('解除固定后仍返回最近成功回答', await projection(), ['回复甲5', '回复甲5'])
    await pins.nth(1).click()
    check('失败后主动重新采用第二条应可交付', await projection(), ['回复甲2', '回复甲2'])
    await page.evaluate(() => {
      const qa = window.__piQa
      qa.editor.updateShape({
        id: 'shape:pi-source',
        type: 'node-card',
        props: { text: '全新的内容' }
      })
      qa.hold = false
    })
    const snapshot = async () =>
      page.evaluate(() => {
        const { messages, delivery } = window.__piQa.get()
        return { messages: messages.map(({ role, content }) => [role, content]), delivery }
      })
    const before = await snapshot()
    await page.getByRole('button', { name: '重新生成' }).nth(1).click()
    await page.waitForFunction(() => document.body.innerText.includes('上游引用已变更'))
    check('上游改变后不发起请求', await page.evaluate(() => window.__piQa.calls.length), 7)
    check('上游改变后重试旧回答不丢失原历史和固定版本', await snapshot(), before)
    check('上游改变后重试旧回答不丢失草稿', await input.inputValue(), '待发送的新草稿')
    await screenshot('history-on-stale-regen')
    const originalBranch = await snapshot()
    const readEdited = async () => (await edit.count()) ? edit.inputValue() : null
    const editDraft = '修订已写好但网关拒绝启动'
    await btn('编辑').click()
    await edit.fill(editDraft)
    await page.evaluate(() => {
      window.__piQa.savedChatStart = window.api.gateway.chatStart
      window.api.gateway.chatStart = async input => {
        window.__piQa.calls.push(input)
        return { ok: false, error: { code: 'INVALID_INPUT', message: '本地夹具：拒绝启动' } }
      }
    })
    await btn('保存').click()
    await btn('保存并重新生成').click()
    // After a previously accepted stream reported an error, the next dispatch
    // must be confirmed separately from truncating edited history.
    const review = page.getByRole('dialog', { name: '核对原任务后再运行' })
    await review.waitFor()
    check('核对前没有重复提交', await page.evaluate(() => window.__piQa.calls.length), 7)
    await review.getByRole('button', { name: '暂不重跑' }).click()
    await review.waitFor({ state: 'hidden' })
    await edit.waitFor()
    check('取消重跑保留历史和固定输出', await snapshot(), originalBranch)
    check('取消重跑保留修订草稿', await readEdited(), editDraft)
    check('取消核对不会提交', await page.evaluate(() => window.__piQa.calls.length), 7)
    await btn('保存').click()
    await btn('保存并重新生成').click()
    await review.getByRole('button', { name: '已核对，重新发起' }).click()
    await page.waitForFunction(() => window.__piQa.calls.length === 8 &&
      document.body.innerText.includes('本地夹具：拒绝启动'))
    await page.waitForFunction(messages => JSON.stringify(window.__piQa.get().messages.map(m=>[m.role,m.content]))===JSON.stringify(messages),originalBranch.messages)
    const newBranch = await snapshot()
    check('启动前明确拒绝恢复原分支及固定输出', newBranch, originalBranch)
    check('拒绝启动后保留历史编辑，未丢草稿', await readEdited(), editDraft)
    await screenshot('historical-edit-dispatch-refused')
    await btn('关闭对话').click()
    await page.locator('.chat-dialog').waitFor({state:'detached'})
    await btn(/^(打开对话|继续对话)$/).click()
    check('拒绝启动后重开仍可继续修订', await readEdited(), editDraft)
    check('启动失败和开关工作台不自动重试', await page.evaluate(() => window.__piQa.calls.length), 8)
    if (await edit.count()) await btn('取消').click()
    check('显式取消才清除失败后保留的修订', await readEdited(), null)
    await btn('编辑').click()
    await edit.fill(editDraft)
    await page.evaluate(() => { window.api.gateway.chatStart = window.__piQa.savedChatStart })
    await btn('保存').click()
    await btn('保存并重新生成').click()
    await page.waitForFunction(() => window.__piQa.get().messages.at(-1)?.content === '回复甲9')
    check('成功后只交付用户明确保存的修订', await page.evaluate(() => window.__piQa.get().messages[0]?.content), editDraft)
    check('成功后不再恢复已保存修订草稿', await readEdited(), null)
    check('无运行时异常', errors, [])
  } catch (e) {
    await screenshot('error').catch(() => {})
    console.error(
      errors,
      String(e),
      await page
        .locator('body')
        .innerText()
        .then((s) => s.slice(-800))
        .catch(() => '')
    )
    throw e
  } finally {
    await page.close()
  }
}
;(async () => {
  const browser = await launchQaBrowser(
    process.env.CANVAS_QA_BROWSER_BIN ? { executablePath: process.env.CANVAS_QA_BROWSER_BIN } : {}
  )
  try {
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 1366, height: 768 },
      { width: 1024, height: 650 }
    ])
      await probe(browser, viewport)
  } finally {
    const failed = checks.filter((c) => !c.pass)
    fs.writeFileSync(path.join(out, 'checks.json'), JSON.stringify({ checks, reports }, null, 2))
    console.log(JSON.stringify({ checked: checks.length, failed, reports }, null, 2))
    if (failed.length || checks.length !== 231) process.exitCode = 1
    await browser.close()
  }
})().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
