// Isolated browser adapter, production tldraw canvas, GUI library and renderer executor.
// No external network / real keys / provider calls. Run alongside dev:browser.
const assert = require('node:assert/strict')
const { chromium } = require('playwright')

// --reopen-only independently verifies all 11 GUI insertions, persistence and zero calls on reload.
const reopenOnly = process.argv.includes('--reopen-only')
const storyOnly = process.argv.includes('--focus-story')
const origin = new URL(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5194').origin
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname))
async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: ['--disable-dev-shm-usage', '--disable-gpu', '--renderer-process-limit=2'],
    ...(process.env.CANVAS_QA_CHROMIUM ? { executablePath: process.env.CANVAS_QA_CHROMIUM } : {})
  })
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 950 } })
    page.setDefaultTimeout(120000)
    page.on('pageerror', (err) => console.warn('page error:', err.message))
    await page.route('**/*', (r) => {
      const url = new URL(r.request().url())
      return url.origin === origin || ['data:', 'blob:'].includes(url.protocol)
        ? r.continue()
        : r.abort()
    })
    await page.goto(origin, { waitUntil: 'domcontentloaded' })
    console.log('opened QA renderer')
    // The page owns the database adapter and isolated browser storage. No writes to a user project.
    async function setup() {
      const demo = page.getByRole('button', { name: '打开项目 浏览器演示项目', exact: true })
      await Promise.race([page.locator('.tl-canvas').first().waitFor(), demo.waitFor()])
      if (await demo.isVisible()) await demo.click()
      await page.waitForFunction(async () =>
        Boolean((await import('/src/stores/editor.ts')).useEditorStore.getState().editor)
      )
      return page.evaluate(async () => {
        const ed = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
        const p = (await import('/src/stores/app.ts')).useAppStore.getState().currentProject
        if (p?.id !== 'demo' || p.name !== '浏览器演示项目') throw Error('wrong QA workspace')
        const { deriveGraph } = await import('/src/canvas/graph.ts')
        const { runWorkflowForNodes, previewWorkflowInputs } =
          await import('/src/engine/executor.ts')
        const r = (window.officialQA = {
          ed,
          p,
          calls: [],
          derive: () => deriveGraph(ed),
          images: [],
          boards: {},
          text: {
            id: 'qa-text',
            name: 'local simulated vision',
            specId: 'openai',
            hasApiKey: true,
            models: [{ id: 'qa-vision', modality: 'text', operations: ['text.generate'] }]
          },
          image: {
            id: 'qa-ref',
            name: 'local simulated reference-to-image',
            specId: 'openai',
            hasApiKey: true,
            models: [
              { id: 'qa-image', modality: 'image', operations: ['image.generate', 'image.edit'] }
            ]
          }
        })
        r.run = (ids, options) => runWorkflowForNodes(ed, p.id, [r.text, r.image], ids, options)
        r.preview = (ids) => previewWorkflowInputs(ed, ids)
        ;(await import('/src/stores/gateway.ts')).useGatewayStore.setState({
          providers: [r.text, r.image],
          loaded: true
        })
        ;(await import('/src/stores/confirm.ts')).useConfirmStore.setState({
          confirm: async () => true
        })
        window.api.models.resolveBinding = async ({ operation }) => {
          const [provider, model] =
            operation === 'text.generate' ? [r.text, 'qa-vision'] : [r.image, 'qa-image']
          return {
            ok: true,
            data: { providerId: provider.id, modelId: model, modelKey: provider.id + '::' + model }
          }
        }
        r.make = async (color) => {
          const c = document.createElement('canvas')
          c.width = 16
          c.height = 16
          const ctx = c.getContext('2d')
          ctx.fillStyle = color
          ctx.fillRect(0, 0, c.width, c.height)
          const blob = await new Promise((cb) => c.toBlob(cb, 'image/png'))
          const result = await window.api.importMediaBuffer({
            projectId: p.id,
            name: 'fixture.png',
            mime: 'image/png',
            data: new Uint8Array(await blob.arrayBuffer())
          })
          if (!result.ok) throw Error(result.error.message)
          return result.data
        }
        const listeners = new Set()
        window.api.gateway.onEvent = (cb) => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        }
        window.api.gateway.chatStart = async (input) => {
          const taskId = 'qa-' + crypto.randomUUID()
          r.calls.push({
            kind: 'vision',
            provider: input.providerId,
            refs: input.messages.flatMap((m) => (m.images ?? []).map((i) => i.mediaId))
          })
          setTimeout(() => {
            for (const cb of listeners) {
              cb({ kind: 'chat-delta', taskId, text: '参考人物蓝色外衣，黑色短发。' })
              cb({ kind: 'chat-done', taskId })
            }
          }, 0)
          return { ok: true, data: { taskId } }
        }
        window.api.gateway.imageGenerate = async (input) => {
          r.calls.push({
            kind: 'image',
            provider: input.providerId,
            refs: input.referenceMediaIds ?? []
          })
          const out = await r.make('rgb(60,140,' + (r.calls.length % 250) + ')')
          r.images.push(out.id)
          return { ok: true, data: out }
        }
        r.read = () => {
          const g = r.derive()
          return {
            nodes: g.nodes
              .map((n) =>
                [n.id, n.type, n.title, n.x, n.y, n.params.config ?? '', n.content].concat([
                  ed.getShape(n.id)?.meta?.nodeResult ?? ''
                ])
              )
              .sort((a, b) => a[0].localeCompare(b[0])),
            edges: g.edges
              .map((e) => [
                e.id,
                e.from.nodeId,
                e.from.portId,
                e.to.nodeId,
                e.to.portId,
                e.connectOrder ?? null
              ])
              .sort((a, b) => a[0].localeCompare(b[0]))
          }
        }
      })
    }
    await setup()
    console.log('painted demo canvas')
    await page.evaluate(() => {
      const ed = window.officialQA.ed
      ed.deleteShapes([...ed.getCurrentPageShapeIds()])
    })
    const picker = page.getByRole('button', { name: '打开节点流', exact: true })
    await picker.click()
    const officialTab = page.getByRole('button', { name: '官方', exact: true })
    await officialTab.click()
    const official = page.locator('[data-official-flow-id]')
    await official.first().waitFor()
    const entries = await official.evaluateAll((nodes) =>
      nodes.map((n) => ({ id: n.dataset.officialFlowId, button: n.getAttribute('aria-label') }))
    )
    assert.equal(entries.length, 11)
    assert.equal(new Set(entries.map((n) => n.id)).size, 11)
    if (storyOnly)
      entries.sort(
        (a, b) =>
          Number(a.id === 'official-shot-first-frames-v1') -
          Number(b.id === 'official-shot-first-frames-v1')
      )
    const storyErrors = []
    let total = 0,
      creativeCount = 0,
      requests = 0,
      vision = 0
    for (const [index, entry] of entries.entries()) {
      if (!(await official.first().isVisible())) {
        if (!(await officialTab.isVisible())) await picker.click()
        await officialTab.click()
      }
      const before = await page.evaluate(() => window.officialQA.read())
      const prior = new Set(before.nodes.map((n) => n[0]))
      await page.locator('[data-official-flow-id="' + entry.id + '"]').click()
      await page.waitForFunction(
        (count) => window.officialQA.derive().nodes.length > count,
        before.nodes.length
      )
      const after = await page.evaluate(() => window.officialQA.read())
      const inserted = after.nodes.filter((n) => !prior.has(n[0])),
        ids = inserted.map((n) => n[0])
      const inSet = new Set(ids)
      assert.ok(inserted.length >= 2, entry.id)
      const links = after.edges.filter((e) => inSet.has(e[1]) || inSet.has(e[3]))
      assert.ok(links.length >= inserted.length - 1, entry.id + ' missing edges')
      assert.ok(
        links.every((e) => inSet.has(e[1]) && inSet.has(e[3]) && e[2] && e[4]),
        entry.id + ' link leak'
      )
      total += ids.length
      // Every creative graph must work with its original media; a missing media must not silently invoke text-to-image.
      if (
        !reopenOnly &&
        !storyOnly &&
        inserted.some((n) => n[1] === 'image') &&
        inserted.some((n) => n[1] === 'image-gen')
      ) {
        const counters = await page.evaluate(async (ids) => {
          const r = window.officialQA,
            ed = r.ed,
            nodes = r.derive().nodes.filter((n) => ids.includes(n.id))
          const prior = r.calls.length,
            gaps = r.preview(ids).missing
          const cancelled = await r.run(ids, { requestInputs: async () => null })
          if (cancelled !== 'cancelled' || r.calls.length !== prior)
            throw Error('Missing reference must cancel before model calls: ' + cancelled)
          const a = await r.make('#175895')
          const root = nodes.find((n) => n.type === 'image')
          ed.updateShape({
            id: root.id,
            type: 'node-card',
            props: { mediaId: a.id, mediaPath: a.path, mediaMime: a.mime }
          })
          const result = await r.run(ids)
          const states = nodes.map((n) => ({
            type: n.type,
            run: ed.getShape(n.id)?.meta?.nodeRun?.status,
            message: ed.getShape(n.id)?.meta?.nodeRun?.error?.reason
          }))
          const calls = r.calls.slice(prior)
          return {
            gaps: gaps.map((g) => g.type),
            result,
            states,
            calls,
            refId: a.id,
            gens: nodes.filter((n) => n.type === 'image-gen').length
          }
        }, ids)
        assert.ok(counters.gaps.includes('image'), entry.id)
        assert.equal(
          counters.result,
          'completed',
          entry.id + ': ' + JSON.stringify(counters.states)
        )
        assert.ok(
          counters.states.every((s) => s.run === 'success'),
          JSON.stringify(counters.states)
        )
        assert.equal(counters.calls.filter((c) => c.kind === 'image').length, counters.gens)
        assert.ok(
          counters.calls.every((c) => c.refs.length === 1 && c.refs[0] === counters.refId),
          entry.id + ' actual anchor not preserved'
        )
        requests += counters.gens
        vision += counters.calls.filter((c) => c.kind === 'vision').length
        creativeCount++
      }
      if (
        !reopenOnly &&
        (entry.id === 'official-script-storyboard-v1' ||
          entry.id === 'official-shot-first-frames-v1')
      )
        try {
          await require('./helpers/run-official-story-flow.cjs')(page, entry.id, ids)
        } catch (error) {
          storyErrors.push(error)
          console.error('OFFICIAL_STORY_ERROR', entry.id, error.message)
        }
      // Move the next instance away from those already inserted for easier manual reproduction.
      await page.evaluate((index) => {
        window.officialQA.ed.setCamera({ x: -(index + 1) * 2300, y: 0, z: 1 }, { immediate: true })
      }, index)
      console.log('OFFICIAL_INSERT_OK', entry.id, ids.length, links.length)
    }
    assert.equal(creativeCount, reopenOnly || storyOnly ? 0 : 6)
    assert.equal(vision, reopenOnly || storyOnly ? 0 : 1)
    const before = await page.evaluate(async () => {
      const r = window.officialQA,
        { waitForCanvasCommit } = await import('/src/stores/save-coordinator.ts')
      await waitForCanvasCommit(r.p.id)
      const saved = await window.api.openProject(r.p.id)
      if (
        !saved.ok ||
        !saved.data?.tldrawSnapshot?.store ||
        Object.values(saved.data.tldrawSnapshot.store).filter((sh) => sh.type === 'node-card')
          .length !== r.derive().nodes.length
      )
        throw Error('save readback failed')
      return r.read()
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await setup()
    await page.waitForFunction(
      (count) => window.officialQA.derive().nodes.length === count,
      before.nodes.length,
      { timeout: 15000 }
    )
    const after = await page.evaluate(() => window.officialQA.read())
    assert.deepEqual(after, before, 'reopen lost nodes, output refs, positions or port bindings')
    assert.equal(await page.evaluate(() => window.officialQA.calls.length), 0, 'reopen ran models')
    console.log(
      JSON.stringify({
        visible: entries.length,
        insertedTemplates: entries.length,
        insertedNodes: total,
        reopenedNodes: after.nodes.length,
        reopenedEdges: after.edges.length,
        creativeCompleted: creativeCount,
        mockImageCalls: requests,
        mockVisionCalls: vision,
        paidCalls: 0
      })
    )
    if (storyErrors.length)
      throw new AggregateError(storyErrors, 'Official storyboard runtime failed')
  } finally {
    await browser.close()
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
