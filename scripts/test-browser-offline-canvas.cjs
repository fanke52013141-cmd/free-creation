/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Real React/tldraw + browser adapter. Only local JSON fixtures, never a provider request.
const assert = require('node:assert/strict')
const { mkdirSync } = require('node:fs')
const { join } = require('node:path')
const { qaOutputPath } = require('./qa-output.cjs')
const { launchQaBrowser } = require('./qa-browser.cjs')

async function main() {
  const target = new URL(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5194')
  if (!['localhost', '127.0.0.1'].includes(target.hostname)) throw new Error('QA_LOOPBACK_ONLY')
  const out = qaOutputPath('qa/offline-canvas')
  mkdirSync(out, { recursive: true })
  const browser = await launchQaBrowser()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(20000)
  const errors = []
  const external = []
  page.on('pageerror', (e) => errors.push(e.name))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text().includes('cdn.tldraw.com') ? 'tldraw-cdn' : 'console')
  })
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === target.origin || ['blob:', 'data:'].includes(url.protocol)) return route.continue()
    external.push(url.hostname)
    return route.abort()
  })
  try {
    await page.goto(target.href)
    await page.locator('.tl-canvas').first().waitFor()
    await page.locator('.node-palette').waitFor()
    const assets = await page.evaluate(async () => {
      const { localTldrawAssets } = await import('/src/canvas/tldraw-assets.ts')
      const { fonts, icons, translations, embedIcons } = localTldrawAssets
      for (const url of Object.values(localTldrawAssets).flatMap((group) => Object.values(group))) {
        if (!url.startsWith('data:') && new URL(url, location.href).origin !== location.origin)
          throw new Error('EXTERNAL_ASSET')
      }
      for (const lang of ['en', 'zh-cn']) {
        const dictionary = await (await fetch(translations[lang])).json()
        // English is built into the SDK; its override dictionary is deliberately {}.
        if (typeof dictionary !== 'object' || !dictionary || (lang === 'zh-cn' && !Object.keys(dictionary).length))
          throw new Error('INVALID_TRANSLATION')
      }
      const font = new FontFace('OfflineFixture', 'url(' + Object.values(fonts)[0] + ')')
      await font.load()
      for (const src of [Object.values(icons)[0], Object.values(embedIcons)[0]]) {
        const i = new Image()
        i.src = src
        await i.decode()
      }
      return Object.fromEntries(Object.entries(localTldrawAssets).map(([k, v]) => [k, Object.keys(v).length]))
    })
    const project = await page.evaluate(async () => {
      const { useGatewayStore } = await import('/src/stores/gateway.ts')
      const { useAppStore } = await import('/src/stores/app.ts')
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      useGatewayStore.setState({ providers: [], loaded: true })
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      editor.createShape({
        id: 'shape:offline-empty', type: 'node-card', x: 270, y: 240,
        props: { nodeType: 'image-gen', title: '生图', text: '保留这份草稿' }
      })
      editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
      return useAppStore.getState().currentProject.id
    })
    const card = page.locator('[data-node-id="shape:offline-empty"]')
    const settings = card.getByRole('button', { name: '模型设置', exact: true })
    await settings.click()
    const dialog = page.locator('.gw-provider-shell')
    await dialog.waitFor()
    assert.ok((await dialog.innerText()).includes('模型供应商'))
    await page.screenshot({ path: join(out, 'model-settings.png') })
    await dialog.locator('.modal-shell-close').click()
    await dialog.waitFor({ state: 'detached' })
    const state = await page.evaluate(async () => {
      const { useGatewayStore } = await import('/src/stores/gateway.ts')
      const { useAppStore } = await import('/src/stores/app.ts')
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      useGatewayStore.setState({
        loaded: true,
        providers: [{ id: 'fixture', name: 'Fixture', specId: 'toapis', models: [{ id: 'image', modality: 'image' }] }]
      })
      const { currentProject, view } = useAppStore.getState()
      return { project: currentProject.id, view, text: editor.getShape('shape:offline-empty').props.text }
    })
    assert.deepEqual(state, { project, view: 'canvas', text: '保留这份草稿' })
    await card.locator('.gen-prompt').waitFor()
    assert.equal(await settings.count(), 0)
    await page.screenshot({ path: join(out, 'model-configured.png') })

    const group = await page.evaluate(async (projectId) => {
      const { insertResource } = await import('/src/library/insertResource.ts')
      const { getNodeType } = await import('/src/nodes/registry.tsx')
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      window.api.materializeLibraryResource = async () => ({
        ok: true, data: { usageId: 'fixture-usage', componentAssets: [], assets: [] }
      })
      const detail = {
        id: 'example', selectedRevisionId: 'v1', selectedRevisionNumber: 1, selectedTitle: '角色',
        category: {
          id: 'profile', version: 1, blueprint: {
            protocolVersion: 1, layout: 'grid',
            slots: [{
              id: 'text', label: '描述', nodeType: 'text', contractVersion: getNodeType('text').contractVersion,
              required: true, multiple: true, titleTemplate: '{resource} · {slot} {index}'
            }]
          }
        },
        components: ['a', 'b'].map((id, order) => ({
          id, order, role: '描述', valueType: 'text', text: '描述' + order, metadata: { librarySlotId: 'text' }
        }))
      }
      await insertResource(editor, projectId, detail, ['a', 'b'], {}, { x: 1040, y: 320 })
      const children = editor.getCurrentPageShapes().filter((s) => s.meta.librarySource)
      const groups = new Set(children.map((s) => s.parentId))
      const parent = editor.getShape(children[0].parentId)
      const source = children.map((s) => s.meta.librarySource)
      return {
        parentCount: groups.size, type: parent.type, label: parent.meta.label,
        refs: source.map((s) => s.componentId).sort(), instances: new Set(source.map((s) => s.instanceId)).size,
        provenance: source.every((s) => s.resourceId === 'example' && s.revisionId === 'v1' &&
          s.usageId === 'fixture-usage' && Boolean(s.instanceId))
      }
    }, project)
    assert.deepEqual(group, {
      parentCount: 1, type: 'group', label: '角色', refs: ['a', 'b'], instances: 1, provenance: true
    })
    await page.screenshot({ path: join(out, 'library-group.png') })
    const remaining = await page.evaluate(async () => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.undo()
      return [...editor.getCurrentPageShapeIds()]
    })
    assert.deepEqual(remaining, ['shape:offline-empty'])
    assert.equal(external.length, 0, 'Non-local requests: ' + new Set(external).size)
    assert.equal(errors.length, 0, 'Page or console errors: ' + errors.slice(0, 6).join(','))
    console.log('OFFLINE_CANVAS_OK', { assets, external: external.length, errors: errors.length, group })
  } finally {
    await browser.close()
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
