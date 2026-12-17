/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
/**
 * B0 native desktop canvas benchmark. Real unpackaged production/QA build, trusted
 * Electron/CDP input, independent verification of UI movement and disk persistence.
 * See docs/CANVAS_PERFORMANCE_BENCHMARK.md. Does not call models or require a license file.
 */
const assert = require('node:assert/strict')
const { _electron } = require('playwright')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { createWriteStream, existsSync } = require('node:fs')
const { mkdtemp, mkdir, readFile, readdir, rm, writeFile } = require('node:fs/promises')
const { cpus, release, totalmem, tmpdir } = require('node:os')
const { dirname, join, resolve } = require('node:path')
const { once } = require('node:events')
const { pipeline } = require('node:stream/promises')
const { Readable } = require('node:stream')
const { createGzip } = require('node:zlib')
const { setTimeout: sleep } = require('node:timers/promises')
const { SCENARIOS, ANCHOR, REFERENCE, createFixture, hash } = require('./canvas-perf-fixtures.cjs')
const { qaOutputPath } = require('./qa-output.cjs')

const TIER_SIZES = [50, 200, 500, 1000, 1500, 2000, 3000, 5000]
const WINDOW = { width: 1280, height: 800 }
const ORDER = ['drag', 'pan', 'zoom']
const ROUND = (n) => Math.round(n * 100) / 100
const LOG_PREFIX = '[canvas-b0]'
const SCHEMA_VERSION = 1

function options(argv) {
  const values = new Map()
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (['--software-rendering', '--screenshots'].includes(key)) {
      assert.ok(!values.has(key), `duplicate ${key}`)
      values.set(key, true)
    } else {
      assert.ok(['--app-root', '--build', '--sizes', '--scenarios', '--repeat', '--frames', '--out',
        '--seed', '--trace', '--expect-commit', '--run-label', '--hz'].includes(key), `unknown option ${key}`)
      assert.ok(!values.has(key) && argv[i + 1] && !argv[i + 1].startsWith('--'), `invalid ${key}`)
      values.set(key, argv[++i])
    }
  }
  const build = values.get('--build') ?? 'production'
  assert.ok(['production', 'qa'].includes(build), 'build type must be production or qa')
  const sizes = values.has('--sizes') ? values.get('--sizes').split(',').map(Number) : TIER_SIZES
  const scenarios = values.has('--scenarios') ? values.get('--scenarios').split(',') : ['sparse']
  assert.ok(sizes.length > 0 && sizes.every(n => Number.isInteger(n) && n >= 12 && n <= 10000))
  assert.ok(scenarios.length > 0 && scenarios.every(s => SCENARIOS.includes(s)))
  assert.equal(new Set(sizes).size, sizes.length)
  assert.equal(new Set(scenarios).size, scenarios.length)
  const repeat = Number(values.get('--repeat') ?? 3)
  const inputs = Number(values.get('--frames') ?? 360)
  const seed = Number(values.get('--seed') ?? 571926)
  const hz = Number(values.get('--hz') ?? 60)
  assert.ok(Number.isInteger(repeat) && repeat >= 1 && repeat <= 30)
  assert.ok(Number.isInteger(inputs) && inputs >= 12 && inputs <= 1200)
  assert.ok(Number.isInteger(hz) && hz >= 10 && hz <= 120)
  assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff)
  return {
    appRoot: resolve(values.get('--app-root') ?? resolve(__dirname, '..')),
    build, sizes, scenarios, repeat, inputs, seed, hz,
    out: values.get('--out') ? resolve(values.get('--out')) : qaOutputPath('qa/canvas-b0/report.json'),
    trace: values.has('--trace') ? resolve(values.get('--trace')) : null,
    software: values.has('--software-rendering'),
    screenshots: values.has('--screenshots'),
    expectCommit: values.get('--expect-commit'),
    runLabel: values.get('--run-label') ?? null
  }
}

