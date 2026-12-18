// Deterministic browser fixture. Uses the real node registry, editor, selectors and
// output projection. No model generation, external capability or desktop IPC.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { launchQaBrowser } = require('./qa-browser.cjs')
const { qaOutputPath } = require('./qa-output.cjs')

;(async () => {
  const output = qaOutputPath('qa/pi-process')
  fs.mkdirSync(output, { recursive: true })
  const browser = await launchQaBrowser()
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => {
    if (error.message !== 'The source image cannot be decoded.' && !error.stack?.includes('fetchTranslation'))
      errors.push(error.message)
  })
  const pin = {featureKey:'qa.process',expectedModelKey:'studio::text',requestBudgetBytes:8192}
  const initial = { modelKey:'', featureKey:pin.featureKey, mode:'text', system:'整理脚本', futureField:'应保留',
    maxTokens:1024, retry:{maxRetries:2,backoffMs:1000} }
  const panel = page.locator('.ai-process-settings')
  const card = page.locator('[data-node-id="shape:pi-processor"]')
  const task = panel.getByRole('textbox', { name:'系统提示词' })
  const model = panel.locator('[id^="ai-process-model-"]')
  const mode = panel.locator('[id^="ai-process-output-"]')
  const schema = panel.locator('[id^="ai-process-schema-"]')
  const advance = panel.locator('summary')
  const retry = panel.getByRole('spinbutton', {name:'自动重试'})
  const capability = panel.locator('.cap-summary')
  const checks = []
  const done = name => { checks.push(name); console.log('✓',name) }
  const snapshot = name => page.screenshot({ path: output + '/' + name + '.png' })
  const change = (config, meta={}, exec='idle') => page.evaluate(async ({config,meta,exec})=>{
    const ed=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
    ed.updateShape({ id:'shape:pi-processor',type:'node-card',props:{config:JSON.stringify(config),exec},meta })
  }, {config,meta,exec})
  const config = () => page.evaluate(async () => {
    const ed=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
    return JSON.parse(ed.getShape('shape:pi-processor').props.config)
  })
  const outputPorts = () => page.evaluate(async () => {
    const ed=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
    return ed.getBindingsToShape('shape:pi-processor','arrow')
      .filter(b=>b.props.terminal==='start').map(b=>ed.getShape(b.fromId).meta.fromPort)
  })
  const choose = async (trigger,name) => {
    await trigger.click()
    await page.getByRole('option',{name,exact:true}).click()
    await panel.waitFor()
  }
  try {
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5173',{timeout:45000})
    await page.waitForSelector('.tl-canvas',{timeout:30000})
    await page.evaluate(async init=>{
      const editor=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const {createEdge}=await import('/src/canvas/graph.ts')
      const {useGatewayStore}=await import('/src/stores/gateway.ts')
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      const provider = (id,name) => ({id,name,legacyProviderId:'old-'+id,hasApiKey:true,models:[
        {id:'text',name:'写作',modality:'text',operations:['text.generate']},
        {id:'bad',name:'不支持文本生成',modality:'text',operations:[]}
      ]})
      window.processQa = { binding:'studio',lookups:0,paid:0 }
      window.api.gateway.chatStart=async()=>{window.processQa.paid++;throw new Error('禁止外部模型请求')}
      window.api.models.resolveBinding = async({featureKey,operation})=>{
        if(featureKey!==init.featureKey||operation!=='text.generate') return {ok:false}
        window.processQa.lookups++
        return {ok:true,data:{providerId:window.processQa.binding,modelId:'text'}}
      }
      window.api.listSkills=async()=>({ok:true,data:[{
        schemaVersion:1,id:'qa-story',version:'1',name:'脚本整理',description:'按镜头整理',
        instructions:'保留动作。',requiredTools:[],resources:{},contentHash:'sha256:'+'a'.repeat(64)
      }]})
      useGatewayStore.setState({loaded:true,providers:[provider('local','本地'),provider('studio','工作室')],modelBindings:[]})
      const create = (name,nodeType,x,props) => editor.createShape({
        id:'shape:pi-'+name,type:'node-card',x,y:110,props:{nodeType,...props}
      })
      create('source','text',190,{title:'脚本原稿',text:'女孩推门而入。'})
      create('processor','ai-process',610,{title:'AI 处理',config:JSON.stringify(init)})
      create('target','image-gen',1040,{title:'下游'})
      if (!createEdge(editor,{shapeId:'shape:pi-source',portId:'out-text'},{shapeId:'shape:pi-processor',portId:'in-text'}) ||
          !createEdge(editor,{shapeId:'shape:pi-processor',portId:'out-text'},{shapeId:'shape:pi-target',portId:'in-text'}))
        throw new Error('建立测试链失败')
      editor.setCamera({x:21,y:0,z:.88},{immediate:true})
      editor.selectNone()
    },initial)
    await card.getByRole('button',{name:'配置处理设置',exact:true}).click()
    await task.waitFor()
    await model.filter({hasText:'跟随默认 · 写作（工作室）'}).waitFor()
    assert.equal((await config()).modelKey,'')
    assert.equal(await card.locator('.connected-inputs').count(),1)
    assert.equal(await panel.locator('details').evaluate(el=>el.open),false)
    assert.equal(await task.inputValue(),initial.system)
    done('卡片入口、真实引用、非首项默认模型、不写死默认、折叠高级设置')

    const lookups = await page.evaluate(()=>window.processQa.lookups)
    await task.fill('提取动作和时长')
    await choose(mode,'Markdown')
    assert.equal((await config()).system,'提取动作和时长')
    assert.deepEqual(await outputPorts(),['out-markdown'])
    assert.equal(await page.evaluate(()=>window.processQa.lookups),lookups)
    await page.evaluate(async () => { (await import('/src/stores/editor.ts')).useEditorStore.getState().editor.undo() })
    assert.equal((await config()).mode,'text')
    assert.deepEqual(await outputPorts(),['out-text'])
    done('任务草稿与格式同时保存、移动正式输出连线、单步撤销、不重复请求绑定')

    await model.click()
    assert.equal(await page.getByRole('option',{name:/不支持文本生成/}).count(),0)
    await page.getByRole('option',{name:'本地 · 写作',exact:true}).click()
    assert.equal((await config()).modelKey,'local::text')
    await choose(model,'跟随默认模型')
    assert.equal((await config()).modelKey,'')
    await change({...initial,modelKey:'old-studio::text'})
    await model.filter({hasText:'写作（工作室）'}).waitFor()
    assert.equal((await config()).modelKey,'old-studio::text')
    await change({...initial,modelKey:'missing::text'})
    await model.filter({hasText:'原模型不可用'}).waitFor()
    await page.waitForFunction(()=>document.querySelector('[data-node-id="shape:pi-processor"] .node-run-btn')?.disabled)
    await choose(model,'跟随默认模型')
    await model.filter({hasText:'跟随默认 · 写作（工作室）'}).waitFor()
    await page.evaluate(async()=>{
      window.processQa.binding='local'
      ;(await import('/src/stores/gateway.ts')).useGatewayStore.setState({modelBindings:[]})
    })
    await model.filter({hasText:'跟随默认 · 写作（本地）'}).waitFor()
    done('模型切换、旧供应商别名、未知模型不回退、切换默认绑定即时更新')

    await choose(mode,'JSON')
    assert.deepEqual((await config()).jsonSchema,{id:'json.any',version:1})
    await choose(schema,'分镜（storyboard.shots@1）')
    assert.deepEqual((await config()).jsonSchema,{id:'storyboard.shots',version:1})
    assert.deepEqual(await outputPorts(),['out-text'],'不兼容时不能删除已有连线')
    await panel.getByText(/有 1 条连线仍接在其他输出端口/).waitFor()
    const metrics=[]
    for(const [width,height] of [[1366,768],[1024,650]]){
      await page.setViewportSize({width,height})
      await page.waitForTimeout(120)
      const measured = await panel.evaluate(el=>{
        const bounds=el.getBoundingClientRect()
        const entries=[...el.querySelectorAll('.app-select-trigger,.cap-summary,summary')]
        return {height:bounds.height,bottom:bounds.bottom,overflow:el.scrollWidth-el.clientWidth,
          right:entries.map(btn=>Math.round(btn.getBoundingClientRect().right-btn.querySelector('.app-select-chevron,svg').getBoundingClientRect().right)),
          hits:entries.flatMap(btn=>{
            const b=btn.getBoundingClientRect()
            return [.1,.5,.9].map(x=>btn.contains(document.elementFromPoint(b.left+b.width*x,b.top+b.height/2)))
          })}
      })
      assert.ok(measured.bottom<=height && measured.overflow<=1)
      assert.equal(measured.right.length,5)
      assert.ok(measured.right.every(px=>px>=0 && px<=22),JSON.stringify(measured))
      assert.ok(measured.hits.every(Boolean))
      metrics.push({viewport:{width,height},...measured})
    }
    await page.setViewportSize({width:1366,height:768})
    done('两尺寸 5 组右侧箭头、30 个点击点、无横向溢出、结构化输出')
    await advance.click()
    await panel.getByRole('spinbutton',{name:'最大输出'}).fill('512')
    assert.equal((await config()).maxTokens,512)
    await panel.getByRole('spinbutton',{name:'最大输出'}).fill('25')
    await task.focus()
    assert.equal((await config()).maxTokens,512)
    await retry.fill('4')
    await task.focus()
    assert.equal((await config()).retry.maxRetries,4)
    await capability.click()
    await page.getByRole('checkbox',{name:'脚本整理 · 1'}).check()
    await page.getByRole('button',{name:'应用选择',exact:true}).click()
    await page.locator('.modal-shell-overlay').waitFor({state:'hidden'})
    assert.equal((await config()).agent.skills[0].id,'qa-story')
    assert.equal((await config()).futureField,'应保留')
    assert.ok(await retry.isDisabled())
    assert.equal(await retry.inputValue(),'0')
    assert.equal((await config()).retry.maxRetries,4,'切换能力不能破坏原有参数')
    await snapshot('advanced')
    await advance.click()
    done('数字输入范围、弹窗跨层、启用技能禁自动重试、保留兼容配置')

    const current=await config()
    const success={nodeRun:{runId:'qa',status:'success',startedAt:1,inputs:{}},
      nodeResult:JSON.stringify({kind:'json',data:{shots:[{id:'01',scene:'面包店'}]}})}
    await change(current,success)
    await card.getByText(/格式通过/).waitFor()
    const reader=card.getByRole('textbox',{name:'完整处理结果'})
    assert.equal(JSON.parse(await reader.textContent()).shots[0].scene,'面包店')
    await snapshot('validated')
    await change(current,{...success,nodeResult:JSON.stringify({kind:'json',data:{shots:'错'}})})
    await card.getByText(/上次结果不符合/).waitFor()
    assert.equal(await reader.count(),0)
    await snapshot('stale')
    done('有效结果只读预览、失效历史结果不得冒充可用输出')

    const frozen={...initial,mode:'json',jsonSchema:{id:'storyboard.shots',version:2},flowJsonModel:pin}
    await change(frozen,{},'idle')
    await panel.getByText(/绑定已变更/).waitFor()
    assert.equal(await task.isEditable(),false)
    assert.ok(await model.isDisabled() && await mode.isDisabled() && await schema.isDisabled())
    assert.equal(await capability.count(),0)
    assert.equal(await schema.textContent(),'storyboard.shots@2')
    await snapshot('pinned')
    await change({...frozen,flowJsonModel:null})
    const invalidPin=panel.locator('.process-notice[role="alert"]')
    await invalidPin.waitFor()
    assert.equal(await invalidPin.innerText(),
      'Agent Flow 固定的模型、JSON 格式或节点能力不匹配。请在流程定义中修正，并发布新版本。')
    assert.equal((await config()).flowJsonModel,null,'malformed pin must not silently become an editable standalone node')
    assert.equal(await task.isEditable(),false)
    assert.ok(await model.isDisabled() && await mode.isDisabled() && await schema.isDisabled())
    assert.equal(await capability.count(),0)
    assert.ok(await card.locator('.node-run-btn').isDisabled())
    assert.equal(await page.evaluate(()=>window.processQa.paid),0)
    await snapshot('invalid-pin')
    await change({...initial,mode:'json',jsonSchema:{id:'missing',version:1}})
    await panel.getByRole('alert').filter({hasText:'JSON 格式无效'}).waitFor()
    assert.ok(await card.locator('.node-run-btn').isDisabled())
    await choose(schema,'通用 JSON（json.any@1）')
    await page.waitForFunction(()=>document.querySelector('[data-node-id="shape:pi-processor"] .node-run-btn')?.disabled===false)
    assert.deepEqual((await config()).jsonSchema,{id:'json.any',version:1})
    await change(initial,{nodeRun:{runId:'busy',status:'running',startedAt:Date.now(),inputs:{}}},'running')
    await panel.getByText('运行期间设置只读。').waitFor()
    assert.equal(await task.isEditable(),false)
    assert.ok(await model.isDisabled() && await mode.isDisabled() && await capability.isDisabled())
    assert.deepEqual(await config(),initial)
    assert.equal(await page.evaluate(()=>window.processQa.paid),0)
    assert.deepEqual(errors,[])
    done('Agent Flow 指定模型、非法标记、运行中防误改、0 次真实生成')
    await page.evaluate(async()=>{(await import('/src/stores/nodePanel.ts')).useNodePanelStore.getState().close()})
    await change(initial,{nodeRun:null,nodeResult:''})
    await card.locator('.connected-inputs button').click()
    await page.locator('.reference-fullview').filter({hasText:'女孩推门而入。'}).waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.reference-fullview').waitFor({state:'hidden'})
    const position=()=>page.evaluate(async()=>{
      const ed=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const {x,y}=ed.getShape('shape:pi-processor')
      return {x,y}
    })
    const drag=async(locator,x,y,dx,dy)=>{
      const rect=await locator.boundingBox()
      await page.mouse.move(rect.x+x,rect.y+y)
      await page.mouse.down()
      await page.mouse.move(rect.x+x+dx,rect.y+y+dy,{steps:10})
      await page.mouse.up()
    }
    const original=await position()
    await drag(card.locator('.process-task-preview p'),10,8,60,25)
    const moved=await position()
    assert.ok(moved.x>original.x+20 && moved.y>original.y+10,'配置摘要是拖动面，不是控件')
    await change(initial,{...success,nodeResult:JSON.stringify({kind:'text',text:'这是一行可以拖选的完整结果，拖选文字不应移动画布。'})})
    await reader.waitFor()
    const rtext=reader.locator('[data-node-natural-content]')
    await drag(rtext,6,8,125,0)
    assert.ok(await page.evaluate(()=>window.getSelection().toString().length>2))
    assert.deepEqual(await position(),moved)
    done('真实引用详情、任务摘要可拖动、只读结果可选字且不移动节点')

    await change(initial,{nodeRun:null,nodeResult:''})
    await page.evaluate(async()=>{
      const ed=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      ed.deleteShapes(ed.getBindingsToShape('shape:pi-processor','arrow').filter(b=>b.props.terminal==='end').map(b=>b.fromId))
    })
    await card.locator('.connected-inputs').waitFor({state:'detached'})
    await card.locator('.node-run-btn').click()
    await page.getByText('补充运行输入',{exact:true}).waitFor()
    await page.getByRole('button',{name:'取消运行',exact:true}).click()
    await page.getByText('补充运行输入',{exact:true}).waitFor({state:'hidden'})
    assert.equal(await page.evaluate(()=>window.processQa.paid),0)
    assert.deepEqual(errors,[])
    done('临时补输入可达，取消不发起模型请求')
    await page.evaluate(async()=>{
      const ed=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const {createEdge}=await import('/src/canvas/graph.ts')
      for(let i=0;i<2;i++) {
        const id=`shape:pi-image-${i}`
        ed.createShape({id,type:'node-card',x:120,y:400+i*250,props:{nodeType:'image',title:`参考图${i+1}`,mediaId:`qa-image-${i}`,mediaPath:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ1EAAAAASUVORK5CYII=',mediaMime:'image/png'}})
        if (!createEdge(ed,{shapeId:id,portId:'out-image'},{shapeId:'shape:pi-processor',portId:'in-images'}))
          throw new Error('无法把图片连接到 AI 处理节点')
      }
    })
    await card.locator('.connected-inputs').waitFor()
    assert.equal(await card.locator('.connected-inputs button').count(),2)
    assert.ok(await card.locator('.node-run-btn').isEnabled())
    assert.equal(await page.evaluate(()=>window.processQa.paid),0)
    done('两张图片可连接至 AI 处理，图片单独输入可运行')
    fs.writeFileSync(output+'/result.json',JSON.stringify({checks,metrics,errors},null,2))
  } catch (error) {
    await snapshot('failure').catch(()=>{})
    throw error
  } finally {
    await browser.close()
  }
})().catch(error=>{console.error(error);process.exitCode=1})
