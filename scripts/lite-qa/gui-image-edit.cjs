'use strict'
// Native edit-only acceptance with a standard OpenAI-compatible loopback.
// Never route this fixture through the exact 999 text-image provider.
// Real settings, validation, import button, continuation, workbench, annotation,
// run, canvas output and persisted result are exercised; only the OS picker is
// supplied a predetermined synthetic fixture file.
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { hash, pngSize, assetPath } = require('./native-utils.cjs')
const { until } = require('./gateway.cjs')
const modelId = 'gpt-image-1'
const providerName = 'Lite GUI edit fixture'
const displayName = 'Lite GUI verified P图'
const fake = 'not-a-credential-local-fixture'
const editPrompt = 'Replace the red shape with a blue circle. Local GUI image-edit fixture.'
const generationProbe = 'A single blue dot on a white background.'
const editProbe = 'Change the red square to blue.'
const originalFile = path.join(__dirname, '../../qa-fixtures/media/images/I-GRID2.png')
const original = fs.readFileSync(originalFile)
const edited = fs.readFileSync(path.join(__dirname, '../../qa-fixtures/media/images/I-P.png'))

function makeEditWire() {
  const count = { discovery: 0, generationValidation: 0, editValidation: 0, edit: 0,
    originalIncluded: false, annotatedReferenceIncluded: false, unexpected: 0, badAuth: 0, invalidWire: 0 }
  const fail = (error) => { count.invalidWire++; throw error }
  async function handle(method, url, headers, bytes) {
    if (headers.authorization !== 'Bearer ' + fake) {
      count.badAuth++; throw new Error('invalid local fixture authentication')
    }
    if (method === 'GET' && url === '/v1/models') {
      count.discovery++; return { object: 'list', data: [{ id: modelId, object: 'model' }] }
    }
    if (method !== 'POST' || !['/v1/images/generations', '/v1/images/edits'].includes(url)) {
      count.unexpected++; throw new Error('unexpected local fixture endpoint')
    }
    try {
      if (url === '/v1/images/generations') {
        const body = JSON.parse(bytes)
        assert.deepEqual(body, { model: modelId, prompt: generationProbe, n: 1 })
        count.generationValidation++
      } else {
        assert.match(headers['content-type'], /^multipart\/form-data;/i)
        const form = await new Response(bytes, { headers: { 'content-type': headers['content-type'] } }).formData()
        assert.equal(form.get('model'), modelId)
        assert.equal(form.get('n'), '1')
        assert.equal(form.get('reference_images'), null)
        const prompt = form.get('prompt')
        const files = [...form.getAll('image[]'), ...form.getAll('image')]
        assert.ok(files.every(f => typeof f.arrayBuffer === 'function' && f.type === 'image/png'))
        const pngs = await Promise.all(files.map(async f => Buffer.from(await f.arrayBuffer())))
        if (prompt === editProbe) {
          assert.equal(form.get('size'), '1024x1024')
          assert.equal(files.length, 2, 'probe must match the production two-reference multipart contract')
          assert.equal(form.getAll('image[]').length, 2)
          for (const png of pngs) {
            assert.deepEqual(pngSize(png), [32, 32])
            assert.notEqual(hash(png), hash(original))
          }
          count.editValidation++
        } else {
          assert.equal(count.editValidation, 1, 'formal editing must follow actual capability verification')
          assert.ok(typeof prompt === 'string' && prompt.startsWith(editPrompt))
          assert.match(prompt, /第 1 张是原图.*第 2 张是带标注的原图/s)
          assert.equal(pngs.length, 2, 'formal annotation edit must send original and annotated reference')
          count.originalIncluded = hash(pngs[0]) === hash(original)
          count.annotatedReferenceIncluded = hash(pngs[1]) !== hash(pngs[0]) &&
            pngSize(pngs[1]).join('x') === pngSize(original).join('x')
          assert.ok(count.originalIncluded && count.annotatedReferenceIncluded)
          count.edit++
        }
      }
      return { created: 1, data: [{ b64_json: edited.toString('base64') }] }
    } catch (error) { return fail(error) }
  }
  return { handle, state: () => ({ ...count }) }
}
async function startEditFixture() {
  const wire = makeEditWire()
  const server = http.createServer((req, res) => {
    const parts = []; let size = 0
    req.on('data', part => {
      size += part.length
      if (size > 8 * 1024 * 1024) { req.destroy(); return }
      parts.push(part)
    })
    req.on('end', async () => {
      try {
        const result = await wire.handle(req.method, req.url, req.headers, Buffer.concat(parts))
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
      } catch {
        res.writeHead(422, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'unexpected offline edit wire' } }))
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    baseURL: 'http://127.0.0.1:' + server.address().port + '/v1',
    state: wire.state,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
  }
}
function assertEditWire(fixture) {
  const state = fixture.state()
  assert.deepEqual(state, {
    discovery: 1, generationValidation: 1, editValidation: 1, edit: 1,
    originalIncluded: true, annotatedReferenceIncluded: true, unexpected: 0, badAuth: 0, invalidWire: 0
  })
  return state
}
function trigger(scope, label) {
  return scope.locator('.app-select-trigger[aria-label=' + JSON.stringify(label) + ']')
}
async function pick(page, scope, label, choice) {
  await trigger(scope, label).click()
  const menu = page.locator('.app-select-content')
  await menu.waitFor()
  await menu.getByRole('option', { name: choice, exact: true }).click()
  await menu.waitFor({ state: 'detached' })
}
async function modelSettings(page) {
  await page.getByRole('button', { name: '模型设置', exact: true }).click()
  const modal = page.getByRole('dialog', { name: '模型供应商', exact: true })
  await modal.waitFor()
  return modal
}
async function configureEditModel(page, fixture, evidence) {
  const modal = await modelSettings(page)
  await modal.getByRole('button', { name: '新建', exact: true }).click()
  await modal.getByRole('button', { name: /^OpenAI 兼容端点（/u }).click()
  await modal.getByLabel('名称', { exact: true }).fill(providerName)
  await modal.getByLabel('Base URL', { exact: true }).fill(fixture.baseURL)
  const rows = modal.locator('.gw-model-row')
  for (let n = 0; n < 10 && await rows.count(); n++)
    await rows.first().getByRole('button', { name: /^删除模型 / }).click()
  assert.equal(await rows.count(), 0)
  await modal.getByLabel('API Key', { exact: true }).fill(fake)
  await modal.getByRole('button', { name: '测试并拉取模型', exact: true }).click()
  const picker = page.getByRole('dialog', { name: '选择要添加的模型', exact: true })
  await picker.waitFor()
  await picker.getByRole('checkbox', { name: modelId, exact: true }).check()
  await picker.getByRole('button', { name: '添加所选（1）', exact: true }).click()
  await picker.waitFor({ state: 'hidden' })
  assert.equal(await rows.count(), 1)
  assert.equal(await modal.getByLabel('模型 ID（第 1 行）', { exact: true }).inputValue(), modelId)
  await pick(page, modal, '模型类别（第 1 行）', '图片')
  await modal.getByRole('button', { name: '保存', exact: true }).click()
  const saved = modal.locator('.gw-provider-list').getByRole('button', { name: new RegExp('^' + providerName) })
  await saved.waitFor()
  await saved.click()
  assert.equal(await modal.getByLabel('Base URL', { exact: true }).inputValue(), fixture.baseURL)
  assert.equal(await modal.getByLabel('API Key', { exact: true }).inputValue(), '')
  await modal.getByRole('button', { name: '模型管理与验证', exact: true }).click()
  await modal.waitFor({ state: 'hidden' })
  const catalog = page.getByRole('dialog', { name: '模型管理', exact: true })
  await catalog.waitFor()
  await catalog.locator('.gw-connections button.gw-item')
    .filter({ has: page.getByText(providerName, { exact: true }) }).click()
  assert.equal(await catalog.getByLabel('API 地址', { exact: true }).inputValue(), fixture.baseURL)
  assert.match(fixture.baseURL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
  const initial = catalog.locator('.gw-model-card').filter({ has: page.locator('strong[title="' + modelId + '"]') })
  await initial.getByRole('button', { name: '编辑模型 ' + modelId, exact: true }).click()
  await catalog.getByPlaceholder('默认使用模型 ID').fill(displayName)
  await catalog.getByRole('checkbox', { name: '同时支持图片编辑', exact: true }).check()
  await catalog.getByRole('button', { name: '保存模型', exact: true }).click()
  const model = catalog.locator('.gw-model-card').filter({ has: page.locator('strong[title=' + JSON.stringify(displayName) + ']') })
  await model.waitFor()
  await model.getByRole('button', { name: '验证模型 ' + displayName, exact: true }).click()
  const confirm = page.getByRole('dialog', { name: '验证模型「' + displayName + '」', exact: true })
  await confirm.waitFor()
  const description = await confirm.innerText()
  assert.match(description, /image\.generate/)
  assert.match(description, /image\.edit/)
  assert.doesNotMatch(description, /text\.generate/)
  await confirm.getByRole('button', { name: '开始验证', exact: true }).click()
  await confirm.waitFor({ state: 'hidden' })
  await model.locator('.gw-status-verified').filter({ hasText: '普通能力：已验证' }).waitFor({ timeout: 45000 })
  assert.deepEqual(fixture.state(), {
    discovery: 1, generationValidation: 1, editValidation: 1, edit: 0,
    originalIncluded: false, annotatedReferenceIncluded: false, unexpected: 0, badAuth: 0, invalidWire: 0
  })
  await evidence('11-gui-edit-model-verified')
  await page.keyboard.press('Escape')
  await catalog.waitFor({ state: 'hidden' })
}
async function importOriginal(app, page) {
  const category = page.getByRole('button', { name: '展开图片创作节点', exact: true })
  await category.focus()
  if (await category.getAttribute('aria-expanded') !== 'true') await category.click()
  await page.getByRole('button', { name: '添加图片节点', exact: true }).press('Enter')
  const source = page.locator('.node-card[data-node-type="image"]')
  await source.waitFor()
  assert.equal(await source.count(), 1)
  // Native picker is the only substituted OS boundary; all actual saving and
  // node creation is triggered by the clicked product UI.
  await app.evaluate(({ dialog }, filename) => {
    if (globalThis.__liteQaSavedEditPicker) throw new Error('QA picker already staged')
    const original = dialog.showOpenDialog
    globalThis.__liteQaSavedEditPicker = original
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original
      delete globalThis.__liteQaSavedEditPicker
      return { canceled: false, filePaths: [filename] }
    }
  }, originalFile)
  try {
    await source.getByRole('button', { name: '导入图片', exact: true }).click()
    await until(() => source.locator('.node-media img').evaluate(el =>
      el.complete && el.naturalWidth > 0 && el.naturalHeight > 0), 'imported original preview', 30000)
  } finally {
    await app.evaluate(({ dialog }) => {
      if (globalThis.__liteQaSavedEditPicker) {
        dialog.showOpenDialog = globalThis.__liteQaSavedEditPicker
        delete globalThis.__liteQaSavedEditPicker
      }
    })
  }
  return source
}
function editCard(page) { return page.locator('.node-card-wrap').filter({ has: page.locator('.node-card[data-node-type="image-edit"]') }) }
async function runEditGui(page, fixture, source, evidence) {
  await source.getByRole('button', { name: '对当前图片添加标注并 P 图', exact: true }).click()
  await page.getByRole('button', { name: '定位画布内容', exact: true }).click()
  const card = editCard(page)
  await card.waitFor()
  await card.locator('.port-dot.in.connected[data-port-id="in-image"]').waitFor({ state: 'attached' })
  await card.getByRole('button', { name: '打开工作台', exact: true }).click()
  const workbench = page.getByRole('dialog', { name: 'P图工作台', exact: true })
  await workbench.waitFor()
  await until(() => workbench.getByAltText('待修改原图', { exact: true }).evaluate(img =>
    img.complete && img.naturalWidth > 0), 'P图 workbench source image decodes')
  await pick(page, workbench, 'P图模型', providerName + ' · ' + displayName)
  assert.equal(await trigger(workbench, 'P图模型').innerText(), displayName)
  const prompt = workbench.getByPlaceholder('描述需要修改的内容…', { exact: true })
  await prompt.fill(editPrompt)
  await workbench.getByRole('button', { name: '矩形', exact: true }).click()
  const plane = workbench.locator('.image-edit-plane')
  await plane.waitFor()
  const bb = await plane.boundingBox()
  assert.ok(bb && bb.width > 40 && bb.height > 40)
  await page.mouse.move(bb.x + bb.width * .2, bb.y + bb.height * .2)
  await page.mouse.down()
  await page.mouse.move(bb.x + bb.width * .65, bb.y + bb.height * .65, { steps: 15 })
  await page.mouse.up()
  await workbench.locator('.image-edit-mark').first().waitFor({ state: 'attached' })
  await evidence('12-gui-edit-annotated')
  const run = workbench.getByRole('button', { name: '运行 P 图', exact: true })
  assert.ok(await run.isEnabled(), 'verified edit model and connected image still cannot run')
  await run.click()
  await workbench.waitFor({ state: 'hidden' })
  await until(() => fixture.state().edit === 1, 'actual formal edit multipart reaches local model', 45000)
  await card.locator('.node-status-success').waitFor({ state: 'attached', timeout: 45000 })
  await page.getByRole('button', { name: '定位画布内容', exact: true }).click()
  await until(() => page.locator('.node-card[data-node-type="image"]').evaluateAll(cards =>
    cards.length === 2 && cards.every(c => {
      const img = c.querySelector('.node-media img')
      return img?.complete && img.naturalWidth > 0 && img.naturalHeight > 0
    })), 'both original and edited image previews loaded', 30000)
  await evidence('13-gui-edit-output')
  return assertEditWire(fixture)
}
function checkGuiEditProject(dataRoot, projectId) {
  const doc = JSON.parse(fs.readFileSync(path.join(dataRoot, 'projects', projectId, 'project.json'), 'utf8'))
  assert.equal(doc.meta.id, projectId)
  const shapes = Object.values(doc.tldrawSnapshot.store).filter(row => row.typeName === 'shape' && row.type === 'node-card')
  const edit = shapes.filter(row => row.props.nodeType === 'image-edit')
  const images = shapes.filter(row => row.props.nodeType === 'image')
  assert.equal(edit.length, 1)
  assert.equal(images.length, 2)
  const config = JSON.parse(edit[0].props.config)
  assert.ok(config.modelKey?.endsWith('::' + modelId))
  assert.equal(config.instruction, editPrompt)
  assert.equal(config.annotations.length, 1)
  assert.equal(config.annotations[0].type, 'rect')
  assert.equal(config.annotations[0].points.length, 2)
  const media = images.map(row => ({
    shape: row, sha: hash(fs.readFileSync(assetPath(dataRoot, projectId, { path: row.props.mediaPath })))
  }))
  const before = media.find(row => row.sha === hash(original))?.shape
  const after = media.find(row => row.sha === hash(edited))?.shape
  assert.ok(before && after, 'original and edited bytes must both persist independently')
  assert.notEqual(before.props.mediaId, after.props.mediaId)
  assert.ok(doc.edges.some(e => e.from.nodeId === before.id && e.to.nodeId === edit[0].id &&
    e.to.portId === 'in-image'), 'real continuation edge was not persisted')
  const result = JSON.parse(edit[0].meta.nodeResult)
  assert.ok(result.results?.some(r => r.mediaId === after.props.mediaId && r.mediaPath === after.props.mediaPath))
  return { sourcePixels: pngSize(original), editedPixels: pngSize(edited), independentOriginal: true,
    annotationPersisted: true, modelPersisted: true, actualPngPersisted: true, resultLinked: true }
}
async function guiImageEditViaGui({ app, page, home, open, extent, dataRoot, evidence }) {
  const fixture = await startEditFixture()
  try {
    await home(page)
    await configureEditModel(page, fixture, evidence)
    const title = 'Lite GUI P图 QA ' + crypto.randomUUID().slice(0, 8)
    await page.getByRole('button', { name: '新建项目', exact: true }).click()
    await page.getByPlaceholder('给这个项目起个名字').fill(title)
    await page.getByRole('button', { name: '创建项目', exact: true }).click()
    const id = await extent()
    const source = await importOriginal(app, page)
    const wire = await runEditGui(page, fixture, source, evidence)
    await home(page)
    const saved = checkGuiEditProject(dataRoot, id)
    assert.equal(await open(title, id), id)
    await editCard(page).waitFor()
    await editCard(page).getByRole('button', { name: '打开工作台', exact: true }).click()
    const workbench = page.getByRole('dialog', { name: 'P图工作台', exact: true })
    await workbench.waitFor()
    assert.equal(await trigger(workbench, 'P图模型').innerText(), displayName)
    assert.equal(await workbench.getByPlaceholder('描述需要修改的内容…', { exact: true }).inputValue(), editPrompt)
    await workbench.locator('.image-edit-mark').first().waitFor({ state: 'attached' })
    await page.keyboard.press('Escape')
    await workbench.waitFor({ state: 'hidden' })
    await evidence('14-gui-edit-reopened')
    await home(page)
    assertEditWire(fixture)
    return { ...saved, wire, reopened: true, guiOnly: true,
      screenshots: ['11-gui-edit-model-verified.png', '12-gui-edit-annotated.png',
        '13-gui-edit-output.png', '14-gui-edit-reopened.png'] }
  } finally {
    await fixture.close()
  }
}
module.exports = { guiImageEditViaGui, makeEditWire, startEditFixture, assertEditWire,
  original, edited, modelId, fake, editPrompt, generationProbe, editProbe, checkGuiEditProject }
