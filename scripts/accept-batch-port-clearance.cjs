/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Acceptance: the batch-connect handle and digit scale with the canvas and clear the right-most output port.
const { launchQaBrowser } = require('./qa-browser.cjs')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

;(async () => {
  const output = path.resolve(__dirname, '..', 'qa', 'port-badge-probe')
  fs.mkdirSync(output, { recursive: true })
  const browser = await launchQaBrowser()
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } })
  try {
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5196')
    await page.waitForSelector('.tl-canvas')
    await page.waitForFunction(async () => {
      const { getNodeType } = await import('/src/nodes/registry.tsx')
      return !!(getNodeType('image') && getNodeType('image-gen'))
    })
    await page.evaluate(async () => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      const editor = useEditorStore.getState().editor
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      editor.createShape({ id: 'shape:acc-image', type: 'node-card', x: 100, y: 120, props: { nodeType: 'image', title: '图片', w: 400, h: 460 } })
      editor.createShape({ id: 'shape:acc-gen', type: 'node-card', x: 760, y: 120, props: { nodeType: 'image-gen', title: '生图', w: 440, h: 460 } })
      editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
      editor.setSelectedShapes(['shape:acc-image', 'shape:acc-gen'])
    })
    await page.mouse.move(20, 20)
    await page.waitForTimeout(600)
    const measure = () => page.evaluate(() => {
      const btn = document.querySelector('.canvas-selection-batch-port')
      if (!btn) throw new Error('batch port missing when two nodes are selected')
      const span = btn.querySelector('span')
      const b = btn.getBoundingClientRect()
      // the right-most node's out port (hit box) and its visible core
      const dot = document.querySelector('[data-node-id="shape:acc-gen"] .port-dot.out')
      const core = dot.querySelector('.port-core')
      const d = dot.getBoundingClientRect()
      const c = core.getBoundingClientRect()
      const card = dot.closest('.node-card-wrap').querySelector('.node-card').getBoundingClientRect()
      const frame = document.querySelector('.canvas-selection-underlay')
      const frameStyle = getComputedStyle(frame)
      // measure the rendered glyph box of the digit via a Range (tight text rect)
      const range = document.createRange(); range.selectNodeContents(span)
      const t = range.getBoundingClientRect()
      return {
        text: btn.textContent.trim(),
        fontSize: Number.parseFloat(getComputedStyle(btn).fontSize),
        cardWidth: card.width,
        frameRight: frame.getBoundingClientRect().right,
        frameBorder: { color: frameStyle.borderTopColor, style: frameStyle.borderTopStyle, opacity: frameStyle.opacity },
        pointerHitsHandle: document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2)?.closest('button') === btn,
        btn: { l: b.left, r: b.right, t: b.top, b: b.bottom, cx: (b.left + b.right) / 2, cy: (b.top + b.bottom) / 2, w: b.width, h: b.height },
        glyph: { l: t.left, r: t.right, t: t.top, b: t.bottom, cx: (t.left + t.right) / 2, cy: (t.top + t.bottom) / 2 },
        portHit: { l: d.left, r: d.right, t: d.top, b: d.bottom },
        portCore: { l: c.left, r: c.right, t: c.top, b: c.bottom, w: c.width, h: c.height }
      }
    })
    const m = await measure()
    assert.deepEqual(m.frameBorder, { color: 'rgb(255, 255, 255)', style: 'dashed', opacity: '1' })
    console.log(JSON.stringify(m, null, 2))
    await page.screenshot({ path: path.join(output, 'fixed-full.png') })
    await page.screenshot({ path: path.join(output, 'fixed-crop.png'), clip: { x: m.btn.cx - 90, y: m.btn.cy - 70, width: 220, height: 160 } })

    // 1) Handle must sit fully to the right of the port hit box with a visible gap.
    const gap = m.btn.l - m.portHit.r
    assert.ok(gap >= 5, `handle must clear the port hit box by >=5px, got ${gap.toFixed(2)}px`)
    // and must not intersect the visible green core at all
    assert.ok(m.btn.l >= m.portCore.r, 'handle must not overlap the visible green port core')
    // 2) Digit centered inside the circle (tight glyph box center vs button center)
    const dx = Math.abs(m.glyph.cx - m.btn.cx), dy = Math.abs(m.glyph.cy - m.btn.cy)
    assert.ok(dx < 1.5, `digit horizontal centering off by ${dx.toFixed(2)}px`)
    assert.ok(dy < 1.5, `digit vertical centering off by ${dy.toFixed(2)}px`)
    // 3) Vertically aligned with the port (both centered on the selection's mid line)
    const portCy = (m.portHit.t + m.portHit.b) / 2
    assert.ok(Math.abs(m.btn.cy - portCy) < 1, `handle not vertically aligned with port (Δ${(m.btn.cy - portCy).toFixed(2)}px)`)
    // 4) Handle is a real circle at the documented size
    assert.ok(Math.abs(m.btn.w - m.btn.h) < 0.5 && m.btn.w > 28 && m.btn.w < 32, `handle should be ~30px circle, got ${m.btn.w}x${m.btn.h}`)
    assert.equal(m.text, '2')
    const zoomChecks = []
    for (const zoom of [0.25, 0.5, 1.5, 2, 1]) {
      await page.evaluate(async (z) => {
        const { useEditorStore } = await import('/src/stores/editor.ts')
        const editor = useEditorStore.getState().editor
        // Keep the right-hand card edge and port in view at every scale.
        editor.setCamera({ x: 1100 / z - 1200, y: 420 / z - 350, z }, { immediate: true })
      }, zoom)
      await page.waitForTimeout(150)
      const sample = await measure()
      const nodeScale = sample.cardWidth / m.cardWidth
      assert.ok(Math.abs(nodeScale - zoom) < 0.01, `node rendered at the wrong scale: ${nodeScale}`)
      assert.ok(Math.abs(sample.btn.w - m.btn.w * nodeScale) < 0.5, `badge width at ${zoom}: ${sample.btn.w}px`)
      assert.ok(Math.abs(sample.btn.h - sample.btn.w) < 0.5, `badge must stay circular at ${zoom}`)
      assert.ok(Math.abs(sample.fontSize - m.fontSize * nodeScale) < 0.1, `digit size at ${zoom}: ${sample.fontSize}px`)
      const centerTolerance = 1.5 * Math.max(1, nodeScale)
      const digitDx = Math.abs(sample.glyph.cx - sample.btn.cx)
      const digitDy = Math.abs(sample.glyph.cy - sample.btn.cy)
      assert.ok(digitDx < centerTolerance && digitDy < centerTolerance,
        `digit center at ${zoom} is off by ${digitDx}px horizontally and ${digitDy}px vertically`)
      const clearance = sample.btn.l - Math.max(sample.frameRight, sample.portHit.r)
      assert.ok(Math.abs(clearance - 6 * zoom) < 1, `badge clearance at ${zoom}: ${clearance}px`)
      assert.ok(Math.abs(sample.btn.cy - (sample.portHit.t + sample.portHit.b) / 2) < 1,
        `badge must stay vertically aligned with the output port at ${zoom}`)
      assert.equal(sample.pointerHitsHandle, true, `badge must receive pointer events at ${zoom}`)
      assert.equal(sample.text, '2')
      zoomChecks.push({ zoom, diameterPx: sample.btn.w, fontSizePx: sample.fontSize })
      if (zoom === 0.25) await page.screenshot({ path: path.join(output, 'zoom-25-percent.png') })
    }
    console.log('ACCEPTANCE PASS', JSON.stringify({ gapPx: +gap.toFixed(2), centerDx: +dx.toFixed(2), centerDy: +dy.toFixed(2), zoomChecks }))
  } finally {
    await browser.close()
  }
})().catch(e => { console.error('ACCEPTANCE FAIL', e.message); process.exit(1) })