async function artifactInfo(appRoot, opts) {
  const paths = ['package.json', 'out/main/index.js', 'out/preload/index.js', 'out/renderer/index.html']
  assert.ok(paths.every(p => existsSync(join(appRoot, p))), 'build the requested Electron app root first')
  const qaEntry = existsSync(join(appRoot, 'out/main/agent-flow-c0.js'))
  assert.equal(qaEntry, opts.build === 'qa', 'built output does not match requested mode')
  const digests = {}
  for (const d of ['out/main', 'out/preload', 'out/renderer']) {
    const queue = [d]
    while (queue.length) {
      for (const dirent of await readdir(join(appRoot, queue[0]), { withFileTypes: true })) {
        const relative = join(queue[0], dirent.name)
        if (dirent.isDirectory()) queue.push(relative)
        else if (dirent.isFile()) paths.push(relative)
      }
      queue.shift()
    }
  }
  for (const p of [...new Set(paths)].sort()) {
    digests[p.replaceAll('\\', '/')] = createHash('sha256').update(await readFile(join(appRoot, p))).digest('hex')
  }
  const git = (...args) => {
    try { return execFileSync('git', args, { cwd: appRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() }
    catch { return null }
  }
  const commit = git('rev-parse', 'HEAD')
  if (opts.expectCommit) assert.ok(commit?.startsWith(opts.expectCommit), `unexpected app commit: ${commit}`)
  return {
    mode: opts.build, tree: git('rev-parse', 'HEAD^{tree}'), commit,
    sourceChanges: git('status', '--porcelain', '--', 'src', 'packages', 'electron.vite.config.ts',
      'package.json', 'pnpm-lock.yaml', 'package-lock.json'),
    rendererAssetHash: hash(Object.entries(digests).filter(([p]) => p.startsWith('out/renderer/'))),
    sha256: hash(digests), digests
  }
}

function percentile(numbers, p) {
  const sorted = [...numbers].sort((a, b) => a - b)
  if (!sorted.length) return null
  return ROUND(sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)])
}

function metrics(samples, timestamps, renderer, driver, facts, hz = 60) {
  // Use the rAF frame timestamp (vs a Date.now timer) and retain the raw samples.
  const elapsed = samples.reduce((sum, x) => sum + x, 0)
  const activeMs = renderer.input.length > 1 ? renderer.input.at(-1).deliveredMs - renderer.input[0].deliveredMs : 0
  const latenessP95 = percentile(driver.map(d => d.lateMs), 0.95)
  return {
    samples: samples.length,
    avgFps: elapsed > 0 ? ROUND(samples.length * 1000 / elapsed) : null,
    p50Ms: percentile(samples, 0.5), p95Ms: percentile(samples, 0.95), p99Ms: percentile(samples, 0.99),
    maxMs: percentile(samples, 1), over16_7ms: samples.filter(n => n > 16.7).length,
    over33_3ms: samples.filter(n => n > 33.3).length, over50ms: samples.filter(n => n > 50).length,
    activeDurationMs: ROUND(activeMs), handledInputHz: activeMs > 0 ? ROUND((renderer.input.length - 1) * 1000 / activeMs) : null,
    trustedInputCount: renderer.input.length, observedCommandCount: driver.length,
    eventToNextRafP95Ms: percentile(renderer.input.map(i => i.rafMs).filter(Number.isFinite), 0.95),
    driverLatenessP95Ms: latenessP95,
    longTasks: renderer.longTasks, input: renderer.input, driver,
    rawFrameIntervalsMs: samples, rawRafTimestampsMs: timestamps,
    acceptedForComparison: samples.length >= 300 && renderer.input.length >= driver.length * 0.75 &&
      latenessP95 !== null && latenessP95 <= 1000 / hz,
    facts
  }
}

async function waitFor(test, timeout, label) {
  const deadline = performance.now() + timeout
  do {
    const outcome = await test()
    if (outcome) return outcome
    await sleep(66)
  } while (performance.now() < deadline)
  throw new Error(`timeout: ${label}`)
}

