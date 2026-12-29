/* eslint-disable @typescript-eslint/explicit-function-return-type */
// QA helper: inspect real pointer hit testing; use visible product zoom controls
// only if a fixed dock or viewport edge genuinely prevents a native click.
// Never force, dispatch DOM clicks, edit style, move nodes, or relax timeouts.
async function actionPointerSample(target) {
  return target.evaluate((element) => {
    const box = element.getBoundingClientRect()
    const x = box.left + box.width / 2
    const y = box.top + box.height / 2
    const hit = document.elementFromPoint(x, y)
    const dock = hit?.closest('.palette-utility, .dock-search, .dock-controls, .canvas-dock')
    const centerInViewport = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight
    const fullyInside = box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight
    return {
      zoom: document.querySelector('.dock-zoom-label')?.textContent ?? null,
      viewport: { width: innerWidth, height: innerHeight },
      bounds: { left: Math.round(box.left), top: Math.round(box.top), right: Math.round(box.right), bottom: Math.round(box.bottom) },
      centerInViewport,
      fullyInside,
      hitsTarget: Boolean(hit && (hit === element || element.contains(hit))),
      dockBlocked: Boolean(dock),
      blocker: dock?.className || hit?.tagName || null
    }
  })
}

async function revealNativeAction(page, target, { samples = [], onObscured, onRevealed } = {}) {
  await target.waitFor({ state: 'visible' })
  for (let attempt = 0; attempt <= 4; attempt += 1) {
    const sample = await actionPointerSample(target)
    samples.push(sample)
    if (sample.fullyInside && sample.hitsTarget) {
      if (attempt > 0) await onRevealed?.()
      return attempt
    }
    // A distinct blocking control or dialog is itself a real failure, not a
    // reason to zoom past it. Only an offscreen node or fixed dock may reveal.
    if (sample.centerInViewport && !sample.hitsTarget && !sample.dockBlocked && sample.fullyInside)
      throw new Error('NATIVE_ACTION_UNEXPECTED_POINTER_BLOCKER:' + JSON.stringify(sample))
    if (attempt === 4) throw new Error('NATIVE_ACTION_NOT_REVEALABLE_WITH_FOUR_ZOOM_STEPS:' + JSON.stringify(sample))
    if (attempt === 0) await onObscured?.()
    if (!sample.zoom) throw new Error('NATIVE_ACTION_ZOOM_CONTROL_MISSING')
    const zoomOut = page.getByRole('button', { name: '缩小', exact: true })
    await zoomOut.click()
    // The actual dock button animates its camera by 180 ms. Wait on the real
    // percentage and a stationary DOM box, with a bounded 2-second deadline.
    await page.waitForFunction((old) => document.querySelector('.dock-zoom-label')?.textContent !== old, sample.zoom, { timeout: 2000 })
    await target.evaluate(async (element) => {
      const deadline = performance.now() + 2000
      const rect = () => {
        const { left, top, right, bottom } = element.getBoundingClientRect()
        return [left, top, right, bottom]
      }
      let previous = rect()
      let stable = 0
      while (performance.now() < deadline) {
        await new Promise((done) => requestAnimationFrame(done))
        const next = rect()
        stable = next.every((value, i) => Math.abs(value - previous[i]) < 0.25) ? stable + 1 : 0
        if (stable >= 4) return
        previous = next
      }
      throw new Error('NATIVE_ACTION_CAMERA_NOT_STABLE')
    })
  }
  throw new Error('NATIVE_ACTION_REVEAL_INCOMPLETE')
}

module.exports = { actionPointerSample, revealNativeAction }
