/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const assert = require('node:assert/strict')
const { launchQaBrowser } = require('./qa-browser.cjs')

async function main() {
  const browser = await launchQaBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    await page.goto(process.env.BROWSER_ORIGIN || 'http://127.0.0.1:5202')
    await page.waitForFunction(() => Boolean(window.__canvasEditor))
    const resultId = await page.evaluate(async () => {
      const { createEdge } = await import('/src/canvas/graph.ts')
      const { materializeArtifact } = await import('/src/canvas/artifact-materializer.ts')
      const editor = window.__canvasEditor
      const image = (color, width, height) => {
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const context = canvas.getContext('2d')
        context.fillStyle = color
        context.fillRect(0, 0, canvas.width, canvas.height)
        return canvas.toDataURL()
      }
      const config = JSON.stringify({
        version: 1, instruction: '保留原有批注',
        annotations: [
          { id: 'rect', type: 'rect', color: 'red', points: [{ x: .15, y: .15 }, { x: .55, y: .5 }], strokeWidth: 4 },
          { id: 'arrow', type: 'arrow', color: 'blue', points: [{ x: .7, y: .65 }, { x: .4, y: .4 }], strokeWidth: 4 },
          { id: 'text', type: 'text', color: 'yellow', points: [{ x: .2, y: .7 }], text: '原批注' }
        ]
      })
      editor.createShapes([
        { id: 'shape:edit-source', type: 'node-card', x: 80, y: 200, props: {
          nodeType: 'image', mediaId: 'qa-source', mediaPath: image('#6b7f75', 360, 640), mediaMime: 'image/png'
        } },
        { id: 'shape:image-edit-producer', type: 'node-card', x: 480, y: 200, props: {
          nodeType: 'image-edit', title: 'P图原节点', config
        } },
        { id: 'shape:edit-instructions', type: 'node-card', x: 80, y: 530, props: {
          nodeType: 'text', title: '文字说明', text: '增强光线'
        } }
      ])
      if (!createEdge(editor, { shapeId: 'shape:edit-source', portId: 'out-image' },
        { shapeId: 'shape:image-edit-producer', portId: 'in-image' })) throw new Error('Missing image input')
      if (!createEdge(editor, { shapeId: 'shape:edit-instructions', portId: 'out-text' },
        { shapeId: 'shape:image-edit-producer', portId: 'in-text' })) throw new Error('Missing text input')
      materializeArtifact(editor, editor.getShape('shape:image-edit-producer'), {
        kind: 'image', mediaId: 'qa-result', mediaPath: image('#8aa3c4', 640, 640),
        mime: 'image/png', portId: 'out-image', title: 'P图结果'
      }, 'qa-image-edit')
      const artifact = editor.getCurrentPageShapes().find((shape) => shape.props.mediaId === 'qa-result')
      editor.select('shape:image-edit-producer', artifact.id)
      editor.zoomToSelection({ animation: { duration: 0 } })
      return artifact.id
    })
    const producer = page.locator('[data-node-id="shape:image-edit-producer"]')
    const preview = producer.getByRole('img', { name: '已引用的原图预览' })
    await preview.waitFor()
    assert.equal(await preview.evaluate((element) => getComputedStyle(element).objectFit), 'contain')
    assert.equal(await producer.getByText('已引用原图', { exact: true }).count(), 0)
    assert.equal(await preview.evaluate((element) => getComputedStyle(element.parentElement).borderRadius), '8px')
    assert.equal(await producer.locator('.connected-inputs .reference-thumb').count(), 0)
    assert.equal(await producer.locator('.connected-inputs .connected-input-text').count(), 1)
    await producer.getByRole('button', { name: '打开工作台' }).waitFor()
    await page.evaluate((id) => {
      window.__canvasEditor.select(id)
      window.__canvasEditor.zoomToSelection({ animation: { duration: 0 } })
    }, resultId)
    const artifact = page.locator(`[data-node-id="${resultId}"]`)
    const name = artifact.locator('.node-title')
    const initialPosition = () => page.evaluate((id) => window.__canvasEditor.getShape(id).x, resultId)
    const x = await initialPosition()
    await name.click()
    assert.equal(await name.getAttribute('contenteditable'), 'false')
    const title = await name.boundingBox()
    await page.mouse.move(title.x + 15, title.y + title.height / 2)
    await page.mouse.down()
    await page.mouse.move(title.x + 65, title.y + title.height / 2, { steps: 6 })
    await page.mouse.up()
    assert.ok(await initialPosition() > x, 'dragging the title moves the node')
    assert.equal(await name.getAttribute('contenteditable'), 'false')
    await name.dblclick()
    await artifact.getByRole('textbox', { name: '节点名称' }).waitFor()
    const titleStyle = await name.evaluate((element) => {
      const style = getComputedStyle(element)
      return { height: style.height, border: style.boxShadow }
    })
    assert.equal(titleStyle.height, '24px')
    assert.match(titleStyle.border, /rgb\(0, 0, 0\)/)
    await name.press('Enter')

    const edit = artifact.getByRole('button', { name: '对当前图片添加标注并 P 图' })
    await edit.click()
    const dialog = page.getByRole('dialog', { name: 'P图工作台' })
    await dialog.waitFor()
    await dialog.locator('.image-edit-plane').waitFor()
    assert.equal(await dialog.locator('.modal-shell-title-icon svg').count(), 1)
    assert.equal(await dialog.getByRole('region', { name: '标注工具' }).count(), 1)
    assert.equal(await dialog.getByRole('region', { name: '生成配置' }).count(), 1)
    assert.equal(await dialog.getByRole('combobox', { name: '选择画幅比例' }).count(), 0)
    assert.equal(await dialog.locator('.image-edit-rect-corner').count(), 4)
    assert.equal(await dialog.locator('path.image-edit-mark').count(), 1)
    assert.equal(await dialog.locator('.image-edit-text-group').textContent(), '原批注')
    await dialog.getByRole('button', { name: '原图对比' }).click()
    await dialog.getByRole('img', { name: 'P图结果' }).waitFor()
    assert.deepEqual(await dialog.locator('.image-edit-compare-label').allTextContents(), ['原图'])
    const slider = dialog.getByRole('slider', { name: '移动原图对比分隔线' })
    assert.equal(await slider.inputValue(), '50')
    const track = await slider.boundingBox()
    assert.ok(Math.abs(track.width / track.height - 9 / 16) < 0.002, 'the comparison uses the original portrait ratio')
    await page.mouse.move(track.x + track.width / 2, track.y + track.height / 2)
    await page.mouse.down()
    await page.mouse.move(track.x + track.width * 0.72, track.y + track.height / 2, { steps: 6 })
    await page.mouse.up()
    assert.ok(Number(await slider.inputValue()) > 65)
    await dialog.getByRole('button', { name: '标注视图' }).click()
    await dialog.getByRole('button', { name: '文字', exact: true }).click()
    const plane = await dialog.locator('.image-edit-plane').boundingBox()
    await page.mouse.click(plane.x + plane.width * 0.65, plane.y + plane.height * 0.25)
    const annotation = dialog.getByRole('textbox', { name: '输入图片标注文字' })
    await annotation.fill('新增批注')
    await annotation.press('Enter')
    assert.equal(await dialog.locator('.image-edit-text').count(), 2)
    await dialog.getByRole('textbox', { name: '修改说明' }).fill('继续调整光线')
    if (process.env.IMAGE_EDIT_SCREENSHOT) await dialog.screenshot({ path: process.env.IMAGE_EDIT_SCREENSHOT })
    for (const [width, height] of [[1440, 900], [1366, 768], [1024, 650], [700, 650]]) {
      await page.setViewportSize({ width, height })
      const bounds = await dialog.boundingBox()
      assert.ok(bounds.width <= Math.min(1320, width - 48) + 0.5 && bounds.x >= 0 && bounds.y >= 0)
      assert.ok(bounds.height <= Math.min(800, height - 48) + 0.5 && bounds.y + bounds.height <= height)
      if (width === 1440) assert.ok(bounds.width >= 1319 && bounds.height >= 799)
      const settings = dialog.locator('.image-edit-sidebar')
      const imageRegion = dialog.locator('.image-edit-preview')
      const before = await imageRegion.boundingBox()
      assert.ok(before.height > 150)
      const imagePlane = await dialog.locator('.image-edit-plane').boundingBox()
      assert.ok(Math.abs(imagePlane.width / imagePlane.height - 9 / 16) < 0.002, 'resizing never stretches the portrait')
      if (width === 1440) {
        const instruction = await dialog.getByRole('textbox', { name: '修改说明' }).boundingBox()
        assert.ok(instruction.y > bounds.y + bounds.height / 2, 'instructions are placed in the lower part of the workbench')
      }
      await imageRegion.hover()
      await page.mouse.wheel(0, 600)
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      assert.deepEqual(await imageRegion.boundingBox(), before, 'wheel on the image does not scroll its workspace')
      await dialog.getByRole('button', { name: '运行 P 图' }).scrollIntoViewIfNeeded()
      assert.ok(await dialog.getByRole('button', { name: '运行 P 图' }).isVisible())
      if (width === 700) assert.ok(await settings.evaluate(element => element.scrollHeight > element.clientHeight && element.scrollTop > 0))
      assert.deepEqual(await imageRegion.boundingBox(), before, 'scrolling the settings does not move the image')
      const plane = dialog.locator('.image-edit-plane')
      const planeBefore = await plane.boundingBox()
      for (const control of [
        dialog.getByRole('button', { name: '运行 P 图' }),
        dialog.getByRole('button', { name: '矩形', exact: true })
      ]) {
        await control.scrollIntoViewIfNeeded()
        assert.ok(await control.isVisible())
        assert.ok(await control.evaluate(el => {
          const box = el.getBoundingClientRect()
          return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
        }), width + ': sidebar control must be reachable')
      }
      const after = await plane.boundingBox()
      assert.ok(Math.abs(planeBefore.y - after.y) < 1, width + ': scrolling controls moved the image')
    }
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.evaluate((id) => {
      window.__canvasEditor.select(id)
      window.__canvasEditor.zoomToSelection({ animation: { duration: 0 } })
    }, resultId)
    await edit.click()
    assert.equal(await dialog.getByRole('textbox', { name: '修改说明' }).inputValue(), '继续调整光线')
    assert.deepEqual(await dialog.locator('.image-edit-text').allTextContents(), ['原批注', '新增批注'])
    const producers = await page.evaluate(() => window.__canvasEditor.getCurrentPageShapes()
      .filter((shape) => shape.props.nodeType === 'image-edit'))
    assert.equal(producers.length, 1)
    assert.equal(JSON.parse(producers[0].props.config).instruction, '继续调整光线')
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await page.evaluate(() => {
      const editor = window.__canvasEditor
      editor.updateShape({ id: 'shape:image-edit-producer', type: 'node-card', props: { config: '{}' } })
      editor.select('shape:image-edit-producer')
      editor.zoomToSelection({ animation: { duration: 0 } })
    })
    await producer.getByRole('button', { name: '打开工作台' }).click()
    await dialog.locator('.image-edit-plane').waitFor()
    assert.equal(await dialog.getByRole('textbox', { name: '修改说明' }).inputValue(), '')
    assert.equal(await dialog.getByText('请填写修改说明或添加至少一个标注', { exact: true }).count(), 0)
    assert.ok(await dialog.getByRole('button', { name: '运行 P 图' }).isDisabled())
    await dialog.getByRole('button', { name: '原图对比' }).click()
    assert.deepEqual(await dialog.locator('.image-edit-compare-label').allTextContents(), ['原图'])
    console.log('PASS: image edit layout, title drag and double-click, comparison drag, and reopening saved annotations')
  } finally {
    await browser.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
