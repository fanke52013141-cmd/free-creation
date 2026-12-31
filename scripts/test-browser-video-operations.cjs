/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Run against the browser demo with isolated in-memory project data.
const { launchQaBrowser } = require('./qa-browser.cjs')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')

async function main() {
  const browser = await launchQaBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1715, height: 917 } })
    await page.goto(process.env.BROWSER_ORIGIN || 'http://127.0.0.1:5202')
    await page.waitForSelector('.tl-canvas')
    const videoData = `data:video/mp4;base64,${readFileSync(path.join(__dirname, '../test/fixtures/agent-video.mp4')).toString('base64')}`
    await page.evaluate(async (videoData) => {
      document.documentElement.classList.add('desktop-window-overlay')
      window.__videoFullscreenRequests = []
      window.api.windowChrome.setFullscreen = async (full) => {
        window.__videoFullscreenRequests.push(full)
        return false
      }
      window.api.getLocalMediaCapabilities = async () => ({ ok: true, data: { ffmpeg: { available: true }, audioSeparator: { available: false } } })
      window.api.generateVideoThumbnails = async () => ({ ok: true, data: { thumbnails: ['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42nP4z3D4PwQGAQ8Ai/1+GQAAAABJRU5ErkJggg=='] } })
      window.api.clipVideo = async () => ({ ok: true, data: { id: 'qa-trim-result', path: videoData, mime: 'video/mp4' } })
      window.__revealedVideoIds = []
      window.api.revealMedia = async (id) => {
        window.__revealedVideoIds.push(id)
        return { ok: true, data: true }
      }
      const { useEditorStore } = await import('/src/stores/editor.ts')
      const editor = useEditorStore.getState().editor
      editor.createShape({
        id: 'shape:video-operation-test',
        type: 'node-card',
        x: 350,
        y: 150,
        props: {
          nodeType: 'video-asset',
          title: '视频验收',
          mediaId: 'video-test',
          mediaPath: videoData,
          mediaMime: 'video/mp4'
        }
      })
      editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
    }, videoData)
    // Exercise both video node types at several sizes, including a width-constrained preview.
    await page.evaluate(async (videoData) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      for (const [id, type, x, width, height] of [
        ['shape:video-layout-wide', 'video-asset', 800, 500, 300],
        ['shape:video-layout-tall', 'video', 1300, 340, 440]
      ]) {
        editor.createShape({ id, type: 'node-card', x, y: 150, props: {
          nodeType: type, title: '布局验收', w: width, h: height,
          mediaId: id, mediaPath: videoData, mediaMime: 'video/mp4'
        } })
      }
    }, videoData)
    const camera = () => page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const { x, y, z } = editor.getCamera()
      return { x, y, z }
    })
    for (const id of ['shape:video-operation-test', 'shape:video-layout-wide', 'shape:video-layout-tall']) {
      const node = page.locator(`[data-node-id="${id}"]`)
      await node.locator('.video-thumbnail-stage').waitFor()
      const before = await camera()
      await node.locator('.node-header').getByRole('button', { name: '在资源管理器中定位', exact: true }).click()
      assert.deepEqual(await camera(), before, id + ' file reveal preserves camera')
      const layout = await node.evaluate((element) => {
        const preview = element.querySelector('.video-thumbnail-stage .node-media').getBoundingClientRect()
        const stage = element.querySelector('.video-thumbnail-stage').getBoundingClientRect()
        const footer = element.querySelector('.node-standard-action-bar').getBoundingClientRect()
        return { preview: { x: preview.x, y: preview.y, width: preview.width, height: preview.height, bottom: preview.bottom },
          stage: { x: stage.x, y: stage.y, width: stage.width, height: stage.height, bottom: stage.bottom },
          footerTop: footer.top }
      })
      assert.ok(Math.abs(layout.preview.width / layout.preview.height - 16 / 9) < 0.01, `${id} 预览保持 16:9`)
      assert.ok(Math.abs((layout.preview.x + layout.preview.width / 2) - (layout.stage.x + layout.stage.width / 2)) < 1, `${id} 水平居中`)
      assert.ok(Math.abs((layout.preview.y + layout.preview.height / 2) - (layout.stage.y + layout.stage.height / 2)) < 1, `${id} 垂直居中`)
      assert.ok(layout.preview.width <= layout.stage.width + 1 && layout.preview.bottom <= layout.stage.bottom + 1 && layout.preview.bottom <= layout.footerTop + 1, `${id} 预览完整且不遮挡按钮`)
      for (const name of ['替换', '视频截取', '抽帧']) {
        assert.equal(await node.getByRole('button', { name, exact: true }).locator('svg').count(), 0, `${id} ${name} 不带图标`)
      }
    }
    await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.deleteShapes(['shape:video-layout-wide', 'shape:video-layout-tall'])
    })
    assert.deepEqual(await page.evaluate(() => window.__revealedVideoIds), [
      'video-test', 'shape:video-layout-wide', 'shape:video-layout-tall'
    ])
    await page.getByRole('button', { name: '视频截取', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '视频操作工作台' })
    await dialog.waitFor()
    const shell = dialog
    await shell.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)))
    const initialSize = await shell.boundingBox()
    await dialog.getByRole('radio', { name: '仅画面', exact: true }).check()
    assert.equal(await dialog.getByRole('button', { name: '截取画面', exact: true }).count(), 1)
    await dialog.getByRole('radio', { name: '画面 + 音频', exact: true }).check()
    assert.equal(await dialog.getByRole('button', { name: '截取画面和音频', exact: true }).count(), 1)
    const settings = dialog.locator('.video-operations-output-settings')
    await settings.waitFor()
    await dialog.getByText('画面质量', { exact: true }).waitFor()
    assert.equal(await dialog.getByRole('radio', { name: '高质量 · CRF 14' }).isChecked(), true)
    assert.equal(await settings.getByText('AAC（嵌入视频）').count(), 1)
    await dialog.getByRole('radio', { name: '仅音频', exact: true }).check()
    assert.match(await settings.getByRole('combobox', { name: '音频格式' }).innerText(), /WAV/)
    assert.match(await settings.getByRole('combobox', { name: '采样率' }).innerText(), /48 kHz/)
    const vocalsTab = dialog.getByRole('tab', { name: '提取人声', exact: true })
    const originalTab = dialog.getByRole('tab', { name: '保留原音频', exact: true })
    await originalTab.press('ArrowRight')
    assert.equal(await vocalsTab.getAttribute('aria-selected'), 'true')
    assert.match(await settings.getByRole('combobox', { name: '分离方式' }).innerText(), /高质量/)
    assert.equal(await settings.getByRole('combobox', { name: '音频格式' }).isDisabled(), true)
    assert.equal(await dialog.getByRole('alert').count(), 1)
    await originalTab.click()
    await dialog.getByRole('combobox', { name: '音频格式', exact: true }).click()
    await page.getByRole('option', { name: 'M4A（体积小）' }).click()
    assert.match(await dialog.getByRole('combobox', { name: '音频格式', exact: true }).innerText(), /M4A/)
    await dialog.getByRole('radio', { name: '画面 + 音频', exact: true }).check()
    const dialogTop = await shell.evaluate((element) =>
      element.getBoundingClientRect().top
    )
    assert.ok(dialogTop >= 46, 'workbench header stays below the native drag region')
    assert.deepEqual(await page.evaluate(() => window.__videoFullscreenRequests), [true])
    const video = dialog.locator('video.video-operations-preview')
    await video.waitFor()
    await video.evaluate((element) => element.readyState >= 1 ? Promise.resolve() : new Promise((resolve) => element.addEventListener('loadedmetadata', resolve, { once: true })))
    const bounds = await dialog.locator('.video-operations-player-frame').boundingBox()
    assert.ok(bounds && Math.abs(bounds.width / bounds.height - 16 / 9) < 0.02, 'preview preserves video aspect ratio')
    for (const [width, height, previousPreviewHeight] of [[1440, 900, 297], [1366, 768, 253], [1024, 650, 215]]) {
      await page.setViewportSize({ width, height })
      const preview = dialog.locator('.video-operations-player-frame')
      await page.waitForFunction(
        () => {
          const stage = document.querySelector('.video-operations-preview-wrap').getBoundingClientRect()
          const picture = document.querySelector('.video-operations-player-frame').getBoundingClientRect()
          return Math.abs(picture.height - Math.min(stage.height, stage.width * 9 / 16)) < 1
        }
      )
      const picture = await preview.boundingBox()
      const modal = await shell.boundingBox()
      const footer = await dialog.locator('.video-operations-footer').boundingBox()
      const params = await settings.boundingBox()
      assert.ok(Math.abs(modal.width - Math.min(width * 0.96, width - 48)) < 1)
      assert.ok(Math.abs(modal.height - height * 0.92) < 1)
      assert.ok(params.y + params.height <= footer.y, 'output settings fit above footer')
      assert.ok(footer.y + footer.height <= height, 'footer stays inside the viewport')
      assert.ok(picture.height > previousPreviewHeight + 15, 'preview is larger than the previous layout')
      console.log(`Preview at ${width} × ${height}: ${Math.round(picture.width)} × ${Math.round(picture.height)}`)
    }
    await dialog.getByRole('radio', { name: '仅音频', exact: true }).check()
    await vocalsTab.click()
    const method = settings.getByRole('combobox', { name: '分离方式' })
    await method.click()
    const fastVocal = page.getByRole('option', { name: '快速人声增强（效果有限）' })
    await fastVocal.waitFor()
    await page.keyboard.press('Escape')
    await fastVocal.waitFor({ state: 'hidden' })
    assert.equal(await page.locator('.video-operations-dialog').isVisible(), true)
    await dialog.waitFor()
    const vocalOptions = await settings.boundingBox()
    const compactFooter = await dialog.locator('.video-operations-footer').boundingBox()
    assert.ok(vocalOptions.y + vocalOptions.height <= compactFooter.y, 'vocal settings fit above footer')
    await dialog.getByRole('tab', { name: '抽帧' }).click()
    await dialog.getByRole('radio', { name: '尾帧' }).check()
    await dialog.getByRole('radio', { name: '首帧' }).check()
    await dialog.getByRole('tab', { name: '视频截取' }).click()
    await dialog.getByRole('radio', { name: '画面 + 音频', exact: true }).check()
    await page.setViewportSize({ width: 1715, height: 917 })
    await dialog.locator('.video-operations-axis:last-child .video-timeline-thumbnails img').waitFor()
    const timeline = dialog.locator('.video-operations-timeline .video-timeline-track')
    assert.equal(await timeline.count(), 1)
    const start = timeline.getByRole('slider', { name: '起始时间' })
    const startBefore = Number(await start.getAttribute('aria-valuenow'))
    const startBox = await start.boundingBox()
    const trackBox = await timeline.boundingBox()
    await page.mouse.move(startBox.x + startBox.width / 2, startBox.y + startBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(trackBox.x + trackBox.width / 4, startBox.y + startBox.height / 2, { steps: 5 })
    await page.mouse.up()
    const editedStart = Number(await start.getAttribute('aria-valuenow'))
    assert.ok(editedStart > startBefore)
    assert.equal(await timeline.locator('.video-operations-playhead').count(), 1)
    const clipPointerStyle = await timeline.locator('.video-operations-playhead').evaluate((element) => {
      const needle = getComputedStyle(element)
      const grip = getComputedStyle(element, '::before')
      return { needle: needle.backgroundSize, width: grip.width, height: grip.height, color: grip.backgroundColor, radius: grip.borderRadius }
    })
    await dialog.getByRole('slider', { name: '播放进度' }).press('Home')
    assert.equal(Number(await start.getAttribute('aria-valuenow')), editedStart)
    const backward = dialog.getByRole('button', { name: '后退 5 秒' })
    const forward = dialog.getByRole('button', { name: '快进 5 秒' })
    for (const button of [backward, forward]) {
      assert.equal(await button.locator('svg').count(), 1)
      assert.equal(await button.innerText(), '')
    }
    const markButton = dialog.getByRole('button', { name: '打标签', exact: true })
    await forward.click()
    await markButton.click()
    const mark = dialog.getByRole('button', { name: '跳转到标签 00:00:00.500' })
    await mark.waitFor()
    assert.equal(await mark.evaluate(el => getComputedStyle(el).color), clipPointerStyle.color)
    await backward.click()
    assert.equal(await dialog.getByRole('slider', { name: '播放进度' }).getAttribute('value'), '0')
    await mark.click()
    assert.equal(await dialog.getByRole('slider', { name: '播放进度' }).getAttribute('value'), '500')
    assert.equal(Number(await start.getAttribute('aria-valuenow')), editedStart)
    for (let iteration = 0; iteration < 15; iteration++) {
      for (const name of ['抽帧', '视频截取']) {
        const tab = dialog.getByRole('tab', { name })
        await tab.click()
        assert.equal(await tab.getAttribute('aria-selected'), 'true')
        const size = await shell.boundingBox()
        assert.equal(size.height, initialSize.height)
        assert.equal(size.width, initialSize.width)
        assert.equal(await dialog.locator('.video-operations-axis:last-child .video-timeline-thumbnails img').count(), 1)
        assert.equal(await mark.count(), name === '抽帧' ? 0 : 1)
      }
    }
    const clipTab = dialog.getByRole('tab', { name: '视频截取' })
    const frameTab = dialog.getByRole('tab', { name: '抽帧' })
    await clipTab.press('ArrowRight')
    assert.equal(await frameTab.getAttribute('aria-selected'), 'true')
    assert.ok(await frameTab.evaluate((element) => element === document.activeElement))
    await frameTab.press('Home')
    assert.equal(await clipTab.getAttribute('aria-selected'), 'true')
    if (process.env.VIDEO_OPERATIONS_SCREENSHOT) await page.screenshot({ path: process.env.VIDEO_OPERATIONS_SCREENSHOT })
    await backward.click()
    await mark.dblclick()
    assert.equal(await mark.count(), 0)
    assert.equal(Number(await start.getAttribute('aria-valuenow')), editedStart)
    await dialog.getByRole('tab', { name: '抽帧' }).click()
    for (const name of ['首帧', '尾帧', '指定时刻']) {
      const radio = dialog.getByRole('radio', { name, exact: true })
      assert.equal(await radio.locator('..').locator('svg').count(), 0)
    }
    assert.equal(await dialog.getByRole('tab', { name: '抽帧' }).getAttribute('aria-selected'), 'true')
    assert.equal(await timeline.count(), 1)
    assert.equal(await timeline.locator('.video-operations-playhead').count(), 1)
    assert.equal(await timeline.evaluate(el => getComputedStyle(el, '::before').content), 'none')
    await timeline.click({ position: { x: trackBox.width / 4, y: 15 } })
    const marker = timeline.getByRole('slider', { name: '取帧位置' })
    assert.ok(Number(await marker.getAttribute('aria-valuenow')) > 0)
    assert.equal(await dialog.getByRole('radio', { name: '指定时刻' }).isChecked(), true)
    const markerBox = await marker.boundingBox()
    assert.ok(markerBox.width >= 28 && markerBox.height >= trackBox.height)
    const framePointerStyle = await marker.evaluate((element) => {
      const needle = getComputedStyle(element)
      const grip = getComputedStyle(element, '::before')
      return { needle: needle.backgroundSize, width: grip.width, height: grip.height, color: grip.backgroundColor, radius: grip.borderRadius }
    })
    assert.equal(clipPointerStyle.width, clipPointerStyle.height, '播放针顶部使用等宽高圆点')
    assert.equal(clipPointerStyle.radius, '50%')
    assert.equal(parseFloat(clipPointerStyle.needle), 3)
    assert.equal(parseFloat(clipPointerStyle.width), 14)
    assert.deepEqual(framePointerStyle, clipPointerStyle, '抽帧和截取共用主题色圆点播放针')
    const frameBeforeDrag = Number(await marker.getAttribute('aria-valuenow'))
    await page.mouse.move(markerBox.x + 2, markerBox.y + markerBox.height / 2)
    await page.mouse.down()
    assert.equal(Number(await marker.getAttribute('aria-valuenow')), frameBeforeDrag)
    await page.mouse.move(markerBox.x + 100, markerBox.y + markerBox.height + 5, { steps: 5 })
    await page.mouse.up()
    assert.ok(Number(await marker.getAttribute('aria-valuenow')) > frameBeforeDrag)
    assert.equal(await dialog.getByRole('textbox', { name: '取帧' }).count(), 1)
    if (process.env.VIDEO_FRAME_SCREENSHOT) {
      await page.waitForTimeout(200)
      await page.screenshot({ path: process.env.VIDEO_FRAME_SCREENSHOT })
    }
    await page.evaluate(() => document.documentElement.classList.add('is-os-fullscreen'))
    assert.equal(await shell.evaluate((element) => getComputedStyle(element.parentElement).top), '0px')
    await dialog.getByRole('button', { name: '关闭工作台' }).click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(await page.evaluate(() => window.__videoFullscreenRequests), [true, false])

    await page.evaluate(async () => {
      const { useEditorStore } = await import('/src/stores/editor.ts')
      const { createEdge } = await import('/src/canvas/graph.ts')
      const editor = useEditorStore.getState().editor
      editor.createShape({
        id: 'shape:saved-clip',
        type: 'node-card',
        x: 800,
        y: 150,
        props: {
          nodeType: 'video-clip',
          title: '已保存的人声截取',
          config: JSON.stringify({
            version: 3, startMs: 100, endMs: 400, keepVideo: false, keepAudio: true,
            includeAudio: false, audioFormat: 'wav', audioSampleRate: 44100,
            extractVocals: true, vocalMode: 'quality', quality: 'balanced',
            preview: { timeMs: 275, volume: 0.45, muted: true, playing: false, outputSettingsOpen: false }
          })
        }
      })
      if (!createEdge(editor, { shapeId: 'shape:video-operation-test', portId: 'out-video' },
        { shapeId: 'shape:saved-clip', portId: 'in-video' })) throw new Error('Saved clip wiring failed')
    })
    const savedClip = page.locator('[data-node-id="shape:saved-clip"]')
    await savedClip.locator('.node-seq').click()
    const titleEditor = savedClip.locator('.node-title[contenteditable="true"]')
    assert.equal(await titleEditor.count(), 0)
    await savedClip.locator('.node-seq').dblclick()
    await titleEditor.waitFor()
    await titleEditor.fill('重新命名的截取节点')
    await titleEditor.press('Enter')
    assert.equal(await savedClip.locator('.node-title').innerText(), '重新命名的截取节点')
    await savedClip.locator('.node-title').dblclick()
    await page.waitForFunction(() => document.activeElement?.matches('.node-title[contenteditable="true"]'))
    await titleEditor.press('Enter')
    await savedClip.getByRole('button', { name: '配置视频截取' }).click()
    await dialog.waitFor()
    assert.equal(await dialog.getByRole('radio', { name: '仅音频', exact: true }).isChecked(), true)
    assert.equal(await vocalsTab.getAttribute('aria-selected'), 'true')
    assert.equal(await dialog.locator('video.video-operations-preview').getAttribute('src'), videoData)
    await dialog.locator('.video-operations-axis:last-child .video-timeline-thumbnails img').waitFor()
    assert.equal(await dialog.getByRole('slider', { name: '起始时间' }).getAttribute('aria-valuenow'), '100')
    assert.equal(await dialog.getByRole('slider', { name: '结束时间' }).getAttribute('aria-valuenow'), '400')
    const preview = dialog.locator('video.video-operations-preview')
    await preview.evaluate((video) => video.readyState >= 1 ? undefined :
      new Promise((resolve) => video.addEventListener('loadedmetadata', resolve, { once: true })))
    assert.deepEqual(await preview.evaluate((video) => ({
      timeMs: Math.round(video.currentTime * 1000), volume: video.volume, muted: video.muted, paused: video.paused
    })), { timeMs: 275, volume: 0.45, muted: true, paused: true })
    assert.equal(await settings.isVisible(), true)
    assert.match(await settings.getByRole('combobox', { name: '采样率' }).innerText(), /44\.1 kHz/)
    const playhead = await dialog.locator('.video-operations-playhead').boundingBox()
    await page.mouse.move(playhead.x + playhead.width / 2, playhead.y + 2)
    await page.mouse.down()
    await page.mouse.move(playhead.x + playhead.width / 2 + 80, playhead.y + 2, { steps: 4 })
    await page.mouse.up()
    assert.ok(await preview.evaluate((video) => video.currentTime > 0.275))
    assert.equal(await dialog.getByRole('slider', { name: '起始时间' }).getAttribute('aria-valuenow'), '100')
    assert.equal(await dialog.getByRole('slider', { name: '结束时间' }).getAttribute('aria-valuenow'), '400')
    await dialog.getByRole('button', { name: '关闭工作台' }).click()
    await dialog.waitFor({ state: 'hidden' })
    assert.deepEqual(await page.evaluate(() => window.__videoFullscreenRequests), [true, false, true, false])
    await page.locator('[data-node-id="shape:video-operation-test"]')
      .getByRole('button', { name: '视频截取', exact: true }).click()
    const ruler = dialog.getByRole('slider', { name: '播放进度' })
    const rulerBox = await ruler.boundingBox()
    const rulerY = rulerBox.y + rulerBox.height / 2
    await page.mouse.move(rulerBox.x + rulerBox.width * 0.2, rulerY)
    await page.mouse.down()
    await page.mouse.move(rulerBox.x + rulerBox.width * 0.7, rulerY)
    await page.mouse.up()
    const rulerPosition = Number(await ruler.inputValue())
    assert.ok(rulerPosition > 300 && rulerPosition < 400, 'native ruler reaches the release position')
    await page.waitForFunction((timeMs) => {
      const video = document.querySelector('video.video-operations-preview')
      return video && !video.seeking && Math.round(video.currentTime * 1000) === timeMs
    }, rulerPosition)
    await ruler.press('Home')
    for (let i = 0; i < 5; i += 1) await ruler.press('PageUp')
    const markerMs = Number(await ruler.inputValue())
    assert.equal(markerMs, 250)
    const savedMarker = dialog.getByRole('button', { name: '跳转到标签 00:00:00.250' })
    await markButton.click()
    await markButton.click()
    assert.equal(await savedMarker.count(), 1, 'adding at the same position keeps the marker')
    await backward.click()
    const end = timeline.getByRole('slider', { name: '结束时间' })
    const track = await timeline.boundingBox()
    const markerX = track.x + track.width / 2
    for (const handle of [timeline.locator('[data-handle="playhead"]'), start, end]) {
      const box = await handle.boundingBox()
      const field = handle === start || handle === end
        ? dialog.locator('.video-operations-time-fields input').nth(handle === start ? 0 : 1)
        : null
      const committedTime = field ? await field.inputValue() : null
      const read = handle === start || handle === end
        ? async () => Number(await handle.getAttribute('aria-valuenow'))
        : async () => Number(await ruler.inputValue())
      const centerY = handle === start || handle === end ? box.y + box.height / 2 : box.y + 3
      await page.mouse.move(box.x + box.width / 2, centerY)
      await page.mouse.down()
      await page.mouse.move(markerX - 5, centerY)
      assert.equal(await read(), markerMs, 'snap to nearby label')
      await page.mouse.move(markerX + 10, centerY)
      assert.equal(await read(), markerMs, 'continue holding until the release threshold')
      if (field) assert.equal(await field.inputValue(), committedTime, 'range field commits only after release')
      const releaseX = handle === start ? markerX - 62 : markerX + 62
      await page.mouse.move(releaseX, centerY)
      await page.mouse.up()
      assert.notEqual(await read(), markerMs, 'release when dragged further')
      const releasedMs = await read()
      await page.waitForFunction(({ timeMs, fieldIndex }) => {
        const video = document.querySelector('video.video-operations-preview')
        if (!video || video.seeking || Math.round(video.currentTime * 1000) !== timeMs) return false
        if (fieldIndex === null) return true
        const value = document.querySelectorAll('.video-operations-time-fields input')[fieldIndex]?.value
        return value && Math.round(value.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0) * 1000) === timeMs
      }, { timeMs: releasedMs, fieldIndex: field ? (handle === start ? 0 : 1) : null })
    }
    const trimStart = Number(await start.getAttribute('aria-valuenow'))
    await dialog.getByRole('button', { name: '截取画面和音频', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    const submitted = await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const created = editor.getCurrentPageShapes().find(shape =>
        shape.props.nodeType === 'video-clip' && shape.id !== 'shape:saved-clip')
      return JSON.parse(created.props.config)
    })
    assert.equal(submitted.quality, 'high')
    assert.equal(submitted.includeAudio, true)
    const resultNodeId = await page.waitForFunction(() => window.__canvasEditor.getCurrentPageShapes()
      .find((shape) => shape.type === 'node-card' && shape.props.mediaId === 'qa-trim-result')?.id)
    const resultId = await resultNodeId.jsonValue()
    const carriedMarkers = await page.evaluate((id) => window.__canvasEditor.getShape(id).meta.videoMarkers, resultId)
    assert.deepEqual(carriedMarkers, [{ mediaId: 'qa-trim-result', timesMs: [markerMs - trimStart] }])
    const sourceButton = page.locator('[data-node-id="shape:video-operation-test"]')
      .getByRole('button', { name: '视频截取', exact: true })
    await sourceButton.click()
    await savedMarker.waitFor()
    await dialog.getByRole('button', { name: '关闭工作台' }).click()
    await page.waitForFunction(() => {
      const saved = JSON.parse(sessionStorage.getItem('canvas-studio.browser-demo.snapshot.v1') || 'null')
      return saved?.store?.['shape:video-operation-test']?.meta?.videoMarkers?.[0]?.timesMs?.includes(250)
    })
    await page.reload()
    await sourceButton.click()
    await savedMarker.waitFor()
    await dialog.locator('video.video-operations-preview').evaluate((video) =>
      video.readyState >= 1 ? undefined : new Promise(resolve => video.addEventListener('loadedmetadata', resolve, { once: true }))
    )
    await savedMarker.dblclick()
    assert.equal(await savedMarker.count(), 0)
    await dialog.getByRole('button', { name: '关闭工作台' }).click()
    await sourceButton.click()
    await dialog.waitFor()
    assert.equal(await savedMarker.count(), 0)
    console.log('PASS: clip operation layout, drag snapping and release, and persisted marker lifecycle')
  } finally {
    await browser.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