async function startSampling(page, kind) {
  await page.evaluate(async (kind) => {
    const S = {
      started: performance.now(), ticks: [], input: [], longTasks: [], raf: 0, active: true,
      relevant: kind === 'drag' ? 'pointermove' : 'wheel',
      mark: `canvas-b0-${kind}`
    }
    const cameraLayer = kind === 'drag' ? null : document.querySelector('.canvas-host .tl-canvas .tl-shapes')
    const camera = []
    performance.mark(S.mark + '-start')
    const onInput = (event) => {
      if (!event.isTrusted || (kind === 'drag' ? !event.buttons : !!event.ctrlKey !== (kind === 'zoom'))) return
      const stamp = performance.now()
      const row = {
        eventTimeMs: event.timeStamp, deliveredMs: stamp, rafMs: null,
        x: event.clientX, y: event.clientY, dx: event.deltaX, dy: event.deltaY,
        control: !!event.ctrlKey
      }
      S.input.push(row)
      requestAnimationFrame(() => { row.rafMs = performance.now() - stamp })
    }
    window.addEventListener(S.relevant, onInput, { capture: true, passive: true })
    let observer
    if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
      observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) S.longTasks.push({ startMs: entry.startTime, durationMs: entry.duration })
      })
      observer.observe({ type: 'longtask' })
    }
    const tick = (timestamp) => {
      S.ticks.push(timestamp)
      if (cameraLayer) camera.push(cameraLayer.style.transform)
      if (S.active) S.raf = requestAnimationFrame(tick)
    }
    S.raf = requestAnimationFrame(tick)
    S.stop = () => {
      S.active = false
      cancelAnimationFrame(S.raf)
      if (observer) {
        for (const entry of observer.takeRecords()) S.longTasks.push({ startMs: entry.startTime, durationMs: entry.duration })
        observer.disconnect()
      }
      window.removeEventListener(S.relevant, onInput, true)
      performance.mark(S.mark + '-stop')
      return { ticks: S.ticks, input: S.input, longTasks: S.longTasks, camera }
    }
    window.__canvasB0Sample = S
    await new Promise(requestAnimationFrame)
  }, kind)
}

async function settle(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}

async function startTrace(session) {
  await session.send('Tracing.start', {
    categories: '-*,devtools.timeline,blink.user_timing,input,benchmark,cc',
    transferMode: 'ReturnAsStream'
  })
}

async function stopTrace(session, output) {
  const ready = once(session, 'Tracing.tracingComplete')
  await session.send('Tracing.end')
  const [{ stream }] = await ready
  async function* chunks() {
    try {
      while (true) {
        const result = await session.send('IO.read', { handle: stream, size: 524288 })
        yield Buffer.from(result.data, result.base64Encoded ? 'base64' : 'utf8')
        if (result.eof) return
      }
    } finally {
      await session.send('IO.close', { handle: stream }).catch(() => {})
    }
  }
  await pipeline(Readable.from(chunks()), createGzip(), createWriteStream(output, { flags: 'wx' }))
}

