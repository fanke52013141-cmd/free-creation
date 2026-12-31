/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const assert = require('node:assert/strict')
const { writeFileSync } = require('node:fs')
const { launchQaBrowser } = require('./qa-browser.cjs')

async function main() {
  const [videoPath, reportPath, baselineModule] = process.argv.slice(2)
  assert.ok(videoPath && reportPath, 'Usage: node scripts/bench-browser-video-scrub.cjs <mp4> <report.json> [baseline module]')
  const browser = await launchQaBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1715, height: 917 } })
    page.on('pageerror', error => console.error(error.message))
    if (baselineModule) {
      await page.route(/\/src\/nodes\/specs\/bodies\/video-transforms\.tsx(?:\?.*)?$/, route =>
        route.fulfill({ path: baselineModule, contentType: 'text/javascript' }))
    }
    await page.route('**/video-scrub-fixture.mp4', route => route.fulfill({ path: videoPath, contentType: 'video/mp4' }))
    await page.goto(process.env.BROWSER_ORIGIN || 'http://127.0.0.1:5202')
    await page.waitForSelector('.tl-canvas')
    const metrics = await page.context().newCDPSession(page)
    await metrics.send('Performance.enable')
    const readMetrics = async () => Object.fromEntries((await metrics.send('Performance.getMetrics')).metrics
      .map(({ name, value }) => [name, value]))
    await page.evaluate(async () => {
      const source = await fetch('/video-scrub-fixture.mp4')
      const mediaPath = URL.createObjectURL(await source.blob())
      const thumb = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="112" height="63"><rect width="112" height="63" fill="#506d86"/></svg>')
      window.api.generateVideoThumbnails = async () => ({ ok: true, data: { thumbnails: Array(10).fill(thumb) } })
      window.api.getLocalMediaCapabilities = async () => ({ ok: true, data: { ffmpeg: { available: true }, audioSeparator: { available: false } } })
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.createShape({ id: 'shape:scrub-bench', type: 'node-card', x: 550, y: 120, props: {
        nodeType: 'video-asset', title: '视频拖动基准', mediaId: 'scrub-bench', mediaPath, mediaMime: 'video/mp4'
      } })
      editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
    })
    const dialog = page.getByRole('dialog', { name: '视频操作工作台' })
    const open = page.locator('[data-node-id="shape:scrub-bench"]').getByRole('button', { name: '视频截取', exact: true })
    const results = []
    for (let trial = 0; trial < 4; trial += 1) {
      for (const kind of ['playhead', 'start', 'end', 'ruler']) {
      await open.click()
        const track = dialog.locator(kind === 'ruler' ? '.video-operations-ruler-seek' : '.video-timeline-track')
        const video = dialog.locator('video.video-operations-preview')
        await page.waitForFunction(() => document.querySelector('video.video-operations-preview')?.readyState >= 2)
        const markerButton = dialog.getByRole('button', { name: '打标签' })
        if (trial === 0 && kind === 'playhead') {
          await video.evaluate(element => { element.currentTime = 10 })
          await page.waitForFunction(() => {
            const element = document.querySelector('video.video-operations-preview')
            return element?.currentTime === 10 && !element.seeking
          })
          await markerButton.click()
          await video.evaluate(element => { element.currentTime = 0 })
          await page.waitForFunction(() => {
            const element = document.querySelector('video.video-operations-preview')
            return element?.currentTime === 0 && !element.seeking
          })
        }
        await track.evaluate(element => element.addEventListener('pointerdown', event => { window.__benchPointer = event.pointerId }, { capture: true, once: true }))
        const bounds = await track.boundingBox()
        const handle = await dialog.locator(kind === 'ruler' ? '.video-operations-ruler-seek' : `[data-handle="${kind}"]`).boundingBox()
        const x = kind === 'ruler' ? handle.x + 5 : handle.x + handle.width / 2
        const y = kind === 'playhead' ? handle.y + 3 : handle.y + handle.height / 2
        await page.mouse.move(x, y)
        await page.mouse.down()
        if (kind === 'ruler') await track.evaluate(el => el.focus())
        const before = await readMetrics()
        const summary = await track.evaluate(async (element, { x, y, bounds, kind }) => {
          const video = document.querySelector('.video-operations-preview')
          const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime')
          let seeks = 0
          Object.defineProperty(video, 'currentTime', { configurable: true,
            get: () => descriptor.get.call(video),
            set: seconds => { seeks += 1; descriptor.set.call(video, seconds) }
          })
          const intervals = []
          let lastFrame
          let frame = requestAnimationFrame(function measure(now) {
            if (lastFrame !== undefined) intervals.push(now - lastFrame)
            lastFrame = now
            frame = requestAnimationFrame(measure)
          })
          const started = performance.now()
          const pointerId = window.__benchPointer
          const span = 1600
          const samples = 320
          const inputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          for (let i = 0; i < samples; i += 1) {
            const due = started + (i + 1) * span / samples
            const delay = due - performance.now()
            if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
            const fraction = i < 160 ? i / 160 : (samples - i) / 160
            const move = (kind === 'end' ? -1 : 1) * bounds.width * (0.12 + 0.65 * fraction)
            if (kind === 'ruler') {
              inputValue.call(element, String(Math.round((0.12 + 0.65 * fraction) * Number(element.max))))
              element.dispatchEvent(new Event('input', { bubbles: true }))
            } else {
              element.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId, clientX: x + move, clientY: y, buttons: 1, pointerType: 'mouse', isPrimary: true }))
            }
          }
          const elapsedMs = performance.now() - started
          cancelAnimationFrame(frame)
          delete video.currentTime
          return { seeks, frames: intervals.length, slowFrames: intervals.filter(ms => ms > 25).length, elapsedMs }
        }, { x, y, bounds, kind })
        const after = await readMetrics()
        await page.mouse.up()
        await dialog.getByRole('button', { name: '关闭工作台' }).click()
        console.log(`Trial ${trial + 1}: ${kind}, ${summary.seeks} seeks`)
        if (trial > 0) results.push({ trial, kind, ...summary,
          taskMs: (after.TaskDuration - before.TaskDuration) * 1000,
          scriptMs: (after.ScriptDuration - before.ScriptDuration) * 1000,
          layoutMs: (after.LayoutDuration - before.LayoutDuration) * 1000,
          layouts: after.LayoutCount - before.LayoutCount
        })
      }
    }
    const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
    const medians = ['playhead', 'start', 'end', 'ruler'].map(kind => ({ kind,
      ...Object.fromEntries(['seeks', 'frames', 'slowFrames', 'elapsedMs', 'taskMs', 'scriptMs', 'layoutMs', 'layouts']
        .map(metric => [metric, Number(median(results.filter(row => row.kind === kind).map(row => row[metric])).toFixed(2))]))
    }))
    console.table(medians)
    writeFileSync(reportPath, JSON.stringify({ browser: browser.version(), samples: 320, durationMs: 1600, medians, results }, null, 2))
  } finally {
    await browser.close()
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
