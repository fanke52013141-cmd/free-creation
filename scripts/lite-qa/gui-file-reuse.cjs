'use strict'
// Actual file-node import, workbench reopen, asset-center pointer drags,
// library pick, real port connection and downstream run. The only native
// boundary substituted is the OS file picker (one fixture path per click).
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { until } = require('./gateway.cjs')
const { hash, assetPath } = require('./native-utils.cjs')

function wraps(page, type) {
  return page.locator('.node-card-wrap').filter({
    has: page.locator('.node-card[data-node-type=' + JSON.stringify(type) + ']')
  })
}
async function fit(page) {
  await page.getByRole('button', { name: '定位画布内容', exact: true }).click()
}
async function createCard(page, readPalette, type, label) {
  const before = await wraps(page, type).count()
  const { found } = await readPalette(page)
  assert.ok(found.has(label), 'expected retained node in actual palette')
  await page.getByRole('button', { name: found.get(label), exact: true }).click()
  await page.getByRole('button', { name: '添加' + label + '节点', exact: true }).press('Enter')
  await fit(page)
  await until(async () => await wraps(page, type).count() === before + 1, 'created real ' + type)
}
async function withFixturePicker(app, filename, click) {
  await app.evaluate(({ dialog }, chosen) => {
    if (globalThis.__liteQaSavedFilePicker) throw new Error('QA picker already staged')
    const original = dialog.showOpenDialog
    globalThis.__liteQaSavedFilePicker = original
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original
      delete globalThis.__liteQaSavedFilePicker
      return { canceled: false, filePaths: [chosen] }
    }
  }, filename)
  try {
    await click()
  } finally {
    await app.evaluate(({ dialog }) => {
      if (globalThis.__liteQaSavedFilePicker) {
        dialog.showOpenDialog = globalThis.__liteQaSavedFilePicker
        delete globalThis.__liteQaSavedFilePicker
      }
    })
  }
}
function cardForText(page, type, marker) {
  return wraps(page, type).filter({ hasText: marker })
}
async function importFile(app, page, readPalette, filename, marker) {
  await createCard(page, readPalette, 'file', '文件')
  const empty = wraps(page, 'file').filter({
    has: page.getByRole('button', { name: '导入文件', exact: true })
  })
  assert.equal(await empty.count(), 1, 'unique empty file card')
  await withFixturePicker(app, filename, async () => {
    await empty.getByRole('button', { name: '导入文件', exact: true }).click()
    await cardForText(page, 'file', marker).locator('.file-asset-preview').waitFor({ timeout: 45000 })
  })
}
function assetCard(page, name) {
  return page.locator('.project-asset-card').filter({
    has: page.getByText(name, { exact: true })
  })
}
async function dragExisting(page, name, type, marker, expected) {
  const card = assetCard(page, name)
  await card.waitFor({ timeout: 15000 })
  const box = await card.locator('.asset-thumb').boundingBox()
  assert.ok(box, 'real project asset card has bounds')
  const [w, h] = await page.evaluate(() => [innerWidth, innerHeight])
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(w * 0.43, h * 0.55, { steps: 20 })
  await page.mouse.up()
  await until(async () => await cardForText(page, type, marker).count() === expected,
    'actual dragged project file retains all text', 30000)
}
function projectDocument(root, id) {
  const file = JSON.parse(fs.readFileSync(path.join(root, 'projects', id, 'project.json'), 'utf8'))
  assert.equal(file.meta.id, id)
  return file
}
function checkFileCards(root, id, markers, bytes) {
  const file = projectDocument(root, id)
  const records = Object.values(file.tldrawSnapshot?.store ?? {})
    .filter(r => r.typeName === 'shape' && r.type === 'node-card')
  const selected = records.filter(r => r.props?.nodeType === 'file' &&
    [markers.txt, markers.docx].includes(r.props?.text))
  assert.equal(selected.length, 5, '2 imported files + 2 reused DOCX + 1 library DOCX')
  const texts = records.filter(r => r.props?.nodeType === 'text' && r.props?.text === markers.txt)
  assert.equal(texts.length, 2, 'repeat TXT drops keep source text')
  for (const row of [...selected, ...texts]) {
    const p = row.props
    assert.ok(p.mediaId && p.mediaPath, 'file reuse lost original media binding')
    const expected = p.text === markers.txt ? bytes.txt : bytes.docx
    const filename = assetPath(root, id, { path: p.mediaPath, id: p.mediaId })
    assert.equal(hash(fs.readFileSync(filename)), hash(expected), 'reused file bytes changed')
  }
  assert.equal(new Set(selected.filter(r => r.props.text === markers.docx).map(r => r.props.mediaId)).size,
    2, 'project drops reuse the asset, library insertion makes a fresh copy')
  assert.ok(file.edges.some(e => e.from.portId === 'out-text' && e.to.portId === 'in-text'),
    'real user-created source-to-downstream text edge missing')
  return { fileNodes: selected.length, repeatedTxtNodes: texts.length, linked: true,
    copiedDocumentBytes: true }
}