async function geometry(page) {
  return await page.evaluate(({ anchor, reference }) => {
    const host = document.querySelector('.canvas-host[data-perf-tier]')
    const canvas = host?.querySelector('.tl-canvas')
    if (!host || !canvas) return null
    const rect = (el) => {
      if (!el) return null
      const { x, y, width, height } = el.getBoundingClientRect()
      return { x, y, width, height }
    }
    const card = (id) => host.querySelector(`.node-card-wrap[data-node-id="${id}"]`)
    const primary = card(anchor), control = card(reference)
    const icon = primary?.querySelector('.node-header .node-icon')
    const viewport = rect(canvas)
    const safe = (x, y) => {
      const hit = document.elementFromPoint(x, y)
      return !!hit?.closest('.tl-canvas') && !hit.closest(
        '.node-card-wrap, .port-dot, .node-palette, .side-panel, .chat-side-panel, button, .data-edge-hit'
      )
    }
    let wheelPoint = null
    for (const [fx, fy] of [[0.75, 0.48], [0.65, 0.55], [0.52, 0.5], [0.86, 0.37], [0.88, 0.48], [0.6, 0.65]]) {
      const x = Math.round(viewport.x + viewport.width * fx)
      const y = Math.round(viewport.y + viewport.height * fy)
      if (safe(x, y)) { wheelPoint = { x, y }; break }
    }
    const iconRect = rect(icon)
    const dragPoint = iconRect && {
      x: Math.round(iconRect.x + iconRect.width / 2), y: Math.round(iconRect.y + iconRect.height / 2)
    }
    return {
      viewport,
      cssViewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, visible: document.visibilityState },
      tier: Number(host.dataset.perfTier), actualVisibleEdgePaths: host.querySelectorAll('.data-edge-visible').length,
      visibleCardIds: Array.from(host.querySelectorAll('.node-card-wrap[data-node-id]')).filter(el => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && r.left < viewport.x + viewport.width &&
          r.right > viewport.x && r.top < viewport.y + viewport.height && r.bottom > viewport.y
      }).map(el => el.getAttribute('data-node-id')).sort(),
      mountedCards: host.querySelectorAll('.node-card').length,
      dormantCards: host.querySelectorAll('.node-card-dormant-shell').length,
      totalDomElements: document.getElementsByTagName('*').length,
      anchor: rect(primary), reference: rect(control), wheelPoint, dragPoint,
      dragHit: dragPoint && document.elementFromPoint(dragPoint.x, dragPoint.y)
        ?.closest('.node-card-wrap')?.getAttribute('data-node-id')
    }
  }, { anchor: ANCHOR, reference: REFERENCE })
}

