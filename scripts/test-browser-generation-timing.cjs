/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Browser demo + isolated fixture requests only. No provider auth, no paid traffic.
const { launchQaBrowser } = require('./qa-browser.cjs')
const { qaOutputPath } = require('./qa-output.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

;(async () => {
  const output = qaOutputPath('qa/generation-timing-' + Date.now())
  fs.mkdirSync(output, { recursive: true })
  const browser = await launchQaBrowser()
  const page = await browser.newPage({ viewport: { width: 1400, height: 940 } })
  const errors = []
  const observations = []
  const external = []
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      if (route.request().method() === 'POST') external.push(url.hostname)
      return route.abort()
    }
    return route.continue()
  })
  try {
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5196')
    await page.evaluate(async () => {
      const { useAppStore } = await import('/src/stores/app.ts')
      if (useAppStore.getState().currentProject) return
      const projects = await window.api.listProjects()
      if (!projects.ok) throw new Error(projects.error.message)
      useAppStore.getState().openProject(projects.data.find((p) => p.id === 'demo'))
    })
    await page.waitForSelector('.tl-canvas')
    await page.waitForFunction(
      async () => !!(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
    )
    page.on('pageerror', (error) => errors.push(error.message))
    const epoch = Date.now()
    const clock = (seconds) => page.clock.setFixedTime(new Date(epoch + seconds * 1000))
    const bar = page.locator('.node-execution-overlay [role="progressbar"]')
    const observe = async (step, elapsed, expected, label) => {
      await clock(elapsed)
      try {
        await page.waitForFunction(
          ({ expected, label }) => {
            const current = document.querySelector('.node-execution-overlay [role="progressbar"]')
            return (
              current?.getAttribute('aria-valuenow') === String(expected) &&
              (!label || current.textContent.includes(label))
            )
          },
          { expected, label },
          { timeout: 5000 }
        )
      } catch (error) {
        console.log(
          'Observed:',
          step,
          await bar.allTextContents(),
          await page.evaluate(() => window.qa?.state())
        )
        throw error
      }
      const value = Number(await bar.getAttribute('aria-valuenow'))
      assert.equal(value, expected)
      // Confirm the rendered fill after the CSS transition, not just the ARIA attribute.
      const measured = await page.waitForFunction(
        (expected) => {
          const track = document.querySelector('.node-execution-overlay .generation-loading-track')
          if (!track?.clientWidth || !track.firstElementChild) return false
          const fill = (100 * track.firstElementChild.offsetWidth) / track.clientWidth
          return Math.abs(fill - expected) < 1.2 && { fill: Math.round(fill * 10) / 10 }
        },
        expected,
        { timeout: 2500 }
      )
      const { fill } = await measured.jsonValue()
      await measured.dispose()
      observations.push({ step, value, fill, text: await bar.textContent() })
    }
    await clock(0)
    await page.evaluate(async () => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      const { useAppStore } = await import('/src/stores/app.ts')
      const { getNodeType } = await import('/src/nodes/registry.tsx')
      const { runNodeManually } = await import('/src/engine/executor.ts')
      const editor = useEditorStore.getState().editor
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      const id = 'shape:eta'
      const projectId = useAppStore.getState().currentProject.id
      const { gateway, workspace } = window.api
      const provider = await gateway.saveProvider({
        name: 'ETA fixture',
        specId: 'toapis',
        baseURL: '',
        apiKey: 'offline-only',
        models: [{ id: 'gpt-image-2', modality: 'image' }]
      })
      if (!provider.ok) throw new Error(provider.error.message)
      const providerKey = provider.data.id
      const modelKey = providerKey + '::gpt-image-2'
      const providers = (await gateway.listProviders()).data
      const addImage = async (runId, resolution, durationMs, account = providerKey) => {
        const write = await workspace.recordImageGenerationTiming({
          runId,
          resolution,
          durationMs,
          imageCount: 1,
          recordedAt: Date.now(),
          providerKey: account,
          modelKey: account + '::gpt-image-2'
        })
        if (!write.ok) throw new Error(write.error.message)
      }
      await addImage('sample-1', '2k', 20_000)
      await addImage('sample-2', '2k', 60_000)
      await addImage('other-tier', '4k', 300_000)
      await addImage('other-account', '2k', 300_000, 'another')
      const spec = getNodeType('image-gen')
      editor.createShape({
        id,
        type: 'node-card',
        x: 350,
        y: 150,
        props: {
          nodeType: 'image-gen',
          title: spec.label,
          ...spec.defaultSize,
          exec: 'running',
          text: 'Offline timing QA',
          config: JSON.stringify({ providerKey, modelKey, resolution: '2k', count: 1 })
        },
        meta: {
          nodeRun: {
            runId: 'preflight',
            startedAt: Date.now() - 100_000,
            estimateOperation: 'image-gen',
            status: 'running',
            inputs: {}
          }
        }
      })
      const localImage = gateway.imageGenerate
      const qa = (window.qa = {
        calls: [],
        state: () => ({
          run: editor.getShape(id)?.meta?.nodeRun,
          calls: qa.calls,
          result: qa.result
        }),
        addImage,
        start: () => {
          qa.result = undefined
          qa.release = undefined
          qa.abort = new AbortController()
          editor.updateShape({
            id,
            type: 'node-card',
            props: { exec: 'idle' },
            meta: { nodeRun: null }
          })
          qa.running = runNodeManually(
            editor,
            projectId,
            providers,
            id,
            undefined,
            undefined,
            undefined,
            { abortSignal: qa.abort.signal }
          ).then((r) => {
            qa.result = r
            return r
          })
        },
        synthetic: async (operation, features, durationMs) => {
          const sampleId = 'sample-' + operation
          const route = {
            providerKey: 'channel',
            modelKey: 'channel::' + operation,
            operation,
            ...features
          }
          await workspace.recordGenerationTiming({
            ...route,
            durationMs,
            sampleId,
            recordedAt: Date.now()
          })
          await workspace.recordGenerationTiming({
            ...route,
            providerKey: 'other',
            modelKey: 'other::' + operation,
            durationMs: 500_000,
            sampleId: 'other-' + sampleId,
            recordedAt: Date.now()
          })
          const spec = getNodeType(operation)
          editor.updateShape({
            id,
            type: 'node-card',
            props: {
              exec: 'running',
              nodeType: operation,
              title: spec.label,
              ...spec.defaultSize,
              config: spec.initialConfig || ''
            },
            meta: {
              nodeRun: {
                runId: sampleId,
                estimateOperation: operation,
                estimateFeatures: features,
                startedAt: Date.now(),
                estimateStartedAt: Date.now(),
                status: 'running',
                inputs: {},
                estimateModelKey: route.modelKey,
                estimateProviderKey: route.providerKey
              }
            }
          })
        },
        end: (exec) => {
          editor.updateShape({ id, type: 'node-card', props: { exec } })
        }
      })
      gateway.imageGenerate = async (request) => {
        qa.calls.push([request.providerId === providerKey, request.modelId, request.resolution])
        const verdict = await new Promise((resolve) => {
          qa.release = resolve
        })
        if (verdict === 'fail')
          return { ok: false, error: { code: 'INVALID_INPUT', message: 'offline fixture' } }
        // The browser mock renders synthetic pixels for a nonexistent provider.
        return localImage({ ...request, providerId: 'no-network' })
      }
    })
    await observe('preflight', 0, 0, '等待开始')
    const start = async () => {
      await page.evaluate(() => window.qa.start())
      await page.waitForFunction(() => !!window.qa.release || !!window.qa.result)
      const state = await page.evaluate(() => window.qa.state())
      assert.equal(state.result, undefined, JSON.stringify(state.result))
      assert.deepEqual(state.calls.at(-1), [true, 'gpt-image-2', '2k'])
    }
    const finish = async (verdict) => {
      const result = await page.evaluate(async (outcome) => {
        if (outcome === 'cancel') window.qa.abort.abort()
        window.qa.release(outcome)
        return await window.qa.running
      }, verdict)
      await bar.waitFor({ state: 'detached' })
      return result
    }
    await start()
    await observe('image: start', 0, 0, '预估剩余')
    await observe('image: quarter', 10, 25)
    assert.equal((await page.evaluate(() => window.qa.state())).run.estimateDurationMs, 40_000)
    await page.evaluate(() => window.qa.addImage('sibling', '2k', 400_000))
    await observe('image: same estimate after sibling completion', 20, 50)
    await page
      .locator('.node-execution-overlay .generation-loading-card')
      .screenshot({ path: path.join(output, 'image-half.png') })
    // Evict the in-memory cache and remount while history IPC is unavailable.
    // The same execution must keep its saved 40s estimate and slope.
    await page.evaluate(async () => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      const { frozenGenerationEstimate } = await import('/src/canvas/generation-time-estimate.ts')
      const editor = useEditorStore.getState().editor
      for (let i = 0; i < 260; i++)
        await frozenGenerationEstimate(editor, 'other-run-' + i, async () => 1)
      window.qa.end('idle')
      window.qa.readHistory = window.api.workspace.getImageGenerationTimings
      window.api.workspace.getImageGenerationTimings = () => new Promise(() => {})
    })
    await bar.waitFor({ state: 'detached' })
    await page.evaluate(() => window.qa.end('running'))
    await observe('image: after remount with history offline', 20, 50)
    await page.evaluate(() => {
      window.api.workspace.getImageGenerationTimings = window.qa.readHistory
    })
    await observe('image: three quarters', 30, 75)
    await observe('image: hits ETA', 40, 99, '已超出预估')
    await observe('image: still active', 90, 99, '已超出预估')
    await page
      .locator('.node-execution-overlay .generation-loading-card')
      .screenshot({ path: path.join(output, 'image-overdue.png') })
    assert.equal((await finish('success')).status, 'done')
    await page.waitForFunction(
      async () => (await window.api.workspace.getImageGenerationTimings()).data.length === 6
    )
    await clock(91)
    await start()
    await observe('image: new run gets updated mean', 119.5, 20)
    assert.equal((await finish('fail')).status, 'failed')
    await clock(121)
    await start()
    await observe('image: before abort', 149.5, 20)
    assert.notEqual((await finish('cancel')).status, 'done')
    const completed = await page.evaluate(async () =>
      (await window.api.workspace.getImageGenerationTimings()).data.filter((s) =>
        s.runId.startsWith('asset-')
      )
    )
    assert.deepEqual(
      completed.map((s) => [s.resolution, s.imageCount, s.durationMs]),
      [['2k', 1, 90_000]]
    )
    for (const [index, operation, features] of [
      [0, 'speech', { mode: 'volc', textUnits: 100 }],
      [1, 'video', { mode: 'reference', resolution: '720p', targetDurationSec: 5 }],
      [2, 'image-edit', { resolution: '4k' }]
    ]) {
      const begin = 160 + index * 80
      await clock(begin)
      await page.evaluate(
        ({ operation, features }) => window.qa.synthetic(operation, features, 20_000),
        { operation, features }
      )
      await observe(operation + ': half', begin + 10, 50)
      await observe(operation + ': overdue', begin + 60, 99, '已超出预估')
      await page.evaluate(() => window.qa.end('cancelled'))
      await bar.waitFor({ state: 'detached' })
    }
    await clock(410)
    await page.evaluate(async () => {
      window.api.workspace.getGenerationTimings = () => new Promise(() => {})
      await window.qa.synthetic('speech', { mode: 'volc', textUnits: 50 }, 20_000)
    })
    await observe('speech: stalled timing IPC uses length fallback', 417, 50)
    await page.evaluate(() => window.qa.end('failed'))
    await bar.waitFor({ state: 'detached' })
    assert.deepEqual(external, [])
    assert.deepEqual(errors, [])
    const report = {
      observations,
      realExecutorStarts: 3,
      storedImageSamples: completed.length,
      externalSubmissions: external.length,
      errors
    }
    fs.writeFileSync(path.join(output, 'timing.json'), JSON.stringify(report, null, 2))
    console.log('Generation timing passed:', output, JSON.stringify(report))
  } finally {
    await browser.close()
  }
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
