// Renderer ownership and recovery regression. Run: node scripts/test-renderer-lifecycle.cjs
// Chromium uses a fresh context, the browser adapter and offline gateway stubs only.
// Never open a production project, send a model request or write a real recovery file.
const fs = require('node:fs'),
  assert = require('node:assert/strict')
const root = process.cwd(),
  req = require('node:module').createRequire(root + '/package.json')
const { chromium } = req('playwright')
const results = []
function note(id, data) {
  console.log(id, JSON.stringify(data))
  results.push({ id, data })
  if (process.env.RENDERER_EVIDENCE_PATH)
    fs.writeFileSync(process.env.RENDERER_EVIDENCE_PATH, JSON.stringify(results, null, 2) + '\n')
}
async function main() {
  const { createServer } = await import(require('node:url').pathToFileURL(req.resolve('vite')).href)
  const server = await createServer({
    configFile: root + '/vite.browser.config.ts',
    cacheDir: root + '/node_modules/.vite/renderer-lifecycle',
    server: { host: '127.0.0.1', port: Number(process.env.QA_TEST_PORT || 5181), strictPort: true },
    logLevel: 'error'
  })
  await server.listen()
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
    page.setDefaultTimeout(45000)
    const errors = {}
    page.on('pageerror', (e) => {
      let key = String(e).slice(0, 80)
      errors[key] = (errors[key] || 0) + 1
    })
    await page.route('**/*', (r) => {
      const url = new URL(r.request().url())
      return ['127.0.0.1', 'localhost'].includes(url.hostname) ||
        ['data:', 'blob:'].includes(url.protocol)
        ? r.continue()
        : r.abort()
    })
    await page.addInitScript(() => {
      window.listeners = new Set()
      window.replies = []
      window.taskReports = []
      let api
      Object.defineProperty(window, 'api', {
        configurable: true,
        get() {
          return api
        },
        set(value) {
          api = value
          api.onLocalAgentDesktopRequest = (f) => {
            window.listeners.add(f)
            return () => window.listeners.delete(f)
          }
          api.replyLocalAgentDesktop = (r) => window.replies.push(r)
          api.reportLocalAgentTask = (x) => window.taskReports.push(x)
          api.onExternalProjectChange = (f) => {
            window.reloadProject = f
            return () => {
              if (window.reloadProject === f) window.reloadProject = null
            }
          }
        }
      })
    })
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/', {
      waitUntil: 'domcontentloaded'
    })
    await page.locator('.node-palette').waitFor()
    await page.locator('.tl-canvas').first().waitFor()
    await page.evaluate(async () => {
      window.st = (await import('/src/stores/editor.ts')).useEditorStore
      window.sc = (await import('/src/stores/save-coordinator.ts')).useSaveCoordinator
      window.ap = (await import('/src/stores/app.ts')).useAppStore
      window.cf = (await import('/src/stores/chatFloating.ts')).useChatFloatingStore
      window.clean = () => {
        const ed = window.st.getState().editor
        ed.deleteShapes([...ed.getCurrentPageShapeIds()])
        ed.selectNone()
        ed.getContainer().focus()
        return ed
      }
      window.addNode = (id, nodeType, text, options = {}) => {
        const ed = window.st.getState().editor
        ed.createShape({
          type: 'node-card',
          id,
          x: 200,
          y: 200,
          props: { nodeType, text, title: nodeType, ...options.props },
          meta: options.meta || {}
        })
        ed.select(id)
        ed.getContainer().focus()
      }
    })
    await page.waitForFunction(
      () => window.st.getState().editor !== null && !!window.sc.getState().deps
    )
    await page.evaluate(() => {
      window.clean()
      window.addNode('shape:running', 'video', 'video', {
        props: { exec: 'running' },
        meta: {
          videoTaskId: 'job-test',
          nodeRun: { status: 'running', runId: 'R0', startedAt: 1000, inputs: {} }
        }
      })
    })
    await page.keyboard.press('Control+d')
    const dup = await page.evaluate(() =>
      window.st
        .getState()
        .editor.getCurrentPageShapes()
        .map((s) => ({
          original: s.id === 'shape:running',
          status: s.props.exec,
          run: s.meta.nodeRun?.runId,
          task: s.meta.videoTaskId
        }))
    )
    note('B01-duplicate-running-node', dup)
    assert.equal(dup.length, 2)
    assert.deepEqual(
      dup.filter((x) => !x.original).map((x) => [x.status, x.task, x.run]),
      [['idle', undefined, undefined]]
    )
    for (const zoom of [0.25, 0.5, 1, 2]) {
      await page.evaluate((zoom) => {
        const ed = window.clean()
        window.addNode('shape:zoom', 'text', 'abc')
        ed.setCamera({ x: 0, y: 0, z: zoom })
      }, zoom)
      await page.keyboard.press('Control+c')
      await page.keyboard.press('Control+v')
      const paste = await page.evaluate(() => {
        const ed = window.st.getState().editor,
          s = ed.getCurrentPageShapes().find((s) => s.id !== 'shape:zoom'),
          p = ed.getShapePageBounds(s).center,
          c = ed.getViewportPageBounds().center,
          z = ed.getZoomLevel()
        return {
          beforeUndo: ed.getCurrentPageShapes().length,
          w: s.props.w,
          h: s.props.h,
          z,
          offsetScreenPx: { x: Math.round((p.x - c.x) * z), y: Math.round((p.y - c.y) * z) }
        }
      })
      await page.evaluate(() => window.st.getState().editor.undo() && true)
      paste.afterUndo = await page.evaluate(
        () => window.st.getState().editor.getCurrentPageShapes().length
      )
      note('B02-paste-zoom-and-undo', paste)
      assert.equal(paste.z, zoom)
      assert.equal(paste.afterUndo, 1)
      assert.ok(Math.abs(paste.offsetScreenPx.x) <= 1 && Math.abs(paste.offsetScreenPx.y) <= 1)
    }
    const sourceImage = await page.evaluate(async () => {
      const editor = window.clean()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 2
      const context = canvas.getContext('2d')
      context.fillStyle = '#c04020'
      context.fillRect(0, 0, 2, 2)
      const path = canvas.toDataURL('image/png')
      editor.createShape({
        id: 'shape:cross-project-image', type: 'node-card', x: 240, y: 240,
        props: { nodeType: 'image', title: '原图', mediaId: 'source-image', mediaPath: path, mediaMime: 'image/png' }
      })
      editor.select('shape:cross-project-image')
      return path
    })
    await page.keyboard.press('Control+c')
    const targetProject = await page.evaluate(async () => {
      const result = await window.api.createProject({ name: 'clipboard-target' })
      window.ap.getState().openProject(result.data)
      return result.data.id
    })
    await page.waitForFunction(() => window.st.getState().editor?.getCurrentPageShapes().length === 0)
    await page.keyboard.press('Control+v')
    await page.waitForFunction(() => window.st.getState().editor?.getCurrentPageShapes().some((s) => s.props.title === '原图'))
    const copiedImage = await page.evaluate(async (projectId) => {
      const shape = window.st.getState().editor.getCurrentPageShapes().find((s) => s.props.title === '原图')
      const media = await window.api.listMedia(projectId)
      return { id: shape.props.mediaId, path: shape.props.mediaPath, saved: media.data.some((asset) => asset.id === shape.props.mediaId) }
    }, targetProject)
    assert.notEqual(copiedImage.id, 'source-image')
    assert.equal(copiedImage.path, sourceImage)
    assert.equal(copiedImage.saved, true)
    await page.evaluate(async () =>
      window.ap.getState().openProject((await window.api.listProjects()).data.find((p) => p.id === 'demo')))
    await page.waitForFunction(() => window.st.getState().editor && window.ap.getState().currentProject?.id === 'demo')
    await page.evaluate(() => {
      const ed = window.clean()
      const session = (id) => ({
        id,
        title: id,
        messages: [{ role: 'user', content: 'question-' + id }],
        createdAt: 1,
        updatedAt: 1
      })
      const a = session('chatA'),
        b = session('chatB')
      const text = JSON.stringify({
        messages: a.messages,
        conversations: [a, b],
        activeConversationId: a.id,
        modelKey: ''
      })
      window.addNode('shape:chat', 'chat', text)
      ed.selectNone()
      window.cf.getState().open('shape:chat')
    })
    await page.locator('.chat-float').waitFor()
    await page.locator('.chat-float [aria-label="编辑"]').first().click({ force: true })
    const edit = page.locator('.chat-float-edit textarea')
    await edit.fill('draft-for-chatA')
    await page.getByRole('button', { name: '切换历史对话', exact: true }).click()
    await page.locator('.chat-float-history-item').filter({ hasText: 'chatB' }).click()
    const chat = await page.evaluate(() => ({
      active: document.querySelector('.chat-float-title-text')?.innerText,
      carriedDraft: document.querySelector('.chat-float-edit textarea')?.value
    }))
    note('B03-chat-switch-edit', chat)
    assert.equal(chat.active, 'chatB')
    assert.equal(chat.carriedDraft, undefined)
    await page.evaluate(() => {
      window.cf.getState().close()
      window.clean()
      window.addNode('shape:test', 'text', 'before')
    })
    await page.waitForFunction(
      () => window.sc.getState().phase === 'saved' && !window.sc.getState().inFlight
    )
    await page.evaluate(() => {
      window.saves = []
      const original = window.api.saveProject
      window.api.saveProject = async (input) => {
        window.saves.push(input.tldrawSnapshot.store['shape:test']?.props.text)
        if (window.saves.length === 1) await new Promise((r) => (window.unblock = r))
        return original(input)
      }
      window.st.getState().editor.updateShape({
        id: 'shape:test',
        type: 'node-card',
        props: { text: 'early' }
      })
    })
    await page.waitForFunction(() => window.saves.length === 1)
    await page.evaluate(
      () =>
        window.st
          .getState()
          .editor.updateShape({ id: 'shape:test', type: 'node-card', props: { text: 'latest' } }) &&
        true
    )
    await page.getByRole('button', { name: '回到主页', exact: true }).click()
    assert.ok(await page.evaluate(() => !!window.st.getState().editor))
    await page.evaluate(() => window.unblock())
    await page.waitForFunction(() => !window.st.getState().editor && !window.sc.getState().inFlight)
    const exit = await page.evaluate(async () => {
      const state = window.sc.getState()
      const data = (await window.api.openProject('demo')).data
      return {
        saved: window.saves,
        savedValue: data.tldrawSnapshot.store['shape:test']?.props.text,
        actualLatest: 'latest',
        phase: state.phase,
        persisted: state.persistedVersion,
        dirty: state.dirtyVersion
      }
    })
    note('B04-navigation-inflight', exit)
    assert.equal(exit.savedValue, 'latest')
    // Re-mount with a loopback mock desktop event adapter and the real content-level renderer.
    await page.evaluate(async () => {
      window.replies = []
      window.taskReports = []
      window.dispatchDesktop = (action, request = {}) => {
        const id = crypto.randomUUID()
        for (const f of window.listeners)
          f({ action, requestId: id, projectId: 'demo', expiresAt: Date.now() + 25000, ...request })
        return window.replies.find((x) => x.requestId === id)
      }
      window.exe = await import('/src/engine/executor.ts')
      window.queue = await import('/src/engine/resource-queue.ts')
      window.eng = (await import('/src/engine/store.ts')).useEngineStore
      window.gw = (await import('/src/stores/gateway.ts')).useGatewayStore
      window.providers = (await window.api.gateway.listProviders()).data
      window.gw.setState({ providers: window.providers })
      window.ap
        .getState()
        .openProject((await window.api.listProjects()).data.find((p) => p.id === 'demo'))
    })
    await page.locator('.node-palette').waitFor()
    await page.waitForFunction(() => window.st.getState().editor && window.listeners.size)
    await page.waitForFunction(
      () => window.sc.getState().phase === 'saved' && !window.sc.getState().inFlight
    )
    const repeatedFlush = await page.evaluate(async () => {
      const v0 = window.dispatchDesktop('read-graph')
      const rounds = [v0.graphVersion]
      const sample = []
      for (let i = 0; i < 10; i++) {
        const requestId = crypto.randomUUID()
        for (const f of window.listeners)
          f({ action: 'flush', requestId, projectId: 'demo', expiresAt: Date.now() + 20000 })
        for (let j = 0; j < 50 && !window.replies.find((x) => x.requestId === requestId); j++)
          await new Promise((r) => setTimeout(r, 5))
        const r = window.replies.find((x) => x.requestId === requestId)
        rounds.push(r?.graphVersion)
        const current = window.dispatchDesktop('read-graph')
        sample.push({ dirty: current.result.unsaved, ok: r?.ok })
      }
      return { initialUnsaved: v0.result.unsaved, rounds, sample }
    })
    note('B14-clean-flush', repeatedFlush)
    assert.equal(new Set(repeatedFlush.rounds).size, 1)
    assert.ok(repeatedFlush.sample.every((x) => x.ok && !x.dirty))

    const resume = await page.evaluate(async () => {
      const id = crypto.randomUUID(),
        req = {
          action: 'resume-composite-canvas',
          requestId: id,
          projectId: 'demo',
          nodeId: 'shape:missing',
          compositeResumeRunId: 'test-run',
          expiresAt: Date.now() + 15000
        }
      for (const f of window.listeners) f(req)
      for (let i = 0; i < 80 && !window.replies.find((x) => x.requestId === id); i++)
        await new Promise((r) => setTimeout(r, 10))
      return {
        listeners: window.listeners.size,
        replies: window.replies.filter((x) => x.requestId === id).map((x) => [x.ok, x.errorCode])
      }
    })
    note('B15-resume-exactly-once', resume)
    assert.equal(resume.listeners, 2)
    assert.deepEqual(resume.replies, [[false, 'COMPOSITE_RESUME_SKIPPED']])
    const reload = await page.evaluate(async () => {
      const ed = window.clean()
      for (const n of ['localDelete', 'remoteDelete', 'edit', 'stay'])
        window.addNode('shape:' + n, 'text', n)
      const { ensureCanvasSaved } = await import('/src/canvas/flow-asset-actions.ts')
      await ensureCanvasSaved('demo')
      const remote = structuredClone(ed.store.getStoreSnapshot())
      delete remote.store['shape:remoteDelete']
      remote.store['shape:stay'].props.text = 'remote'
      const saved = await window.api.saveProject({
        id: 'demo',
        tldrawSnapshot: remote,
        expectedGraphVersion: window.sc.getState().deps.getGraphVersion()
      })
      const orig = window.api.openProject
      let release
      window.api.openProject = async (id) => {
        const result = await orig(id)
        await new Promise((r) => (release = r))
        return result
      }
      window.reloadProject({ projectId: 'demo' })
      for (let i = 0; i < 20 && !release; i++) await new Promise((r) => setTimeout(r, 5))
      ed.deleteShapes(['shape:localDelete'])
      ed.updateShape({ id: 'shape:edit', type: 'node-card', props: { text: 'local' } })
      window.addNode('shape:fresh', 'text', 'new while reading')
      window.api.openProject = orig
      release()
      for (let i = 0; i < 120 && ed.getShape('shape:stay')?.props.text !== 'remote'; i++)
        await new Promise((r) => setTimeout(r, 10))
      await ensureCanvasSaved('demo')
      const disk = (await orig('demo')).data.tldrawSnapshot.store
      return {
        version: saved.data.graphVersion,
        remaining: ed
          .getCurrentPageShapes()
          .map((s) => s.props.text)
          .sort(),
        saved: Object.values(disk)
          .filter((s) => s.type === 'node-card')
          .map((s) => s.props.text)
          .sort()
      }
    })
    note('B16-delayed-disk-merge', reload)
    assert.deepEqual(reload.remaining, ['local', 'new while reading', 'remote'])
    assert.deepEqual(reload.saved, reload.remaining)
    const pair = await page.evaluate(async () => {
      const ed = window.clean()
      window.addNode('shape:up', 'text', 'up')
      window.addNode('shape:down', 'chat', '')
      ed.updateShape({ id: 'shape:down', type: 'node-card', x: 790 })
      const { createEdge } = await import('/src/canvas/graph.ts')
      const made = createEdge(
        ed,
        { shapeId: 'shape:up', portId: 'out-text' },
        { shapeId: 'shape:down', portId: 'in-text' }
      )
      ed.select('shape:up', 'shape:down')
      ed.getContainer().focus()
      return made
    })
    assert.equal(pair, true)
    await page.keyboard.press('Control+d')
    const pairResult = await page.evaluate(async () => {
      const ed = window.st.getState().editor
      const { deriveGraph } = await import('/src/canvas/graph.ts')
      const cloned = deriveGraph(ed)
      const copy = cloned.edges.find((e) => e.from.nodeId !== 'shape:up')
      if (!copy) return { cloned: cloned.edges.length }
      ed.deleteShapes([copy.from.nodeId])
      const arrows = ed.getCurrentPageShapes().filter((s) => s.type === 'arrow').length
      return {
        cloned: cloned.edges.length,
        newIds: copy.to.nodeId !== 'shape:down',
        afterDelete: deriveGraph(ed).edges.length,
        arrows
      }
    })
    note('B17-connected-duplicate-delete', pairResult)
    assert.deepEqual(pairResult, { cloned: 2, newIds: true, afterDelete: 1, arrows: 1 })
    await page.evaluate(async () => {
      const ed = window.clean()
      window.addNode('shape:delete', 'image-gen', 'remove-before-start')
      window.calls = []
      window.api.gateway.imageGenerate = async (input) => {
        window.calls.push({
          prompt: input.prompt,
          exists: !!ed.getShape(input.diagnostics?.nodeId)
        })
        return { ok: false, error: { message: 'fake-provider-no-charge', code: 'MOCK' } }
      }
      window.queue.setResourceLimit('provider', 1)
      window.unlock = await window.queue.acquireNodeResource({
        nodeId: 'occupied',
        projectId: 'demo',
        resource: 'provider',
        label: 'control',
        cancel: () => {}
      })
      window.deletedRun = window.exe.runNodeManually(ed, 'demo', window.providers, 'shape:delete')
    })
    await page.waitForFunction(() =>
      window.queue.useResourceQueue.getState().tasks.some((t) => t.status === 'queued')
    )
    await page.keyboard.press('Delete')
    await page.waitForFunction(() => !window.st.getState().editor.getShape('shape:delete'))
    const del = await page.evaluate(async () => {
      const queuedAfterDelete = window.queue.useResourceQueue
        .getState()
        .tasks.filter((t) => t.status === 'queued').length
      window.unlock()
      const result = await window.deletedRun
      return { queuedAfterDelete, result, calls: window.calls }
    })
    note('B05-delete-still-queued-control', del)
    assert.equal(del.queuedAfterDelete, 0)
    assert.equal(del.calls.length, 0)
    await page.evaluate(() => {
      const ed = window.clean()
      window.addNode('shape:wait', 'image-gen', 'remove-while-resolving')
      window.calls = []
      window.queue.setResourceLimit('provider', 2)
      window.realResolve = window.api.models.resolveBinding
      window.api.models.resolveBinding = async (arg) => {
        await new Promise((r) => (window.resolveModel = r))
        return window.realResolve(arg)
      }
      window.deleting = window.exe.runNodeManually(ed, 'demo', window.providers, 'shape:wait')
    })
    await page.waitForFunction(() => window.resolveModel)
    await page.keyboard.press('Delete')
    await page.waitForFunction(() => !window.st.getState().editor.getShape('shape:wait'))
    const during = await page.evaluate(async () => {
      window.st.getState().editor.undo()
      const restored = window.st.getState().editor.getShape('shape:wait')
      window.resolveModel()
      window.api.models.resolveBinding = window.realResolve
      const result = await window.deleting
      return {
        result,
        calls: window.calls,
        restored: Boolean(restored),
        lateWrite: restored !== window.st.getState().editor.getShape('shape:wait')
      }
    })
    note('B06-delete-after-admission', during)
    assert.equal(during.calls.length, 0)
    assert.ok(during.restored && !during.lateWrite)
    await page.evaluate(async () => {
      window.clean()
      window.addNode('shape:ext', 'image-gen', 'external-A')
      window.addNode('shape:gui', 'image-gen', 'GUI-B')
      window.calls = []
      window.delayed = {}
      window.api.gateway.imageGenerate = async (x) => {
        window.calls.push(x.prompt)
        await new Promise((r) => (window.delayed[x.prompt] = r))
        return { ok: false, error: { code: 'MOCK', message: 'fake-provider-no-charge' } }
      }
      window.gw.setState({ providers: window.providers })
      const version = window.dispatchDesktop('read-graph').graphVersion
      window.r = window.dispatchDesktop('execute-nodes', {
        mode: 'single',
        taskId: 'ext-A',
        nodeIds: ['shape:ext'],
        expectedGraphVersion: version
      })
    })
    assert.ok(await page.evaluate(() => window.r?.ok))
    await page.waitForFunction(() => window.delayed['external-A'])
    await page.evaluate(() => {
      window.guiRun = window.exe.runWorkflowForNodes(
        window.st.getState().editor,
        'demo',
        window.providers,
        ['shape:gui']
      )
    })
    await page.waitForFunction(() => window.delayed['GUI-B'])
    const canceled = await page.evaluate(async () => {
      const before = window.eng.getState().phase
      const reply = window.dispatchDesktop('cancel-run', { taskId: 'ext-A' })
      const after = window.eng.getState().phase
      window.delayed['GUI-B']()
      const b = await window.guiRun
      const stillActive = window.queue.hasNodeTask('demo', 'shape:ext')
      const extStatusAtCancel = window.st.getState().editor.getShape('shape:ext').props.exec
      window.delayed['external-A']()
      return {
        before,
        reply: reply?.ok,
        after,
        b,
        stillActive,
        extStatusAtCancel,
        calls: window.calls
      }
    })
    await page.waitForFunction(() =>
      window.taskReports.find((r) => r.taskId === 'ext-A' && r.status !== 'running')
    )
    canceled.report = await page.evaluate(() => {
      const a = window.st.getState().editor.getShape('shape:ext')
      return {
        engineExec: a.props.exec,
        guiExec: window.st.getState().editor.getShape('shape:gui').props.exec,
        external: window.taskReports.filter((r) => r.taskId === 'ext-A').map((r) => r.status)
      }
    })
    note('B07-cancel-targeted-run', canceled)
    assert.equal(canceled.after, 'running')
    assert.notEqual(canceled.b, 'cancelled')
    assert.equal(canceled.report.guiExec, 'failed')
    assert.equal(canceled.report.engineExec, 'cancelled')
    assert.deepEqual(canceled.report.external, ['running', 'cancelled'])
    await page.evaluate(() => {
      const ed = window.clean()
      window.addNode('shape:old', 'image-gen', 'project-A-running')
      window.oldGuiRun = window.exe.runWorkflowForNodes(ed, 'demo', window.providers, ['shape:old'])
    })
    await page.waitForFunction(() => window.delayed['project-A-running'])
    await page.getByRole('button', { name: '回到主页', exact: true }).click()
    const other = await page.evaluate(async () => {
      const stillHere = {
        phase: window.eng.getState().phase,
        oldBusy: window.queue.hasNodeTask('demo', 'shape:old'),
        lastMainReport: window.taskReports.at(-1),
        editorMounted: !!window.st.getState().editor
      }
      window.delayed['project-A-running']()
      stillHere.oldStatus = await window.oldGuiRun
      return stillHere
    })
    assert.equal(other.phase, 'running')
    assert.ok(other.oldBusy && other.editorMounted)
    assert.equal(other.lastMainReport.status, 'running')
    await page.getByRole('button', { name: '回到主页', exact: true }).click()
    await page.waitForFunction(() => !window.st.getState().editor)
    await page.evaluate(async () => {
      const result = await window.api.createProject({ name: 'project-B' })
      window.ap.getState().openProject(result.data)
    })
    await page.locator('.node-palette').waitFor()
    await page.waitForFunction(
      () => window.st.getState().editor && window.ap.getState().currentProject?.id !== 'demo'
    )
    other.projectB = await page.evaluate(() => ({
      phase: window.eng.getState().phase,
      active: window.ap.getState().currentProject?.name,
      reportForB: window.taskReports.at(-1)?.status,
      label: document.querySelector('.engine-progress')?.innerText,
      oldActive: window.queue.hasNodeTask('demo', 'shape:old')
    }))
    other.terminal = await page.evaluate(async () => {
      const old = await window.oldGuiRun
      return { oldStatus: old, inheritedErrors: window.eng.getState().errors.map((r) => r.nodeId) }
    })
    note('B08-cross-project-ownership', other)
    assert.equal(other.projectB.phase, 'idle')
    assert.deepEqual(other.terminal.inheritedErrors, [])

    await page.evaluate(() => {
      window.clean()
      window.backgroundB = window.ap.getState().currentProject.id
      window.backgroundCalls = []
      window.backgroundRelease = {}
      window.api.gateway.imageGenerate = async (input) => {
        window.backgroundCalls.push(input.projectId)
        await new Promise((resolve) => { window.backgroundRelease[input.projectId] = resolve })
        return { ok: true, data: { id: `img-${input.projectId}`, mime: 'image/png',
          path: `projects/${input.projectId}/media/result.png`, name: 'result.png' } }
      }
      window.addNode('shape:bg-b', 'image-gen', 'BG B')
      window.bgB = window.exe.runNodeManually(window.st.getState().editor, window.backgroundB,
        window.providers, 'shape:bg-b')
    })
    await page.waitForFunction(() => window.backgroundRelease[window.backgroundB])
    const projectTrigger = page.getByRole('button', { name: '项目', exact: true })
    await projectTrigger.hover()
    const projectChooser = page.getByRole('region', { name: '切换项目' })
    await projectChooser.waitFor()
    const triggerPosition = await projectTrigger.boundingBox()
    const uploadPosition = await page.getByRole('button', { name: '上传本地文件', exact: true }).boundingBox()
    const chooserPosition = await projectChooser.boundingBox()
    assert.ok(triggerPosition.x < uploadPosition.x && chooserPosition.x < triggerPosition.x)
    await projectChooser.getByRole('textbox').fill('浏览器')
    assert.equal(await projectChooser.getByRole('button', { name: 'project-B', exact: true }).count(), 0)
    await projectChooser.getByRole('button', { name: '浏览器演示项目', exact: true }).click()
    await page.waitForFunction(() => window.ap.getState().currentProject?.id === 'demo' &&
      window.sc.getState().deps?.projectId === 'demo' && window.st.getState().editor)
    await page.evaluate(() => {
      window.addNode('shape:bg-a', 'image-gen', 'BG A')
      window.bgA = window.exe.runNodeManually(window.st.getState().editor, 'demo', window.providers, 'shape:bg-a')
    })
    await page.waitForFunction(() => window.backgroundRelease.demo)
    await page.getByRole('button', { name: '回到主页', exact: true }).click()
    await page.waitForFunction(() => !window.st.getState().editor)
    const backgroundResult = await page.evaluate(async () => {
      window.backgroundRelease[window.backgroundB]()
      window.backgroundRelease.demo()
      const runs = await Promise.all([window.bgA, window.bgB])
      const inspect = async (projectId, nodeId) => {
        const file = (await window.api.openProject(projectId)).data
        const records = Object.values(file.tldrawSnapshot.store)
        const node = records.find((record) => record.id === nodeId)
        return { projectId, status: node?.meta.nodeRun?.status,
          asset: records.find((record) => record.meta?.artifactProducerId === nodeId)?.props.mediaId }
      }
      const saved = await Promise.all([inspect('demo', 'shape:bg-a'), inspect(window.backgroundB, 'shape:bg-b')])
      window.ap.getState().openProject((await window.api.openProject(window.backgroundB)).data.meta)
      return { results: runs.map((run) => run.status), saved, calls: window.backgroundCalls }
    })
    note('B21-image-runs-survive-switch-and-home', backgroundResult)
    assert.deepEqual(backgroundResult.results, ['done', 'done'])
    assert.deepEqual(backgroundResult.saved.map(({ status, asset }) => [status, asset]),
      backgroundResult.saved.map(({ projectId }) => ['success', `img-${projectId}`]))
    assert.equal(new Set(backgroundResult.calls).size, 2)
    assert.equal(backgroundResult.calls.length, 2)
    await page.waitForFunction(() => window.sc.getState().deps?.projectId === window.backgroundB &&
      window.st.getState().editor?.getShape('shape:bg-b')?.meta.nodeRun?.status === 'success')

    await page.evaluate(async () => {
      window.queue.setResourceLimit('provider', 1)
      window.holdImageQueue = await window.queue.acquireNodeResource({ projectId: 'queue-fixture',
        nodeId: 'hold', resource: 'provider', label: 'control', cancel: () => undefined })
      window.canLeaveImage = (await import('/src/engine/background-image-runs.ts')).canLeaveImageTask
      window.addNode('shape:bg-queued', 'image-gen', 'BG queued')
      delete window.backgroundRelease[window.backgroundB]
      window.queuedImage = window.exe.runNodeManually(window.st.getState().editor, window.backgroundB,
        window.providers, 'shape:bg-queued')
    })
    await page.waitForFunction(() => window.canLeaveImage(window.backgroundB, 'shape:bg-queued') &&
      window.queue.useResourceQueue.getState().tasks.some((t) => t.ownerNodeId === 'shape:bg-queued' && t.status === 'queued'))
    await projectTrigger.click()
    await projectChooser.getByRole('button', { name: '浏览器演示项目', exact: true }).click()
    await page.waitForFunction(() => window.sc.getState().deps?.projectId === 'demo')
    await page.evaluate(() => window.holdImageQueue())
    await page.waitForFunction(() => window.backgroundRelease[window.backgroundB])
    await projectTrigger.click()
    await projectChooser.getByRole('button', { name: 'project-B', exact: true }).click()
    await page.waitForFunction(() => window.sc.getState().deps?.projectId === window.backgroundB &&
      window.st.getState().editor?.getShape('shape:bg-queued'))
    const queued = await page.evaluate(async () => {
      window.addNode('shape:bg-unrelated-edit', 'text', 'editing while a background task runs')
      window.backgroundRelease[window.backgroundB]()
      const result = await window.queuedImage
      const file = (await window.api.openProject(window.backgroundB)).data
      return { result: result.status, saved: file.tldrawSnapshot.store['shape:bg-queued'].meta.nodeRun?.status,
        keptEdit: Boolean(file.tldrawSnapshot.store['shape:bg-unrelated-edit']) }
    })
    note('B22-queued-image-switch-and-reopen', queued)
    assert.deepEqual(queued, { result: 'done', saved: 'success', keptEdit: true })
    for (const [width, height] of [[1440, 900], [1366, 768], [1024, 650]]) {
      await page.setViewportSize({ width, height })
      await projectTrigger.focus()
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '按名称筛选项目')
      const bounds = await projectChooser.boundingBox()
      assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width && bounds.y + bounds.height <= height)
      await page.keyboard.press('Escape')
      await projectChooser.waitFor({ state: 'hidden' })
      assert.equal(await projectTrigger.evaluate((trigger) => trigger === document.activeElement), true)
    }
    const accepted = await page.evaluate(() => {
      window.addNode('shape:bg-external', 'image-gen', 'external background stop')
      delete window.backgroundRelease[window.backgroundB]
      return window.dispatchDesktop('execute-nodes', {
        projectId: window.backgroundB, taskId: 'bg-external', mode: 'single', nodeIds: ['shape:bg-external'],
        expectedGraphVersion: window.sc.getState().deps.getGraphVersion()
      })?.ok
    })
    assert.equal(accepted, true)
    await page.waitForFunction(() => window.backgroundRelease[window.backgroundB])
    await page.evaluate(() => {
      window.dispatchDesktop('close-project', { projectId: window.backgroundB })
    })
    await page.waitForFunction(() => window.ap.getState().view === 'home' && !window.st.getState().editor)
    assert.equal(await page.evaluate(() => window.dispatchDesktop('cancel-run', {
      projectId: window.backgroundB, taskId: 'bg-external'
    })?.ok), true)
    await page.evaluate(() => window.backgroundRelease[window.backgroundB]())
    await page.waitForFunction(() => window.taskReports.some((report) => report.taskId === 'bg-external' && report.status === 'cancelled'))
    const external = await page.evaluate(async () => {
      const file = (await window.api.openProject(window.backgroundB)).data
      window.ap.getState().openProject(file.meta)
      return { saved: file.tldrawSnapshot.store['shape:bg-external'].meta.nodeRun?.status }
    })
    note('B23-desktop-task-cancel-while-closed', external)
    assert.deepEqual(external, { saved: 'cancelled' })
    await page.waitForFunction(() => window.sc.getState().deps?.projectId === window.backgroundB && window.st.getState().editor)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.evaluate(async () => {
      const editor = window.clean()
      editor.setCamera({ x: 0, y: 0, z: 1 })
      const image = document.createElement('canvas')
      image.width = 300
      image.height = 160
      const paint = image.getContext('2d')
      paint.fillStyle = '#fff'
      paint.fillRect(0, 0, 300, 160)
      const bytes = Uint8Array.from(atob(image.toDataURL().split(',')[1]), (byte) => byte.charCodeAt(0))
      const media = await window.api.importMediaBuffer({ projectId: window.backgroundB,
        mime: 'image/png', name: 'white-qa.png', data: bytes })
      for (const [id, selector] of [['shape:cover-left', '.node-palette'], ['shape:cover-utility', '.palette-utility']]) {
        const bounds = document.querySelector(selector).getBoundingClientRect()
        const isUtility = selector === '.palette-utility'
        const point = editor.screenToPage({ x: bounds.left + (isUtility ? 60 : 8),
          y: bounds.top + (isUtility ? -115 : 8) })
        editor.createShape({ id, type: 'node-card', x: point.x, y: point.y, opacity: 0,
          props: { nodeType: 'image', w: 340, h: 300,
            mediaId: media.data.id, mediaPath: media.data.path, mediaMime: media.data.mime } })
      }
    })
    const covers = (selector) => page.locator(`${selector}[data-dock-covering-node]`)
    const black = 'rgb(13, 13, 13)'
    assert.equal(await covers('.node-palette').count(), 0)
    assert.equal(await covers('.palette-utility').count(), 0)
    await page.locator('.node-palette .palette-category-item').first().hover()
    await page.locator('.palette-node-flyout').waitFor()
    assert.equal(await covers('.palette-node-flyout').count(), 0)
    await page.evaluate(() => window.st.getState().editor.updateShapes([
      { id: 'shape:cover-left', type: 'node-card', opacity: 1 },
      { id: 'shape:cover-utility', type: 'node-card', opacity: 1 }
    ]))
    for (const selector of ['.node-palette', '.palette-node-flyout', '.palette-utility']) {
      const menu = covers(selector)
      await menu.waitFor()
      const style = await menu.evaluate((element) => {
        const backdrop = getComputedStyle(element, '::before')
        return { base: backdrop.backgroundColor, border: backdrop.borderTopWidth,
          left: parseFloat(backdrop.left), right: parseFloat(backdrop.right) }
      })
      assert.equal(style.base, black)
      assert.equal(style.border, '0px')
      assert.ok(style.left <= -8 && style.right <= -12)
    }
    const treatment = await covers('.palette-utility').evaluate((menu) => {
      const upload = menu.querySelector('button[aria-label="上传本地文件"]')
      const box = upload.getBoundingClientRect()
      return { canClick: upload.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) }
    })
    assert.deepEqual(treatment, { canClick: true })
    if (process.env.DOCK_OVERLAP_SCREENSHOT) {
      await page.getByText('已取消', { exact: true }).waitFor({ state: 'hidden' })
      await page.screenshot({ path: process.env.DOCK_OVERLAP_SCREENSHOT })
    }
    await page.evaluate(() => window.st.getState().editor.setCamera({ x: 1200, y: 0, z: 1 }))
    for (const selector of ['.node-palette', '.palette-node-flyout', '.palette-utility'])
      await covers(selector).waitFor({ state: 'hidden' })
    await page.mouse.move(650, 100)
    note('B24-dock-menu-backgrounds', { ...treatment, base: black, padded: true, borderless: true, overlapOnly: true })
    if (process.argv.includes('--project-switch-only')) {
      const stale = await page.evaluate(async () => {
        const event = window.reloadProject
        const origin = window.ap.getState().currentProject.id
        const opened = [], open = window.api.openProject
        window.api.openProject = (...args) => { opened.push(args[0]); return open(...args) }
        try {
          window.ap.getState().setHome()
          event({ projectId: origin, graphVersion: 999 })
          await Promise.resolve()
          return { view: window.ap.getState().view, opened }
        } finally { window.api.openProject = open }
      })
      note('B25-late-change-does-not-reopen-project', stale)
      assert.deepEqual(stale, { view: 'home', opened: [] })
      assert.deepEqual(errors, {}, '项目切换期间不应出现未捕获异常')
      return
    }

    // Give both projects distinct assets and snapshots; late responses cannot become current.
    await page.evaluate(async () => {
      window.historyStore = (await import('/src/stores/history-snapshots.ts')).useHistorySnapshots
      window.mediaStore = (await import('/src/stores/media.ts')).useMediaStore
      const ed = window.clean()
      window.addNode('shape:currentB', 'text', 'current B')
      window.bCopy = ed.store.getStoreSnapshot()
      window.clean()
      window.addNode('shape:foreignA', 'text', 'past A only')
      window.aCopy = ed.store.getStoreSnapshot()
      ed.store.loadStoreSnapshot(window.bCopy)
      const snap = (s, id) => ({ id, label: id, timestamp: 100000, nodeCount: 1, snapshot: s })
      window.api.workspace.listSnapshots = async (p) => {
        if (p === 'demo') {
          await new Promise((r) => (window.returnHistory = r))
          return { ok: true, data: [snap(window.aCopy, 'version-A')] }
        }
        return { ok: true, data: [snap(window.bCopy, 'version-B')] }
      }
      window.api.workspace.saveSnapshot = async (x) => ({
        ok: true,
        data: snap(x.snapshot, 'checkpoint-B')
      })
      window.olderHistory = window.historyStore.getState().load('demo')
    })
    await page.getByRole('button', { name: '打开历史记录', exact: true }).click()
    await page.locator('[title="version-B"]').waitFor()
    await page.evaluate(async () => {
      window.returnHistory?.()
      await window.olderHistory
    })
    assert.equal(await page.locator('[title="version-A"]').count(), 0)
    await page.locator('[aria-label="回溯到此版本"]').click()
    await page.getByRole('button', { name: '备份并恢复', exact: true }).click()
    await page.waitForFunction(() => !!window.st.getState().editor.getShape('shape:currentB'))
    assert.ok(await page.evaluate(() => !window.st.getState().editor.getShape('shape:foreignA')))
    note(
      'B12-restore-foreign-history',
      await page.evaluate(() => ({
        current: window.ap.getState().currentProject?.name,
        visibleHistory: window.historyStore.getState().snapshots.map((s) => s.label),
        currentCanvas: window.st
          .getState()
          .editor.getCurrentPageShapes()
          .map((s) => s.props.text)
      }))
    )
    await page.evaluate(() => {
      window.mediaDeleteCalls = []
      window.api.deleteMedia = async (...x) => {
        window.mediaDeleteCalls.push(x)
        return { ok: true, data: true }
      }
      window.api.listMedia = async (p) => {
        if (p === 'demo') await new Promise((r) => (window.returnAssets = r))
        const name = p === 'demo' ? 'A-file' : 'B-file'
        return {
          ok: true,
          data: [
            {
              id: name,
              projectId: p,
              kind: 'file',
              name,
              path: 'projects/' + p + '/media/a.txt',
              mime: 'text/plain',
              size: 1,
              createdAt: Date.now()
            }
          ]
        }
      }
      window.olderAssets = window.mediaStore.getState().refresh('demo')
    })
    await page.getByRole('button', { name: '打开资产管理', exact: true }).click()
    await page.locator('[title="B-file"]').waitFor()
    await page.evaluate(async () => {
      window.returnAssets?.()
      await window.olderAssets
    })
    assert.equal(await page.locator('[title="A-file"]').count(), 0)
    await page.locator('.asset-card').hover()
    await page.locator('.asset-delete').click()
    await page.getByRole('button', { name: '删除', exact: true }).last().click()
    await page.waitForFunction(() => window.mediaDeleteCalls.length > 0)
    assert.ok(
      await page.evaluate(
        () =>
          window.mediaDeleteCalls.length === 1 &&
          window.mediaDeleteCalls[0][0] === 'B-file' &&
          window.mediaDeleteCalls[0][1] === window.ap.getState().currentProject.id
      )
    )
    note(
      'B13-delete-foreign-asset',
      await page.evaluate(() => ({
        current: window.ap.getState().currentProject?.name,
        deleteArgs: window.mediaDeleteCalls
      }))
    )

    // Park a synthetic recovery copy. Simulate a transient restore IPC error.
    await page.getByRole('button', { name: '回到主页', exact: true }).click()
    await page.waitForFunction(() => !window.st.getState().editor)
    await page.evaluate(async () => {
      window.openDemo = async () =>
        window.ap
          .getState()
          .openProject((await window.api.listProjects()).data.find((p) => p.id === 'demo'))
      window.discards = []
      window.api.discardRecoveryCopy = async (x) => {
        window.discards.push(x.id)
        return { ok: true, data: true }
      }
      window.api.restoreRecoveryCopy = async () => ({
        ok: false,
        error: { code: 'RECOVERY_RESTORE_FAILED', message: 'synthetic locked file' }
      })
      window.api.hasRecoveryCopy = async () => ({ ok: true, data: true })
      await window.openDemo()
    })
    await page.getByRole('button', { name: '使用恢复副本', exact: true }).click()
    await page.waitForFunction(
      () => !document.querySelector('[aria-label="检测到未保存副本"] button')?.disabled
    )
    assert.ok(
      await page.evaluate(() => window.discards.length === 0 && !window.st.getState().editor)
    )
    note(
      'B09-recovery-transient-failure',
      await page.evaluate(() => ({
        discards: window.discards,
        stillAsks: !!document.querySelector('[aria-label="检测到未保存副本"]')
      }))
    )
    await page.getByRole('button', { name: '保留磁盘版本', exact: true }).click()
    await page.waitForFunction(() => !!window.st.getState().editor)
    await page.evaluate(() => {
      window.clean()
      window.addNode('shape:protected', 'text', 'keep original')
      window.goodSnapshot = window.st.getState().editor.store.getStoreSnapshot()
    })
    await page.getByRole('button', { name: '回到主页', exact: true }).click()
    await page.waitForFunction(() => !window.st.getState().editor)
    await page.evaluate(async () => {
      window.api.hasRecoveryCopy = async () => ({ ok: true, data: false })
      window.realOpen = window.api.openProject
      window.bad = true
      window.api.openProject = async (id) => {
        const reply = await window.realOpen(id)
        return {
          ...reply,
          data: {
            ...reply.data,
            tldrawSnapshot: window.bad
              ? { schema: { schemaVersion: 0 }, store: {} }
              : window.goodSnapshot
          }
        }
      }
      window.afterPause = []
      window.api.saveProject = async (input) => {
        window.afterPause.push(
          input.tldrawSnapshot.store['shape:protected']?.props?.text ?? 'no node'
        )
        return { ok: true, data: { graphVersion: input.expectedGraphVersion + 1 } }
      }
      await window.openDemo()
    })
    await page.locator('.save-paused-banner').waitFor()
    const pause = await page.evaluate(async () => {
      const b = document.querySelector('.save-paused-banner').textContent
      const { ensureCanvasSaved } = await import('/src/canvas/flow-asset-actions.ts')
      let error = null
      try {
        await ensureCanvasSaved()
      } catch (e) {
        error = String(e)
      }
      return {
        banner: b,
        error,
        phase: window.sc.getState().phase,
        saveAttempts: window.afterPause
      }
    })
    note('B10-save-while-paused', pause)
    assert.equal(pause.phase, 'paused')
    assert.ok(pause.error)
    assert.deepEqual(pause.saveAttempts, [])
    await page.evaluate(() => {
      window.bad = false
      window.afterPause.length = 0
    })
    await page.locator('.save-paused-retry').click()
    await page.locator('.save-paused-banner').waitFor({ state: 'detached' })
    await page.waitForFunction(
      () => window.st.getState().editor.getShape('shape:protected')?.props.text === 'keep original'
    )
    const baseline = await page.evaluate(() => {
      const n = window.sc.getState().dirtyVersion
      window.st.getState().editor.updateShape({
        id: 'shape:protected',
        type: 'node-card',
        props: { text: 'fresh after retry' }
      })
      return n
    })
    await page.waitForFunction(
      () =>
        window.afterPause.includes('fresh after retry') && window.sc.getState().phase === 'saved'
    )
    assert.ok(
      await page.evaluate(
        () =>
          window.afterPause.includes('fresh after retry') && window.sc.getState().phase === 'saved'
      )
    )
    note('B11-after-retry-autosave', {
      baseline,
      ...(await page.evaluate(() => ({
        actual: window.st.getState().editor.getShape('shape:protected')?.props.text,
        phase: window.sc.getState().phase,
        dirty: window.sc.getState().dirtyVersion,
        saveAttempts: window.afterPause
      })))
    })

    note('B00-browser', { version: browser.version(), errors })
    assert.deepEqual(errors, {}, '页面不应出现未捕获异常')
  } finally {
    await browser.close()
    await server.close()
  }
}
main().catch((err) => {
  console.error(err)
  process.exit(1)
})
