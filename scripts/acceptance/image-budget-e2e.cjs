/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { launchApp, startMcp, mcpOk } = require('./lib/e2e-transport.cjs')
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { createCanvas } = require('@napi-rs/canvas')
const assert = require('node:assert/strict')

async function run(count) {
  const dir = await mkdtemp(join(tmpdir(), 'cs-image-perf-'))
  let desktop, mcp
  try {
    desktop = await launchApp(dir, '[TEST] Image decode budget')
    const { page, app } = desktop
    mcp = await startMcp(dir, desktop, 'full')
    const call = async (id, input) => mcpOk(await mcp.call(id, input), id)
    const projectId = (await call('project.create', { name: 'QA budget' })).meta.id
    await call('project.open', { projectId })
    const src = join(dir, 'agent-exports', '4k.png')
    await mkdir(join(dir, 'agent-exports'), { recursive: true })
    const canvas = createCanvas(3840, 2160)
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#356'
    ctx.fillRect(0, 0, 3840, 2160)
    await writeFile(src, canvas.toBuffer('image/png'))

    for (let i = 0; i < count; i += 50) {
      const ops = []
      for (let j = i; j < Math.min(i + 50, count); j++) {
        const { mediaId } = await call('media.import', {
          projectId,
          filePath: src,
          name: '4k-' + j + '.png'
        })
        ops.push({
          action: 'node.create',
          ref: 'i' + j,
          nodeType: 'image',
          title: 'Image ' + j,
          x: (j % 10) * 400,
          y: Math.floor(j / 10) * 320,
          media: { mediaId }
        })
      }
      const { graphVersion } = await call('graph.get', { projectId, view: 'latest' })
      await call('graph.patch', { projectId, expectedGraphVersion: graphVersion, ops })
    }
    await page.waitForSelector('.node-card img[src^="media:"]:visible', { timeout: 10000 })
    const read = async () => {
      await page.waitForTimeout(1200)
      const data = await page.evaluate(() => {
        const images = [...document.querySelectorAll('.node-card img[src^="media:"]')]
        const visible = images.filter((e) => {
          const r = e.getBoundingClientRect()
          return (
            r.width > 0 &&
            r.height > 0 &&
            r.left < innerWidth &&
            r.right > 0 &&
            r.top < innerHeight &&
            r.bottom > 0
          )
        })
        return {
          screenWidth: Math.round(
            Math.max(0, ...visible.map((e) => e.getBoundingClientRect().width))
          ),
          mounted: images.length,
          visible: visible.length,
          broken: visible.filter((e) => !e.naturalWidth).length,
          original: images.filter((e) => !e.src.includes('?')).length,
          maxWidth: Math.max(0, ...visible.map((e) => e.naturalWidth))
        }
      })
      const memory = await app.evaluate(({ app }) =>
        app
          .getAppMetrics()
          .filter((p) => p.type === 'Tab')
          .reduce((s, p) => s + (p.memory.privateBytes || 0), 0)
      )
      return { ...data, privateKiB: memory }
    }
    let peakPrivateKiB = 0
    let peakGpuKiB = 0
    let sampling = false
    const sample = async () => {
      if (sampling) return
      sampling = true
      try {
        const metrics = await app.evaluate(({ app }) =>
          app.getAppMetrics().map((p) => ({ type: p.type, kib: p.memory.privateBytes || 0 }))
        )
        peakPrivateKiB = Math.max(
          peakPrivateKiB,
          metrics.filter((p) => p.type === 'Tab').reduce((s, p) => s + p.kib, 0)
        )
        peakGpuKiB = Math.max(
          peakGpuKiB,
          metrics.filter((p) => p.type === 'GPU').reduce((s, p) => s + p.kib, 0)
        )
      } finally {
        sampling = false
      }
    }
    let originalRequests = 0
    page.on('request', (request) => {
      if (/^media:/.test(request.url()) && !request.url().includes('?')) originalRequests++
    })
    for (const cache of ['cold', 'warm']) {
      peakPrivateKiB = peakGpuKiB = originalRequests = 0
      const sampler = setInterval(() => sample().catch(() => {}), 250)
      try {
        const start = await read()
        const warmup = Number(process.env.CANVAS_BENCH_SECONDS || 0)
        const measure = async (seconds) =>
          page.evaluate(async (duration) => {
            const screen = document.querySelector('.tl-container')
            const frames = []
            const started = performance.now()
            let last = started,
              i = 0
            while (performance.now() - started < duration * 1000) {
              const now = await new Promise((resolve) => requestAnimationFrame(resolve))
              if (i) frames.push(now - last)
              last = now
              const sign = Math.floor(i / 10) % 2 ? 1 : -1
              if (i % 2 === 0)
                screen.dispatchEvent(
                  new WheelEvent('wheel', {
                    bubbles: true,
                    cancelable: true,
                    clientX: innerWidth / 2,
                    clientY: innerHeight / 2,
                    ctrlKey: true,
                    deltaY: sign * 60
                  })
                )
              i++
            }
            frames.sort((a, b) => a - b)
            return {
              samples: frames.length,
              p95: frames[Math.floor(frames.length * 0.95)],
              p99: frames[Math.floor(frames.length * 0.99)]
            }
          }, seconds)
        const motion = warmup > 0 ? await measure(warmup) : undefined
        const box = await page.evaluate(
          () =>
            [...document.querySelectorAll('.node-card img[src^="media:"]')]
              .map((e) => e.getBoundingClientRect().toJSON())
              .filter((r) => r.width > 0 && r.height > 0)
              .sort(
                (a, b) =>
                  Math.hypot(
                    a.x + a.width / 2 - innerWidth / 2,
                    a.y + a.height / 2 - innerHeight / 2
                  ) -
                  Math.hypot(
                    b.x + b.width / 2 - innerWidth / 2,
                    b.y + b.height / 2 - innerHeight / 2
                  )
              )[0]
        )
        const x = Math.round(box.x + box.width / 2),
          y = Math.round(box.y + box.height / 2)
        const zoom = async (delta) => {
          await page.evaluate(
            ({ x, y, delta }) => {
              const e = document.elementFromPoint(x, y) || document.querySelector('.tl-container')
              e.dispatchEvent(
                new WheelEvent('wheel', {
                  bubbles: true,
                  cancelable: true,
                  clientX: x,
                  clientY: y,
                  ctrlKey: true,
                  deltaY: delta
                })
              )
            },
            { x, y, delta }
          )
          await page.waitForTimeout(190)
        }
        for (let i = 0; i < 9; i++) await zoom(-120)
        await page.waitForTimeout(500)
        const detail = await read()
        for (let i = 0; i < 9; i++) await zoom(120)
        await page.waitForTimeout(500)
        const back = await read()
        // Chromium does not reliably include custom schemes in PerformanceResourceTiming.
        const requests = originalRequests
        await sample()
        console.log(
          JSON.stringify({
            count,
            cache,
            start,
            detail,
            back,
            requests,
            motion,
            peakPrivateKiB,
            peakGpuKiB
          })
        )
        assert.ok(start.visible > 0)
        assert.equal(start.broken + detail.broken + back.broken, 0)
        if (count > 15) {
          assert.equal(start.original, 0)
          assert.ok(detail.original <= detail.visible)
          if (detail.screenWidth >= 1180) assert.ok(detail.maxWidth >= 3840)
        }
      } finally {
        clearInterval(sampler)
      }
      if (!process.env.CANVAS_BENCH_WARM) break
    }
  } finally {
    await mcp?.close()
    await desktop?.app.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
run(Number(process.argv[2] || 50)).catch((e) => {
  console.error(e)
  process.exitCode = 1
})