async function verifyGesture(kind, page, cdp, opts) {
  const before = await geometry(page)
  assert.ok(before?.anchor && before?.reference)
  const point = kind === 'drag' ? before.dragPoint : before.wheelPoint
  assert.ok(point, `no interactive surface for ${kind}`)
  if (kind === 'pan') await page.mouse.click(point.x, point.y) // clear drag selection before wheel routing
  if (kind === 'drag') {
    assert.equal(before.dragHit, ANCHOR, 'pointer hit must be the intended rendered card')
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 })
  }
  await startSampling(page, kind)
  const driver = [], deliveries = []
  let dispatchError
  let finalDrag = point
  const started = performance.now()
  try {
    for (let i = 0; i < opts.inputs; i++) {
      const scheduled = started + i * (1000 / opts.hz)
      const delay = scheduled - performance.now()
      if (delay > 1) await sleep(delay)
      const sent = performance.now()
      let event
      if (kind === 'drag') {
        const p = (i + 1) / opts.inputs
        // Oscillate and finish exactly at +88,+20 CSS px (not zero).
        finalDrag = { x: point.x + p * 88, y: point.y + Math.sin(p * Math.PI * 4) * 12 + p * 20 }
        event = { type: 'mouseMoved', ...finalDrag, button: 'left', buttons: 1 }
      } else {
        // Keep overlap and camera walk similar at every project size; +/- 2% zoom
        // is paired multiplicatively so a long run does not drive into a clamp.
        const sign = kind === 'zoom' ? (i % 12 < 6 ? 1 : -1) : i % 2 === 0 ? 1 : -1
        const deltaY = kind === 'pan' ? (i === opts.inputs - 1 ? -48 : 32 * sign)
          : (i === opts.inputs - 1 ? -6 : sign > 0 ? -1 : (1 - 1 / 1.02) * 50)
        event = { type: 'mouseWheel', ...point, deltaX: 0, deltaY, modifiers: kind === 'zoom' ? 2 : 0 }
      }
      const sample = { sentMs: ROUND(sent - started), lateMs: ROUND(Math.max(0, sent - scheduled)), acknowledgedMs: null }
      driver.push(sample)
      // Wait for the absolute input schedule, never for a renderer frame/ack.
      // Chromium may coalesce, which is reported rather than hidden.
      deliveries.push(cdp.send('Input.dispatchMouseEvent', event).then(() => {
        sample.acknowledgedMs = ROUND(performance.now() - started)
      }, error => { dispatchError ??= error }))
    }
    await Promise.all(deliveries)
    if (dispatchError) throw dispatchError
  } finally {
    if (kind === 'drag') await cdp.send('Input.dispatchMouseEvent',
      { type: 'mouseReleased', ...finalDrag, button: 'left', buttons: 0, clickCount: 1 })
  }
  await settle(page)
  const raw = await page.evaluate(() => {
    const result = window.__canvasB0Sample.stop()
    delete window.__canvasB0Sample
    return result
  })
  assert.ok(raw.input.length > 0, `${kind} did not deliver any trusted renderer input`)
  const after = await geometry(page)
  assert.ok(after?.anchor && after?.reference)
  const dx = ROUND(after.anchor.x - before.anchor.x)
  const dy = ROUND(after.anchor.y - before.anchor.y)
  const refDx = ROUND(after.reference.x - before.reference.x)
  const refDy = ROUND(after.reference.y - before.reference.y)
  const zoom = ROUND(after.anchor.width / before.anchor.width)
  const recordedZ = raw.camera.map(t => Number(t.match(/^scale\(([^)]+)\)/)?.[1])).filter(Number.isFinite)
  const cameraScaleRange = recordedZ.length ? [Math.min(...recordedZ), Math.max(...recordedZ)] : null
  const cameraTransformChanges = raw.camera.slice(1).filter((transform, i) => transform !== raw.camera[i]).length
  let behaviorError
  try {
  if (kind === 'drag') {
    assert.ok(Math.abs(dx - 88) <= 8 && Math.abs(dy - 20) <= 8, `drag delta was (${dx}, ${dy}); expected (+88,+20)`)
    assert.ok(Math.abs(refDx) < 1 && Math.abs(refDy) < 1, 'drag moved the camera/reference')
  } else if (kind === 'pan') {
    assert.ok(Math.abs(dy) > 8, `wheel pan did not move the camera: ${dy}`)
    assert.ok(Math.abs(dy - refDy) < 1 && Math.abs(dx - refDx) < 1 && Math.abs(zoom - 1) < 0.02,
      `pan changed relative card or scale: ${dy} ${refDy} ${zoom}`)
  } else {
    const widthRatio = after.anchor.width / before.anchor.width
    assert.ok(cameraScaleRange && cameraScaleRange[1] - cameraScaleRange[0] > 0.035,
      `Ctrl+wheel did not produce a visible scale excursion: ${cameraScaleRange}`)
    const invariantError = Math.max(
      Math.abs(after.anchor.x - point.x - (before.anchor.x - point.x) * widthRatio),
      Math.abs(after.anchor.y - point.y - (before.anchor.y - point.y) * widthRatio)
    )
    assert.ok(invariantError < 5, `zoom cursor anchor moved by ${invariantError}px`)
  }
  } catch (error) { behaviorError = String(error?.message ?? error) }
  const ticks = raw.ticks.filter(t => t >= raw.input[0].deliveredMs && t <= raw.input.at(-1).deliveredMs)
  const samples = ticks.slice(1).map((t, i) => ROUND(t - ticks[i])).filter(n => Number.isFinite(n) && n > 0)
  assert.ok(samples.length >= 3, `insufficient visible ${kind} animation samples: ${samples.length}`)
  return { ...metrics(samples, ticks, raw, driver,
    { before, after, point, dx, dy, refDx, refDy, zoom, cameraScaleRange, cameraTransformChanges }, opts.hz),
    rawCameraTransforms: raw.camera, behaviorError }
}

async function appMemory(app) {
  return await app.evaluate(({ app }) => app.getAppMetrics().map(proc => ({
    type: proc.type, workingSetKB: proc.memory.workingSetSize ?? null,
    peakWorkingSetKB: proc.memory.peakWorkingSetSize ?? null,
    privateKB: proc.memory.privateBytes ?? null, cpuPercent: proc.cpu.percentCPUUsage
  })))
}

