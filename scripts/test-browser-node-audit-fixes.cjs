// Local renderer + browser demo. No generation, provider account or project data needed.
const { launchQaBrowser } = require('./qa-browser.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

;(async () => {
  const output = process.env.CANVAS_AUDIT_OUTPUT || 'qa/node-audit-fixes'
  fs.mkdirSync(output, { recursive: true })
  const browser = await launchQaBrowser()
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(12000)
  let step = 'boot'
  try {
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5173', {waitUntil:'domcontentloaded',timeout:70000})
    await page.waitForFunction(() => !!window.api?.listProjects, undefined, {timeout:70000})
    await page.evaluate(async () => {
      const { useAppStore } = await import('/src/stores/app.ts')
      if (!useAppStore.getState().currentProject) {
        const projects = await window.api.listProjects()
        useAppStore.getState().openProject(projects.data.find(p => p.id === 'demo'))
      }
    })
    await page.waitForFunction(() => !!window.__canvasEditor)
    const fixture = async (rows) => page.evaluate(async rows => {
      const editor = window.__canvasEditor
      const { getNodeType } = await import('/src/nodes/registry.tsx')
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      editor.createShapes(rows.map(([id, type, x, y, extra, run]) => ({
        id: 'shape:' + id, type: 'node-card', x, y,
        props: { nodeType: type, title: getNodeType(type).label, ...getNodeType(type).defaultSize,
          config: getNodeType(type).initialConfig || '', ...extra },
        ...(run ? { meta: { nodeRun: { runId: id, inputs: {}, startedAt: 1, ...run } } } : {})
      })))
      editor.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
      editor.selectNone()
    }, rows)
    const card = id => page.locator(`[data-node-id="shape:${id}"]`)
    const shot = name => page.screenshot({ path: path.join(output, name + '.png') })
    step = 'N01/N02'
    await fixture([
      ['idle','text',120,90,{}], ['cancel','text',520,90,{exec:'cancelled'}],
      ['blocked','text',920,90,{}, {status:'skipped',rootCauseIds:['parent']}],
      ['review','text',120,470,{}, {status:'failed',requiresResultCheck:true}],
      ['wait','text',520,470,{exec:'pending'}], ['queue','text',920,470,{exec:'queued'}]
    ])
    for (const [id,label] of [['cancel','已取消'],['blocked','上游受阻'],['review','结果待核对']]) {
      const badge=card(id).locator('.node-status-caption')
      await badge.waitFor()
      assert.equal((await badge.innerText()).trim(),label)
      await badge.focus()
      assert.ok(await badge.evaluate(e => e === document.activeElement))
      assert.equal(await card(id).locator('.node-header').evaluate(e => e.offsetHeight),36)
    }
    assert.equal(await card('idle').locator('.node-status-caption').count(),0)
    for (const [id,label] of [['wait','等待执行'],['queue','已排队']]) {
      const overlay=card(id).locator('.node-execution-overlay')
      assert.match(await overlay.innerText(),new RegExp(label))
      assert.equal(await overlay.getByRole('progressbar').count(),0)
    }
    await page.locator('body').click({position:{x:1400,y:860}})
    await shot('N01-N02-status')
    step = 'N03'
    await fixture([['image','image-gen',160,110,{config:''}], ['video','video',715,110,{config:JSON.stringify({mode:'reference',params:{duration:7}})}]])
    for (const [id,readable] of [['image','渠道、模型'],['video','多参考']]) {
      await card(id).getByRole('button',{name:'打开节点说明'}).click()
      const panel=page.locator('#contract-tabpanel-settings')
      const summary = panel.locator('.contract-card-parameter-summary')
      await summary.waitFor({state:'visible'})
      assert.ok((await summary.innerText()).includes(readable),id+': '+await summary.innerText())
      if (id==='video') assert.ok(!(await panel.locator('pre').isVisible()))
      await shot('N03-'+id)
      await panel.getByRole('button',{name:'返回节点卡片调整'}).click()
      await panel.waitFor({state:'hidden'})
      assert.deepEqual(await page.evaluate(()=>[...window.__canvasEditor.getSelectedShapeIds()]),['shape:'+id])
    }
    step = 'N04'
    await fixture([['source','text',200,160,{text:'测试'}],['target','image-gen',680,160,{}]])
    const source=await card('source').locator('.port-dot.out').first().boundingBox()
    await page.mouse.move(source.x+source.width/2,source.y+source.height/2)
    await page.mouse.down()
    await page.mouse.move(source.x+80,source.y+20,{steps:5})
    const targetPort=card('target').locator('.port-dot.in.ok[data-port-id="in-text"]')
    const hit=await targetPort.boundingBox()
    await page.mouse.move(hit.x+hit.width/2,hit.y+hit.height/2,{steps:12})
    await page.mouse.up()
    await page.waitForFunction(async()=>{
      const {nodePageIndex}=await import('/src/canvas/node-page-index.ts')
      return nodePageIndex(window.__canvasEditor).orderedIncomingByNode.get('shape:target')?.some(edge=>edge.fromPort==='out-text'&&edge.toPort==='in-text')
    })
    const feedback=(await page.locator('.global-toast').allTextContents()).join(' ')
    assert.doesNotMatch(feedback,/不接收|落点|已改连/)
    await shot('N04-connected')
    step = 'N05'
    await fixture([['crop','image-crop',240,120,{}],['voice','voice-design',780,120,{}]])
    await card('voice').getByRole('button',{name:'打开节点说明'}).click()
    await page.locator('#contract-tabpanel-settings').getByText(/试听文本和音色 ID/).waitFor()
    await page.getByRole('button',{name:'返回节点卡片调整'}).click()
    await card('crop').getByRole('button',{name:'打开节点说明'}).click()
    await page.getByRole('tab',{name:'输入输出'}).click()
    const harness=page.locator('.contract-test-harness')
    const test=harness.getByRole('button',{name:'测试此节点'})
    assert.ok(await test.isDisabled())
    assert.match(await harness.innerText(),/先选择原图/)
    await shot('N05-required')
    await page.evaluate(async()=>{
      const {useMediaStore}=await import('/src/stores/media.ts')
      const {useAppStore}=await import('/src/stores/app.ts')
      useMediaStore.setState({projectId:useAppStore.getState().currentProject.id,loaded:true,assets:[
        {id:'audit-input',name:'验收原图',kind:'image',mime:'image/png',path:'fixture.png',createdAt:1}
      ]})
    })
    await harness.getByRole('combobox').first().click()
    await page.getByRole('option',{name:/验收原图/}).click()
    assert.ok(await test.isEnabled())
    await shot('N05-selected')
    console.log('PASS N01–N05: status, queue, three card settings, actual text→image drag, crop missing→selected')
  } catch(e) {
    console.error(step, e.message)
    await page.screenshot({path:path.join(output,'failure.png'),timeout:3000}).catch(()=>{})
    throw e
  } finally { await browser.close() }
})().catch(e=>{console.error(e);process.exitCode=1})