// root harness supplies its existing home/open/extent/readPalette helpers.
// The test creates an independent scratch project so source clone checks
// retain their original two-node fixture.
async function guiFileReuseViaGui({ app, page, home, open, extent, readPalette, dataRoot, evidence }) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-native-gui-file-'))
  try {
    const suffix = crypto.randomUUID().slice(0, 8)
    const title = 'Lite file QA ' + suffix
    const nameTxt = 'qa-file-text-' + suffix
    const nameDocx = 'qa-file-docx-' + suffix
    const markers = { txt: 'QA-TXT-' + suffix, docx: 'QA-DOCX-' + suffix }
    const txt = Buffer.from(markers.txt, 'utf8')
    // Dependency is needed only by the real native DOCX exercise, after install.
    const AdmZip = require('adm-zip')
    const zip = new AdmZip()
    zip.addFile('word/document.xml', Buffer.from('<w:document><w:body><w:p><w:r><w:t>' +
      markers.docx + '</w:t></w:r></w:p></w:body></w:document>', 'utf8'))
    const docx = zip.toBuffer()
    const txtPath = path.join(folder, nameTxt + '.txt')
    const docxPath = path.join(folder, nameDocx + '.docx')
    fs.writeFileSync(txtPath, txt)
    fs.writeFileSync(docxPath, docx)

    await home(page)
    await page.getByRole('button', { name: '新建项目', exact: true }).click()
    await page.getByPlaceholder('给这个项目起个名字').fill(title)
    await page.getByRole('button', { name: '创建项目', exact: true }).click()
    const id = await extent()
    await importFile(app, page, readPalette, txtPath, markers.txt)
    await importFile(app, page, readPalette, docxPath, markers.docx)
    await fit(page)
    await evidence('09-gui-files-imported')

    // Saving to the actual resource library via its real asset action.
    await page.getByRole('button', { name: '打开资产管理', exact: true }).click()
    await assetCard(page, nameDocx).hover()
    await assetCard(page, nameDocx).getByRole('button', { name: '保存到资源库', exact: true }).click()
    await page.getByText('已保存到资源库：' + nameDocx, { exact: true }).waitFor()
    await home(page)
    assert.equal(await open(title, id), id)
    await page.getByRole('button', { name: '打开资产管理', exact: true }).click()
    for (let i = 1; i <= 2; i++) {
      await dragExisting(page, nameTxt, 'text', markers.txt, i)
      await dragExisting(page, nameDocx, 'file', markers.docx, i + 1)
    }
    await page.getByRole('button', { name: '资源库', exact: true }).click()
    await page.getByPlaceholder('搜索资源库').fill(nameDocx)
    await page.getByRole('button', { name: '加入资源「' + nameDocx + '」', exact: true }).press('Enter')
    await until(async () => await cardForText(page, 'file', markers.docx).count() === 4,
      'actual library insertion retains copied DOCX body', 30000)
    // Close the real panel before placing a fresh empty downstream node.
    await page.getByRole('button', { name: '关闭面板', exact: true }).click()
    await createCard(page, readPalette, 'text', '文本')
    const target = wraps(page, 'text').filter({
      has: page.getByRole('button', { name: '输入文本', exact: true })
    })
    assert.equal(await target.count(), 1)
    const source = cardForText(page, 'file', markers.docx).last()
    await fit(page)
    // File's primary idle connector is out-file. A reverse text drag reveals out-text.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await page.waitForTimeout(320)
    const sourcePort = source.locator('.port-dot.out[data-port-id="out-text"]')
    const targetPort = target.locator('.port-dot.in[data-port-id="in-text"]')
    await targetPort.waitFor({ state: 'visible', timeout: 5000 })
    assert.equal(await targetPort.count(), 1, 'unique downstream text input')
    const p2 = await targetPort.boundingBox()
    assert.ok(p2 && p2.width > 0 && p2.height > 0, 'actual downstream text input absent')
    await page.mouse.move(p2.x + p2.width / 2, p2.y + p2.height / 2)
    await page.mouse.down()
    try {
      await page.mouse.move(p2.x + p2.width / 2 - 28, p2.y + p2.height / 2, { steps: 4 })
      await sourcePort.waitFor({ state: 'visible', timeout: 5000 })
      assert.equal(await sourcePort.count(), 1, 'unique revealed file text output')
      const p1 = await sourcePort.boundingBox()
      assert.ok(p1 && p1.width > 0 && p1.height > 0, 'reverse drag did not reveal file text output')
      await page.mouse.move(p1.x + p1.width / 2, p1.y + p1.height / 2, { steps: 14 })
    } finally { await page.mouse.up() }
    await target.locator('.port-dot.in.connected[data-port-id="in-text"]').waitFor({ state: 'attached' })
    await target.hover()
    await target.getByRole('button', {name:'运行节点', exact:true}).click()
    await until(async () => (await target.locator('.node-text-result-body').allTextContents()).includes(markers.docx),
      'actual downstream text result from reused DOCX', 30000)
    await evidence('10-gui-file-reuse-graph')
    await home(page)
    const saved = checkFileCards(dataRoot, id, markers, { txt, docx })
    assert.equal(await open(title, id), id)
    await until(async () => await cardForText(page, 'file', markers.docx).count() === 4,
      'reopened file nodes render intact text', 30000)
    await home(page)
    return { ...saved, projectId: id, reopened: true, guiOnly: true }
  } finally {
    fs.rmSync(folder, { recursive: true, force: true })
  }
}

module.exports={guiFileReuseViaGui, checkFileCards}