async function runRow(opts, scenario, count, repetition, fixture) {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-b0-'))
  const prefix = `${scenario}-${count}-r${repetition}`
  const env = { ...process.env, CANVAS_DATA_DIR: join(dir, 'data'),
    XDG_CONFIG_HOME: join(dir, 'config'), XDG_CACHE_HOME: join(dir, 'cache'),
    XDG_DATA_HOME: join(dir, 'share'), HOME: dir, USERPROFILE: dir, APPDATA: join(dir, 'roaming'),
    LOCALAPPDATA: join(dir, 'local'), CANVAS_LICENSE_DEV_BYPASS: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  delete env.CANVAS_OWNER
  delete env.CANVAS_DISTRIBUTION
  delete env.CANVAS_AGENT_PROBE_KEY
  delete env.CANVAS_AGENT_PROBE_MODEL
  const executablePath = process.env.ELECTRON_OVERRIDE_DIST_PATH
    ? join(process.env.ELECTRON_OVERRIDE_DIST_PATH, process.platform === 'win32' ? 'electron.exe' : 'electron')
    : require('electron')
  const args = [opts.appRoot, '--proxy-server=http://127.0.0.1:1']
  if (opts.software) args.push('--disable-gpu')
  let app, page, cdp, tracing = false
  const row = {
    scenario, count, repetition, fixture: {
      sha256: fixture.hash, bytes: fixture.bytes, edges: fixture.edgeCount, records: fixture.recordCount,
      prefix: fixture.fixedPrefix
    }, status: 'running', phase: 'launch', pageErrors: []
  }
  try {
    app = await _electron.launch({ executablePath, args, env, timeout: 60000 })
    page = await app.firstWindow({ timeout: 60000 })
    page.setDefaultTimeout(30000)
    page.on('pageerror', error => row.pageErrors.push(String(error).slice(0, 500)))
    await page.waitForFunction(() => typeof window.api?.openProject === 'function' && !!document.querySelector('.project-home'))
    assert.ok(page.url().startsWith('file://'), `non-built render path: ${page.url()}`)
    const runtime = await app.evaluate(({ app, BrowserWindow }, viewport) => {
      const win = BrowserWindow.getAllWindows()[0]
      win.setSize(viewport.width, viewport.height)
      win.show()
      win.focus()
      win.webContents.setZoomFactor(1)
      return { electron: process.versions.electron, chromium: process.versions.chrome,
        actualWindow: win.getSize(), gpuStatus: app.getGPUFeatureStatus(), packaged: app.isPackaged }
    }, WINDOW)
    row.runtime = runtime
    assert.equal(runtime.packaged, false, 'expected unpackaged native build')
    assert.deepEqual(runtime.actualWindow, [WINDOW.width, WINDOW.height], 'native dimensions differ')
    row.phase = 'seed'
    const seed = await page.evaluate(async ({ name, data }) => {
      const project = await window.api.createProject({ name })
      if (!project.ok || !project.data) return { project }
      const save = await window.api.saveProject({ id: project.data.id,
        expectedGraphVersion: project.data.graphVersion, ...data })
      return { project, save }
    }, { name: fixture.name, data: fixture.data })
    assert.ok(seed.project.ok && seed.save?.ok && seed.save.data, JSON.stringify(seed))
    const id = seed.project.data.id
    row.seedVersion = seed.save.data.graphVersion
    await page.reload({ waitUntil: 'domcontentloaded' })
    const project = page.getByRole('button', { name: '打开项目 ' + fixture.name, exact: true })
    await project.waitFor()
    row.phase = 'open'
    await page.evaluate(name => {
      document.addEventListener('click', (event) => {
        if (event.isTrusted && event.target.closest('button')?.getAttribute('aria-label') === name)
          performance.mark('canvas-b0-open-click')
      }, { capture: true, once: true })
    }, '打开项目 ' + fixture.name)
    await project.click()
    await page.locator(`.node-card-wrap[data-node-id="${ANCHOR}"]`).waitFor({ state: 'visible', timeout: 90000 })
    await settle(page)
    row.firstInteractiveMs = ROUND(await page.evaluate(() =>
      performance.now() - (performance.getEntriesByName('canvas-b0-open-click')[0]?.startTime ?? 0)))
    assert.ok(await page.evaluate(() => performance.getEntriesByName('canvas-b0-open-click').length === 1),
      'missing trusted project activation marker')
    await sleep(350)
    row.initialSurface = await geometry(page)
    assert.ok(row.initialSurface.anchor && row.initialSurface.reference)
    assert.equal(row.initialSurface.cssViewport.visible, 'visible')
    assert.equal(row.initialSurface.cssViewport.dpr, 1, 'requested DPR=1 requires OS scale 1')
    assert.ok(row.initialSurface.actualVisibleEdgePaths > 0, 'missing rendered real SVG edges')
    row.memoryBefore = await appMemory(app)
    cdp = await page.context().newCDPSession(page)
    if (opts.trace) {
      await startTrace(cdp)
      tracing = true
    }
    row.actions = {}
    for (const kind of ORDER) {
      row.phase = kind
      row.actions[kind] = await verifyGesture(kind, page, cdp, opts)
      assert.equal(row.actions[kind].behaviorError, undefined, row.actions[kind].behaviorError)
    }
    if (tracing) {
      tracing = false
      await stopTrace(cdp, join(opts.trace, prefix + '.json.gz'))
      row.trace = prefix + '.json.gz'
    }
    row.memoryAfter = await appMemory(app)
    row.phase = 'save'
    const observed = await waitFor(async () => {
      const result = await page.evaluate(async ({ id, anchor }) => {
        const file = await window.api.openProject(id)
        if (!file.ok || !file.data) return null
        const node = file.data.nodes.find(node => node.id === anchor)
        return { x: node?.x, y: node?.y, graphVersion: file.data.meta.graphVersion,
          nodes: file.data.nodes.length, edges: file.data.edges.length,
          records: Object.keys(file.data.tldrawSnapshot?.store ?? {}).length }
      }, { id, anchor: ANCHOR })
      const expected = fixture.data.graph.nodes[0]
      return result && result.graphVersion > row.seedVersion &&
        Math.abs((result.x - expected.x) - 88) <= 8 && Math.abs((result.y - expected.y) - 20) <= 8 ? result : null
    }, 20000, 'drag must be flushed by real autosave and read back via preload')
    assert.equal(observed.nodes, count, 'persisted nodes changed')
    assert.equal(observed.edges, fixture.edgeCount, 'persisted edges changed')
    row.autoSaved = observed
    // IPC roundtrip is separate from gesture timing, and uses the exact persisted snapshot.
    row.asyncSave = await page.evaluate(async id => {
      const reply = await window.api.openProject(id)
      if (!reply.ok || !reply.data) return null
      const file = reply.data
      const graph = { nodes: file.nodes, edges: file.edges, groups: file.groups }
      const bytes = new Blob([JSON.stringify(file.tldrawSnapshot)]).size
      const t0 = performance.now()
      const res = await window.api.saveProject({ id, graph,
        expectedGraphVersion: file.meta.graphVersion, tldrawSnapshot: file.tldrawSnapshot })
      return { ok: res.ok && !!res.data, ms: performance.now() - t0, bytes }
    }, id)
    assert.equal(row.asyncSave?.ok, true)
    row.phase = 'reopen'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => !!document.querySelector('.project-home,.canvas-page'))
    if (await page.locator('.project-home').isVisible()) await project.click()
    await page.locator(`.node-card-wrap[data-node-id="${ANCHOR}"]`).waitFor({ timeout: 90000 })
    const disk = await page.evaluate(async ({ id, anchor }) => {
      const reopened = await window.api.openProject(id)
      if (!reopened.ok || !reopened.data) return null
      const saved = reopened.data.nodes.find(node => node.id === anchor)
      return { x: saved?.x, y: saved?.y, nodes: reopened.data.nodes.length, edges: reopened.data.edges.length }
    }, { id, anchor: ANCHOR })
    assert.deepEqual(disk, { x: observed.x, y: observed.y, nodes: count, edges: fixture.edgeCount })
    row.reopened = true
    row.runtime.webgl = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl')
      if (!gl) return null
      const ext = gl.getExtension('WEBGL_debug_renderer_info')
      return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER))
    })
    assert.deepEqual(row.pageErrors, [], 'renderer page errors')
    row.phase = 'complete'
    row.status = 'passed'
  } catch (error) {
    row.status = 'failed'
    row.error = String(error?.stack ?? error).slice(0, 2200)
    if (tracing && cdp) {
      row.trace = prefix + '-failed.json.gz'
      await stopTrace(cdp, join(opts.trace, row.trace)).catch(() => {})
    }
  } finally {
    if (opts.screenshots && page) {
      const screenshot = prefix + (row.status === 'passed' ? '' : '-failed') + '.png'
      await page.screenshot({ path: join(dirname(opts.out), screenshot), timeout: 5000 }).catch(() => {})
      if (existsSync(join(dirname(opts.out), screenshot))) row.screenshot = screenshot
    }
    if (app) await app.close().catch(() => {})
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
  return row
}

