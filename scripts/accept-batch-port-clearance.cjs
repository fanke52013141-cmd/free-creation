/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Acceptance: selection decorations and the batch-connect handle share a bounded scale.
const { launchQaBrowser } = require('./qa-browser.cjs')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

;(async () => {
  const deviceScaleFactor = Number(process.env.CANVAS_QA_DEVICE_SCALE || '1')
  const output = path.resolve(__dirname, '..', 'qa', 'port-badge-probe', deviceScaleFactor === 1 ? '.' : `dpr-${deviceScaleFactor}`)
  fs.mkdirSync(output, { recursive: true })
  const browser = await launchQaBrowser()
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor })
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
      const outline = frame.querySelector('rect')
      const outlineStyle = getComputedStyle(outline)
      const screenMatrix = outline.getScreenCTM()
      const scaleX = Math.hypot(screenMatrix.a, screenMatrix.b)
      const scaleY = Math.hypot(screenMatrix.c, screenMatrix.d)
      const strokeWidth = Number.parseFloat(outlineStyle.strokeWidth)
      // measure the rendered glyph box of the digit via a Range (tight text rect)
      const range = document.createRange(); range.selectNodeContents(span)
      const t = range.getBoundingClientRect()
      return {
        text: btn.textContent.trim(),
        badgeBackground: getComputedStyle(btn).backgroundColor,
        fontSize: Number.parseFloat(getComputedStyle(btn).fontSize),
        cardWidth: card.width,
        frameRight: frame.getBoundingClientRect().right,
        framePadding: frame.getBoundingClientRect().right - card.right,
        frameStroke: {
          color: outlineStyle.stroke,
          opacity: outlineStyle.strokeOpacity,
          width: strokeWidth * scaleX,
          height: strokeWidth * scaleY,
          dash: outlineStyle.strokeDasharray.split(',').map(value => Number.parseFloat(value) * scaleX)
        },
        pointerHitsHandle: document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2)?.closest('button') === btn,
        btn: { l: b.left, r: b.right, t: b.top, b: b.bottom, cx: (b.left + b.right) / 2, cy: (b.top + b.bottom) / 2, w: b.width, h: b.height },
        glyph: { l: t.left, r: t.right, t: t.top, b: t.bottom, cx: (t.left + t.right) / 2, cy: (t.top + t.bottom) / 2 },
        portHit: { l: d.left, r: d.right, t: d.top, b: d.bottom },
        portCore: { l: c.left, r: c.right, t: c.top, b: c.bottom, w: c.width, h: c.height }
      }
    })
    const decorationsAt = (zoom) => Math.min(1.5, Math.max(0.4, Math.sqrt(zoom)))
    const assertFrame = (sample, zoom) => {
      const scale = decorationsAt(zoom)
      const stroke = Math.max(0.9, 1.25 * scale)
      const { color, opacity, width, height, dash } = sample.frameStroke
      assert.equal(color, 'rgb(164, 175, 185)')
      assert.equal(opacity, '1')
      assert.ok(Math.abs(width - stroke) < 0.05 && Math.abs(height - stroke) < 0.05, `screen stroke at ${zoom}: ${width}×${height}`)
      assert.ok(Math.abs(dash[0] - 6 * scale) < 0.05 && Math.abs(dash[1] - 4 * scale) < 0.05, `screen dashes at ${zoom}: ${dash}`)
      assert.ok(Math.abs(sample.framePadding - 12 * scale) < 0.75, `selection padding at ${zoom}: ${sample.framePadding}`)
    }
    const m = await measure()
    assertFrame(m, 1)
    assert.equal(m.badgeBackground, 'rgb(255, 255, 255)')
    await page.locator('.canvas-selection-batch-port').hover()
    assert.equal((await measure()).badgeBackground, 'rgb(255, 255, 255)')
    await page.mouse.move(20, 20)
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
    for (const zoom of [0.1, 0.25, 0.5, 1.5, 2, 4, 1]) {
      await page.evaluate(async (z) => {
        const { useEditorStore } = await import('/src/stores/editor.ts')
        const editor = useEditorStore.getState().editor
        // Keep the right-hand card edge and port in view at every scale.
        editor.setCamera({ x: 1100 / z - 1200, y: 420 / z - 350, z }, { immediate: true })
      }, zoom)
      await page.waitForTimeout(150)
      const sample = await measure()
      assertFrame(sample, zoom)
      assert.equal(sample.badgeBackground, 'rgb(255, 255, 255)')
      const nodeScale = sample.cardWidth / m.cardWidth
      const decorationScale = decorationsAt(zoom)
      assert.ok(Math.abs(nodeScale - zoom) < 0.01, `node rendered at the wrong scale: ${nodeScale}`)
      assert.ok(Math.abs(sample.btn.w - m.btn.w * decorationScale) < 0.5, `badge width at ${zoom}: ${sample.btn.w}px`)
      assert.ok(Math.abs(sample.btn.h - sample.btn.w) < 0.5, `badge must stay circular at ${zoom}`)
      assert.ok(Math.abs(sample.fontSize - m.fontSize * decorationScale) < 0.1, `digit size at ${zoom}: ${sample.fontSize}px`)
      const centerTolerance = 1.5 * Math.max(1, decorationScale)
      const digitDx = Math.abs(sample.glyph.cx - sample.btn.cx)
      const digitDy = Math.abs(sample.glyph.cy - sample.btn.cy)
      assert.ok(digitDx < centerTolerance && digitDy < centerTolerance,
        `digit center at ${zoom} is off by ${digitDx}px horizontally and ${digitDy}px vertically`)
      const clearance = sample.btn.l - Math.max(sample.frameRight, sample.portHit.r)
      assert.ok(Math.abs(clearance - 6 * decorationScale) < 1, `badge clearance at ${zoom}: ${clearance}px`)
      assert.ok(Math.abs(sample.btn.cy - (sample.portHit.t + sample.portHit.b) / 2) < 1,
        `badge must stay vertically aligned with the output port at ${zoom}`)
      assert.equal(sample.pointerHitsHandle, true, `badge must receive pointer events at ${zoom}`)
      assert.equal(sample.text, '2')
      zoomChecks.push({ zoom, strokePx: sample.frameStroke.width, diameterPx: sample.btn.w, fontSizePx: sample.fontSize })
      if (zoom === 0.1 || zoom === 0.25)
        await page.screenshot({ path: path.join(output, `zoom-${zoom * 100}-percent.png`) })
    }
    await page.mouse.move(1100, 300)
    await page.keyboard.down('Control')
    try {
      for (const delta of [90, 90, -75]) {
        await page.mouse.wheel(0, delta)
        await page.waitForTimeout(80)
        const sample = await measure()
        assertFrame(sample, sample.cardWidth / m.cardWidth)
      }
    } finally {
      await page.keyboard.up('Control')
    }
    assert.ok(Math.abs((await measure()).cardWidth - m.cardWidth) > 1, 'wheel must change the actual canvas scale')
    await page.evaluate(async () => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      const editor = useEditorStore.getState().editor
      editor.updateShape({ id: 'shape:acc-gen', type: 'node-card', x: 2130, y: 170 })
      editor.createShapes([
        { id: 'shape:acc-middle', type: 'node-card', x: 940, y: 1040, props: { nodeType: 'image', title: '图片参考' } },
        { id: 'shape:acc-right', type: 'node-card', x: 1940, y: 900, props: { nodeType: 'image-gen', title: '生成图片' } },
        { id: 'shape:acc-outside', type: 'node-card', x: 1940, y: -425, props: { nodeType: 'image-gen', title: '框外节点' } }
      ])
      editor.setSelectedShapes(['shape:acc-image', 'shape:acc-middle', 'shape:acc-right', 'shape:acc-gen'])
      editor.setCamera({ x: 5050, y: 3650, z: 0.1 }, { immediate: true })
    })
    await page.waitForTimeout(250)
    await page.screenshot({ path: path.join(output, 'selection-spread-10-percent.png') })
    const probeId = 'shape:acc-image'
    const getPointerState = () => page.evaluate(async (id) => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      const { useConnectionStore } = await import('/src/stores/connection.ts')
      const editor = useEditorStore.getState().editor
      const card = editor.getShape(id)
      return { selected: editor.getSelectedShapeIds(), draft: Boolean(useConnectionStore.getState().draft), x: card.x, y: card.y, tool: editor.getPath() }
    }, probeId)
    const card = page.locator(`[data-node-id="${probeId}"] .node-card`)
    const port = page.locator(`[data-node-id="${probeId}"] .port-dot.out`)
    for (const zoom of [0.1, 0.25, 0.42, 1]) {
      await page.evaluate(async ({ id, z }) => {
        const { useEditorStore } = await import('/src/stores/editor.ts')
        const editor = useEditorStore.getState().editor
        const shape = editor.getShape(id)
        editor.setSelectedShapes([])
        editor.setCamera({ x: 900 / z - shape.x - shape.props.w, y: 400 / z - shape.y - shape.props.h / 2, z }, { immediate: true })
      }, { id: probeId, z: zoom })
      const cardBox = await card.boundingBox()
      const portBox = await port.boundingBox()
      assert.ok(cardBox && portBox)
      const x = cardBox.x + cardBox.width - 8
      const y = portBox.y + portBox.height / 2
      const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.outerHTML.slice(0, 160), { x, y })
      const before = await getPointerState()
      await page.mouse.move(x, y)
      await page.mouse.down()
      assert.equal((await getPointerState()).draft, false, `card press entered connection mode at ${zoom}`)
      await page.mouse.up()
      assert.deepEqual((await getPointerState()).selected, [probeId])
      await page.mouse.move(x, y)
      await page.mouse.down()
      const pressed = await getPointerState()
      await page.mouse.move(x + 22, y + 8, { steps: 7 })
      assert.equal((await getPointerState()).draft, false, `card drag entered connection mode at ${zoom}`)
      await page.mouse.up()
      const after = await getPointerState()
      assert.ok(after.x > before.x, `card must move at ${zoom}: ${JSON.stringify({ before, pressed, after, hit })}`)
      const movedPort = await port.boundingBox()
      assert.ok(movedPort)
      await page.mouse.move(movedPort.x + movedPort.width / 2, movedPort.y + movedPort.height / 2)
      await page.mouse.down()
      assert.equal((await getPointerState()).draft, true, `pressing the real port must still start a connection at ${zoom}`)
      await page.keyboard.press('Escape')
      await page.mouse.up()
    }
    console.log('ACCEPTANCE PASS', JSON.stringify({ deviceScaleFactor, gapPx: +gap.toFixed(2), centerDx: +dx.toFixed(2), centerDy: +dy.toFixed(2), zoomChecks }))
  } finally {
    await browser.close()
  }
})().catch(e => { console.error('ACCEPTANCE FAIL', e.message); process.exit(1) })
