// Independent 332-card regression, sharing setup and geometry readers with the main QA script.
async function largeMutations(browser, { open, note, traces }) {
  const { createHash } = require('node:crypto')
  const digest = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
  const page = await open(browser)
  const evidence = (traces.dirty = { steps: {}, minimap: {}, builds: [] })
  const step = async (name) => {
    const sample = await page.evaluate(async () => {
      const q = window.perfQa
      await q.wait()
      const path = (k) => {
        const el = q.dataPath(k)
        if (!el) return null
        return {
          ...q.rendered(k),
          invalid: el.closest('[data-edge-id]').classList.contains('is-invalid')
        }
      }
      const layer = document.querySelector('.data-edge-layer')
      const keys = ['source', 'target-a', 'target-b', 'occluder']
      const boxes = Object.fromEntries(keys.map((k) => [k, q.getRect(k)]))
      const masks = [...layer.querySelectorAll('mask rect[fill="black"]')]
        .map((r) => ['x', 'y', 'width', 'height'].map((k) => Number(r.getAttribute(k))))
        .filter(([x, y]) => x < 5000 && y < 5000)
        .sort((a, b) => a.join().localeCompare(b.join()))
      const graph = q.canonicalGraph()
      return {
        build: layer.getAttribute('data-edge-path-build'),
        count: layer.getAttribute('data-edge-path-count'),
        visible: {
          a: path('wire-a'),
          b: path('wire-b'),
          boxes,
          masks,
          ports: graph.nodes.find((n) => n.id === q.id('source')).ports,
          edgeCount: graph.edges.length,
          edges: graph.edges.filter((row) => row[0] === q.id('source')),
          topology: q.topology(['source', 'target-a', 'target-b'])
        }
      }
    })
    evidence.steps[name] = sample.visible
    evidence.builds.push({ name, build: sample.build, count: sample.count })
    return sample.visible
  }
  // A port-only config edit is missed by the legacy geometry listener.
  // Separate the user's immediate view from a forced full geometric recomputation.
  // The restored baseline is the geometry oracle; any stale candidate is a hard failure.
  const freshPortStep = async (name) => {
    await page.evaluate(async () => {
      await window.perfQa.wait()
      await window.perfQa.wait()
    })
    const immediate = await step(name)
    await page.evaluate(() => {
      const q = window.perfQa,
        h = q.shape('source').props.h
      q.editor.run(() => q.edit('source', { props: { h: h + 2 } }), { history: 'ignore' })
    })
    await page.evaluate(async () => {
      await window.perfQa.wait()
      await window.perfQa.wait()
    })
    await page.evaluate(() => {
      const q = window.perfQa,
        h = q.shape('source').props.h
      q.editor.run(() => q.edit('source', { props: { h: h - 2 } }), { history: 'ignore' })
    })
    await page.evaluate(async () => {
      await window.perfQa.wait()
      await window.perfQa.wait()
    })
    const oracle = await step(name)
    evidence.untouched ??= {}
    evidence.untouched[name] = { immediate, matchesOracle: digest(immediate) === digest(oracle) }
    if (process.env.CANVAS_QA_PERF_ORACLE)
      note('dynamic port refresh without any manual redraw: ' + name, immediate, oracle)
    return oracle
  }
  const map = async (name) => {
    await page.waitForFunction(
      () => document.querySelectorAll('.dock-minimap-svg rect title').length === 332
    )
    const v = await page.evaluate(async () => {
      const q = window.perfQa
      await q.wait()
      const svg = document.querySelector('.dock-minimap-svg')
      const attrs = (item, names) =>
        names.map((n) => Math.round(Number(item.getAttribute(n)) * 1e5) / 1e5)
      const nodes = [...svg.querySelectorAll('rect title')]
        .map((t) => t.parentElement)
        .map((r) => [
          ...attrs(r, ['x', 'y', 'width', 'height', 'opacity', 'stroke-width']),
          r.getAttribute('fill'),
          r.getAttribute('stroke')
        ])
      const edges = [...svg.querySelectorAll('line')].map((r) => attrs(r, ['x1', 'y1', 'x2', 'y2']))
      const viewport = attrs(svg.querySelector('rect[stroke-dasharray]'), [
        'x',
        'y',
        'width',
        'height'
      ])
      return { nodes, edges, viewport }
    })
    const sorted = (values) => values.sort((a, b) => a.join().localeCompare(b.join()))
    const { nodes, edges, viewport } = v
    const result = {
      nodeCount: nodes.length,
      edgeCount: edges.length,
      selected: nodes.filter((r) => r[4] === 1).length,
      nodesDigest: digest(sorted(nodes)),
      edgesDigest: digest(sorted(edges)),
      viewport
    }
    evidence.minimap[name] = result
    return result
  }
  try {
    await page.evaluate(() => {
      const q = window.perfQa,
        e = q.editor
      e.run(() => {
        q.add('source', 'code', 90, 120, {
          w: 340,
          h: 385,
          config: JSON.stringify({
            source: 'return {alpha:"甲",beta:"乙"}',
            outputMode: 'fields',
            outputs: [
              { name: 'alpha', type: 'string', portId: 'out-alpha' },
              { name: 'beta', type: 'string', portId: 'out-beta' }
            ]
          })
        })
        q.add('target-a', 'processor', 980, 100)
        q.add('target-b', 'processor', 980, 560)
        q.add('occluder', 'text', 500, 705, { text: '先移到遮罩以外，再压住连线' })
        q.arrow('wire-a', 'source', 'target-a', { fromPort: 'out-alpha', toPort: 'in-value' })
        q.arrow('wire-b', 'source', 'target-b', { fromPort: 'out-beta', toPort: 'in-value' })
        for (let i = 0; i < 164; i++) {
          const x = 7300 + (i % 16) * 940,
            y = 9000 + Math.floor(i / 16) * 410
          q.add('s' + i, 'text', x, y, { text: '边界 ' + i })
          q.add('t' + i, 'processor', x + 480, y)
          q.arrow('w' + i, 's' + i, 't' + i, { fromPort: 'out-text', toPort: 'in-value' })
        }
      })
      e.selectNone()
      q.camera(0, 0, 1)
      e.clearHistory()
    })
    await page.waitForFunction(() => Boolean(window.perfQa.dataPath('wire-b')), null, {
      timeout: 30000
    })
    await page.evaluate(async () => {
      await window.perfQa.wait()
      await window.perfQa.wait()
    })
    const initial = await step('initial')
    note('large mutation fixture retained 166 wires', initial.edgeCount, 166)
    note(
      'dynamic output fields reached distinct anchors',
      initial.a.samples[0][1] !== initial.b.samples[0][1],
      true
    )
    await page.evaluate(() => {
      const q = window.perfQa
      q.editor.clearHistory()
      q.editor.markHistoryStoppingPoint('qa-dirty-transaction')
      q.editor.run(() => {
        q.edit('source', { x: 158, y: 160 })
        q.edit('target-a', { y: 165 })
        q.edit('occluder', { x: 490, y: 210 })
      })
    })
    const moved = await step('move-and-cover')
    note(
      'two outgoing paths both update after a compound movement',
      [moved.a.d !== initial.a.d, moved.b.d !== initial.b.d],
      [true, true]
    )
    note(
      'moved cover is included in refreshed clipping rectangles',
      moved.masks.some((r) => r[0] === 490 && r[1] === 210),
      true
    )
    await page.evaluate(() => {
      window.perfQa.editor.undo()
    })
    const undone = await step('undo')
    note('all dynamic paths and masks exactly restored after undo', undone, initial)
    await page.evaluate(() => {
      window.perfQa.editor.redo()
    })
    const redone = await step('redo')
    note('all positions, named ports and paths exactly restored after redo', redone, moved)
    await page.evaluate(() => {
      const q = window.perfQa
      const config = JSON.parse(q.shape('source').props.config)
      config.outputs.reverse()
      q.edit('source', { props: { config: JSON.stringify(config) } })
    })
    const reordered = await freshPortStep('reorder')
    note(
      'reordering dynamic declarations swaps connected anchors while keeping identity',
      [reordered.a.samples[0][1], reordered.b.samples[0][1]],
      [redone.b.samples[0][1], redone.a.samples[0][1]]
    )
    await page.evaluate(() => {
      const q = window.perfQa
      q.editor.markHistoryStoppingPoint('qa-drop-port')
      const config = JSON.parse(q.shape('source').props.config)
      config.outputs[0].portId = 'out-replaced'
      q.edit('source', { props: { config: JSON.stringify(config) } })
    })
    const invalid = await freshPortStep('invalidate-one')
    note(
      'one invalid output remains visible and carries the warning style',
      [invalid.a.invalid, invalid.b.invalid],
      [false, true]
    )
    await page.evaluate(() => {
      window.perfQa.editor.undo()
    })
    note(
      'undoing invalidation restores exact original valid styling',
      await freshPortStep('recover-port'),
      reordered
    )
    await page.evaluate(() => void window.perfQa.edit('target-a', { opacity: 0 }))
    const hidden = await step('hide')
    note(
      'hiding one endpoint does not remove another visible sibling',
      [hidden.a === null, hidden.b !== null],
      [true, true]
    )
    note(
      'hidden node no longer contributes an occluding rectangle',
      hidden.masks.some(
        (r) => r[0] === hidden.boxes['target-a'][0] && r[1] === hidden.boxes['target-a'][1]
      ),
      false
    )
    await page.evaluate(() => void window.perfQa.edit('target-a', { opacity: 1 }))
    note(
      'restoring opacity recovers both paths and their original masks',
      await step('restore'),
      reordered
    )
    await page.evaluate(() => {
      const q = window.perfQa
      q.edit('source', { meta: { progress: 86 }, props: { exec: 'running' } })
    })
    note(
      'progress-only edits preserve visual and logical anchors',
      await step('progress-only'),
      reordered
    )
    await page.locator('.dock-minimap-trigger button').click()
    const first = await map('open')
    note(
      'minimap shows all 332 cards and all 166 edges including offscreen paths',
      [first.nodeCount, first.edgeCount],
      [332, 166]
    )
    await page.evaluate(() => {
      const q = window.perfQa
      q.editor.setSelectedShapes([q.id('target-a')])
      q.camera(-400, -355, 0.75)
    })
    const panned = await map('focus-and-zoom')
    note('minimap selection survives camera change', panned.selected, 1)
    note(
      'minimap viewport rectangle tracks pan/zoom',
      first.viewport.join() !== panned.viewport.join(),
      true
    )
    await page.evaluate(() => {
      const q = window.perfQa
      q.edit('s163', { x: 26244, y: 16000 })
    })
    const expanded = await map('far-node-move')
    note(
      'far-node edit is reflected in the minimap without camera input',
      expanded.nodesDigest !== panned.nodesDigest && expanded.edgesDigest !== panned.edgesDigest,
      true
    )
    await page.keyboard.press('Escape')
    await page.mouse.move(800, 15)
    await page.waitForFunction(() => !document.querySelector('.dock-minimap-svg'))
    note(
      'minimap can close after pointer movement',
      await page.locator('.dock-minimap-svg').count(),
      0
    )
  } finally {
    await page.close()
  }
}

module.exports = { largeMutations }