async function main() {
  const opts = options(process.argv.slice(2))
  await mkdir(dirname(opts.out), { recursive: true })
  if (opts.trace) await mkdir(opts.trace, { recursive: true })
  const artifact = await artifactInfo(opts.appRoot, opts)
  const report = {
    schemaVersion: SCHEMA_VERSION, createdAt: new Date().toISOString(),
    benchmark: 'native-unpackaged-build-canvas-b0', artifact,
    protocol: {
      scenarioOrder: opts.scenarios, sizes: opts.sizes, repetitions: opts.repeat, seed: opts.seed,
      driver: 'absolute-clock-scheduled CDP, await batch acknowledgements at end', inputsPerGesture: opts.inputs, fixedScheduleHz: opts.hz, window: WINDOW, dpr: 1,
      softwareRenderingRequested: opts.software, tracingEnabled: !!opts.trace,
      runLabel: opts.runLabel, isolation: 'new native electron app and independent temporary user data per row',
      percentile: 'nearest rank', latency: 'trusted event handler arrival to next rAF callback, not physical paint'
    },
    host: { platform: process.platform, arch: process.arch, release: release(), ramBytes: totalmem(),
      cpuCountVisible: cpus().length, cpu: cpus()[0]?.model ?? null, node: process.version },
    results: []
  }
  const save = () => writeFile(opts.out, JSON.stringify(report, null, 2) + '\n')
  const run = async () => {
    // Repetitions alternate ascending/descending pairs; exact matrix recorded.
    for (let i = 0; i < opts.repeat; i++) {
      const scenarios = i % 2 ? [...opts.scenarios].reverse() : opts.scenarios
      const sizes = i % 2 ? [...opts.sizes].reverse() : opts.sizes
      for (const scenario of scenarios) for (const count of sizes) {
        const fixture = createFixture(count, scenario, opts.seed)
        const row = await runRow(opts, scenario, count, i + 1, fixture)
        report.results.push(row)
        await save()
        process.stderr.write(`${LOG_PREFIX} ${scenario} ${count} r${i + 1}: ${row.status} @ ${row.phase}` +
          (row.status === 'passed' ? ' p95ms ' + ORDER.map(a => row.actions[a].p95Ms).join('/') : ' ' + row.error.split('\n')[0]) + '\n')
        if (row.status !== 'passed') process.exitCode = 1
      }
    }
  }
  try { await run() } finally { await save() }
}
if (require.main === module) {
  main().catch(error => { process.stderr.write(String(error?.stack ?? error) + '\n'); process.exitCode = 1 })
}
module.exports = { options, percentile, metrics, artifactInfo }
