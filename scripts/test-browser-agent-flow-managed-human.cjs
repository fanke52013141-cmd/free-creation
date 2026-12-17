/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const { qaOutputPath } = require('./qa-output.cjs')
const { launchQaBrowser } = require('./qa-browser.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

// Real Chromium UI and actual canvas/state stores; only the main IPC transport is a controlled fixture.
// SQLite/host/renderer command dispatch is verified separately by agent-flow-human-dispatch.test.ts.
;(async () => {
  const browser = await launchQaBrowser()
  const evidence = qaOutputPath('qa/agent-flow-managed-human')
  fs.mkdirSync(evidence, { recursive: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5194')
    await page.waitForSelector('.tl-canvas')
    const ids = { owner: 'shape:managed-owner', human: 'shape:managed-human', source: 'shape:managed-source' }
    const binding = { runId: 'run-current', taskId: 'child-current', waitRevision: 2, inputPlanHash: 'sha256:' + 'a'.repeat(64) }
    const raw = 'RAW_CANVAS_UNSELECTED_SYNTHETIC'
    const selected = 'FROZEN_HUMAN_REQUIRED_SYNTHETIC'
    const draft = '仅草稿，尚不授权'
    const formal = '已核对冻结材料，正式交付'
    await page.evaluate(async ({ ids, binding, raw }) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.deleteShapes([...editor.getCurrentPageShapeIds()])
      const stage = (nodeId, kind, participation) => ({
        nodeId, title: nodeId, kind, participation, goal: '完成', completion: '交付',
        scopedInputs: { selectors: [], budgetBytes: 4096 }
      })
      const graph = {
        schemaVersion: 1, inputProtocol: 'scoped-v2', graphId: 'managed', name: '人工任务验证', goal: '核对', entry: ids.source,
        exits: [ids.human], budgets: { maxSteps: 2, maxActiveMs: 600000, maxLoopIterations: 8 },
        nodes: [{ ...stage(ids.source, 'human-task', 'human'), title: '上游' },
          { ...stage(ids.human, 'human-task', 'human'), title: '人工核对', scopedInputs: { budgetBytes: 4096, selectors: [
            { sourceStageKey: ids.source, sourcePortId: 'out-text', path: '', required: true, consumer: {kind: 'human', nodeId: ids.human, targetPortId: 'in-text'} }
          ] } }],
        edges: [{ kind: 'data', from: {nodeId: ids.source, portId: 'out-text'}, to: {nodeId: ids.human, portId: 'in-text'} }]
      }
      const cfg = { schemaVersion: 1, role: 'coordinator', interactionMode: 'autonomous', skills: [], tools: [],
        allowedNodeIds: [ids.source, ids.human], maxSteps: 2, executionMode: 'graph', graph, relations: [] }
      const humanCfg = { schemaVersion: 1, outputType: 'text', instructions: '只使用本轮获准资料' }
      editor.createShape({ id: ids.owner, type: 'node-card', x: -800, y: 240, props: {nodeType: 'agent', title: '协调者', config: JSON.stringify(cfg)} })
      editor.createShape({ id: ids.source, type: 'node-card', x: -340, y: 240, props: {nodeType: 'human-task', title: '上游', config: JSON.stringify(humanCfg)}, meta: {
        humanTask: JSON.stringify({schemaVersion: 1, nodeId: ids.source, revision: 1, status: 'completed', result: {kind:'text',text:raw}})
      } })
      editor.createShape({ id: ids.human, type: 'node-card', x: 350, y: 150, props: {nodeType: 'human-task', title: '人工核对', config: JSON.stringify(humanCfg)} })
      const link = (await import('/src/canvas/graph.ts')).createEdge(editor, {shapeId: ids.source, portId: 'out-text'}, {shapeId: ids.human, portId: 'in-text'})
      if (!link) throw Error('fixture edge not created')
      editor.selectNone()
      editor.setCamera({x:0,y:0,z:1}, {immediate:true})
      window.__afHumanQa = { current: false, reads: 0 }
      window.api.flowRunOverview = async ({ projectId, nodeId }) => {
        const f = window.__afHumanQa
        f.reads++
        return {ok: true, data: {projectId, overview: {
          projectId, nodeId, taskId: f.current ? binding.runId : 'run-stale', state: 'waiting', phase: 'human.wait',
          paused:false, revision:2, goal:'核对', executionMode:'graph', reviews:[], events:[],
          children:[{nodeId:ids.human,taskId:binding.taskId,state:'waiting',waitKind:'human',goal:'核对'}]
        }}}
      }
    }, { ids, binding, raw })
    const card = page.locator(`[data-node-id="${ids.human}"]`)
    const open = async () => {
      await card.getByRole('button', {name:'进入工作台', exact:true}).click()
      await page.getByRole('dialog', {name:'环节聚焦工作台'}).waitFor()
    }
    const modal = page.getByRole('dialog', {name:'环节聚焦工作台'})
    const info = modal.locator('.ass-io-inputs')
    const meta = () => page.evaluate(async (id) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      return JSON.parse(JSON.stringify(editor.getShape(id).meta))
    }, ids.human)
    await open()
    // The minimum input area exists before assignment; an unassigned step cannot
    // claim a frozen package or offer a formal delivery action.
    const heading = info.locator('.ass-io-title')
    const inputState = info.locator('.ass-budget-text')
    const formalAction = modal.getByRole('button', {name:'确认交付 →',exact:true})
    const reread = modal.getByRole('button', {name:'重新读取任务',exact:true})
    assert.equal(await heading.innerText(), '本步最小输入')
    assert.equal(await inputState.innerText(), '尚未冻结')
    assert.equal(await info.locator('.ass-empty-slot').innerText(), '本步骤尚未收到输入，当前仅保存草稿')
    assert.equal(await formalAction.count(), 0)
    assert.ok(!(await info.innerText()).includes(raw))
    assert.equal(await modal.getByLabel('从画布节点拾取').count(), 0)
    await modal.getByLabel('人工交付内容').fill(draft)
    await modal.getByRole('button', {name:'保存草稿 · 尚未轮到本步骤'}).click()
    await page.waitForFunction(async ({id,draft}) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const meta = editor.getShape(id).meta
      return !meta.humanTaskPending && JSON.parse(meta.humanTaskDraft || '{}').value?.text === draft
    }, {id:ids.human,draft})
    await page.screenshot({path:path.join(evidence,'01-draft-not-assigned.png')})
    await modal.getByRole('button',{name:'返回画布',exact:true}).click()
    await page.evaluate(async ({ids,binding,selected}) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.updateShape({id:ids.human,type:'node-card',meta:{
        humanTask:JSON.stringify({schemaVersion:1,nodeId:ids.human,revision:binding.waitRevision,status:'pending',scope:binding.taskId,binding}),
        humanTaskView:JSON.stringify({nodeId:ids.human,binding,entries:[{title:'本轮材料',value:{kind:'text',text:selected}}]})
      }})
    }, {ids,binding,selected})
    // Damage the displayed assignment identity before the valid frozen view is read.
    const readyMeta = await meta()
    await page.evaluate(async ({ids,readyMeta}) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const invalid = JSON.parse(readyMeta.humanTaskView)
      invalid.binding.taskId = 'not-the-current-assignment'
      editor.updateShape({id:ids.human,type:'node-card',meta:{humanTaskView:JSON.stringify(invalid)}})
    }, {ids,readyMeta})
    await open()
    await info.getByText(/本轮输入无法核对/).waitFor()
    assert.equal(await inputState.innerText(), '待核对')
    assert.equal(await info.getByText(selected,{exact:true}).count(),0)
    assert.equal(await formalAction.count(),0)
    assert.equal(await reread.isEnabled(),true)
    assert.ok(!(await info.innerText()).includes(raw))
    await page.screenshot({path:path.join(evidence,'02a-unavailable-input.png')})
    await modal.getByRole('button',{name:'返回画布',exact:true}).click()
    await page.evaluate(async ({ids,readyMeta}) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      editor.updateShape({id:ids.human,type:'node-card',meta:{humanTaskView:readyMeta.humanTaskView}})
    }, {ids,readyMeta})
    await open()
    await info.getByText(selected,{exact:true}).waitFor()
    assert.equal(await heading.innerText(), '本步最小输入')
    assert.equal(await inputState.innerText(),'已固定')
    assert.equal(await info.getByText(selected,{exact:true}).count(),1)
    assert.equal(await info.getByText('本轮材料',{exact:true}).count(),1)
    assert.equal(await info.locator('.ass-empty-slot').count(),0)
    assert.equal(await formalAction.isEnabled(),true)
    assert.ok(!(await info.innerText()).includes(raw))
    assert.equal(await modal.getByLabel('从画布节点拾取').count(),0)
    await modal.getByLabel('人工交付内容').fill(formal)
    await page.screenshot({path:path.join(evidence,'02-frozen-input.png')})
    await modal.getByRole('button',{name:'确认交付 →'}).click()
    await page.getByText('本轮任务或输入已变化，请重新核对后提交',{exact:true}).waitFor()
    assert.ok(!(await meta()).humanTaskPending)
    assert.equal(await modal.getByLabel('人工交付内容').inputValue(),formal)
    assert.equal(await formalAction.count(),0)
    assert.equal(await info.getByText(selected,{exact:true}).count(),0)
    await page.screenshot({path:path.join(evidence,'03-stale-owner-refused.png')})
    await page.evaluate(()=>{window.__afHumanQa.current=true})
    await reread.click()
    await formalAction.waitFor()
    assert.equal(await modal.getByLabel('人工交付内容').inputValue(),formal)
    await modal.getByRole('button',{name:'确认交付 →'}).click()
    await modal.getByRole('button',{name:'已提交 · 返回画布运行后应用'}).waitFor()
    const result = JSON.parse((await meta()).humanTaskPending)
    assert.deepEqual(result.binding,binding)
    assert.deepEqual(result.value,{kind:'text',text:formal})
    await page.screenshot({path:path.join(evidence,'04-current-owner-submitted.png')})
    await modal.getByRole('button',{name:'返回画布',exact:true}).click()
    const expert = 'shape:managed-expert'
    const privateTool = 'shape:managed-private'
    const note = 'FROZEN_MODEL_FIELD_ONLY'
    await page.evaluate(async ({ids,expert,privateTool,note}) => {
      const editor = (await import('/src/stores/editor.ts')).useEditorStore.getState().editor
      const owner = editor.getShape(ids.owner)
      const cfg = JSON.parse(owner.props.config)
      cfg.allowedNodeIds.push(expert,privateTool)
      cfg.maxSteps=3
      cfg.graph.budgets.maxSteps=3
      cfg.graph.exits.push(expert)
      cfg.graph.nodes.push({
        nodeId:expert,title:'专业助手',kind:'agent',participation:'autonomous',goal:'只用固定字段',completion:'交付',
        modelDefinitionId:'fixture-model',allowedNodeIds:[privateTool],
        scopedInputs:{budgetBytes:2048,requestBudgetBytes:16384,selectors:[
          {sourceStageKey:ids.source,sourcePortId:'out-text',path:'',required:true,consumer:{kind:'model'}}
        ]}
      },{nodeId:privateTool,title:'内部透传',kind:'capability',participation:'autonomous',capability:'text-pass@1',goal:'加工',completion:'交付',toolOf:expert})
      cfg.graph.edges.push({kind:'data',from:{nodeId:ids.source,portId:'out-text'},to:{nodeId:expert,portId:'in-text'}})
      editor.updateShape({id:ids.owner,type:'node-card',props:{config:JSON.stringify(cfg)}})
      editor.createShape({id:privateTool,type:'node-card',x:-800,y:600,props:{nodeType:'processor',title:'内部工具',config:JSON.stringify({operation:'passthrough',valueType:'text'})}})
      editor.createShape({id:expert,type:'node-card',x:350,y:150,props:{nodeType:'agent',title:'专业助手',config:JSON.stringify({
        schemaVersion:1,role:'specialist',interactionMode:'autonomous',modelDefinitionId:'fixture-model',skills:[],tools:[{id:'node.execute',version:'1'}],
        allowedNodeIds:[privateTool],maxSteps:3,relations:[]
      })}})
      if (!(await import('/src/canvas/graph.ts')).createEdge(editor,{shapeId:ids.source,portId:'out-text'},{shapeId:expert,portId:'in-text'})) throw Error('AI fixture edge failed')
      editor.selectNone()
      editor.setCamera({x:0,y:0,z:1},{immediate:true})
      window.__afExpertQa = {mode:'unrecorded',assetReads:0}
      const baseView={task:{taskId:'expert-current',state:'waiting',waitKind:'human',waitRevision:2,decisions:1,tools:1},revision:0,goal:'固定输入',messages:[],inputs:[],candidates:[]}
      window.api.listFlowAssets=async()=>{window.__afExpertQa.assetReads++;return {ok:true,data:[]}}
      window.api.readFlowAsset=async()=>{window.__afExpertQa.assetReads++;return {ok:false,error:{code:'UNEXPECTED_RAW_READ',message:'不应读取原始上游'}}}
      window.api.flowAgentCollaboration=async({nodeId})=>{
        if(nodeId!==expert)return {ok:true,data:null}
        const mode=window.__afExpertQa.mode
        if(mode==='unrecorded')return {ok:true,data:{...baseView,effectiveInputs:{state:'unrecorded'}}}
        return {ok:true,data:{...baseView,effectiveInputs:{state:'ready',taskId:'expert-current',waitRevision:mode==='stale'?1:2,
          planHash:'sha256:'+'c'.repeat(64),budget:{limitBytes:2048,usedBytes:35,visibleBytes:note.length},
          entries:[{consumer:{kind:'model'},sourceStageKey:ids.source,sourceNodeId:ids.source,sourcePortId:'out-text',path:'',required:true,
            ref:{assetId:'synthetic-asset',versionId:'synthetic-v2',sourceNodeId:ids.source,sourcePortId:'out-text'},bytes:note.length,
            contentHash:'sha256:'+'d'.repeat(64),value:{kind:'text',text:note}}]}}}
      }
    },{ids,expert,privateTool,note})
    const expertCard = page.locator(`[data-node-id="${expert}"]`)
    const openExpert = async () => {
      await expertCard.getByRole('button',{name:/进入工作台/}).click()
      await modal.waitFor()
    }
    await openExpert()
    await info.getByText(/本轮固定输入尚未记录/).waitFor()
    assert.ok(!(await info.innerText()).includes(raw))
    await page.screenshot({path:path.join(evidence,'05-ai-unrecorded.png')})
    await modal.getByRole('button',{name:'返回画布',exact:true}).click()
    await page.evaluate(()=>{window.__afExpertQa.mode='stale'})
    await openExpert()
    await info.getByRole('alert').waitFor()
    assert.ok(!(await info.innerText()).includes(note))
    assert.ok(!(await info.innerText()).includes(raw))
    assert.equal(await inputState.innerText(),'待核对')
    await page.screenshot({path:path.join(evidence,'06-ai-stale.png')})
    await page.evaluate(()=>{window.__afExpertQa.mode='ready'})
    await reread.click()
    await info.getByText(note,{exact:true}).waitFor()
    assert.equal(await inputState.innerText(),'已固定')
    assert.ok((await info.innerText()).includes('2048'))
    assert.ok(!(await info.innerText()).includes(raw))
    assert.equal(await page.evaluate(()=>window.__afExpertQa.assetReads),0)
    await page.screenshot({path:path.join(evidence,'07-ai-ready.png')})
    fs.writeFileSync(path.join(evidence,'result.json'), JSON.stringify({screenshots:8,unavailableDisabled:true,transport:'controlled IPC fixture',draftPending:false,rawVisible:false,stalePending:false,currentBinding:result.binding,aiAssetReads:0,passed:true},null,2))
    console.log('SCOPED_WORKBENCH_UI_OK: human draft, damaged inputs, stale owner, current submission; AI absent/stale/ready without raw input')
  } finally { await browser.close() }
})().catch((err)=>{ console.error(err);process.exit(1) })
