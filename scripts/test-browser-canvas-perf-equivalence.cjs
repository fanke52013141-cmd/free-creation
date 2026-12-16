/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
// Side-by-side acceptance for Free Creation canvas performance work. Real editor,
// rendering, history and mouse/keyboard; no model, service or saved project.
// First run on the baseline. Run the unchanged harness on the candidate with
// CANVAS_QA_PERF_ORACLE=<baseline report.json> to compare behavior, not timings.
const { deepStrictEqual, ok } = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { launchQaBrowser } = require('./qa-browser.cjs')
const { qaOutputPath } = require('./qa-output.cjs')
const out = qaOutputPath('qa/canvas-performance-equivalence')
fs.mkdirSync(out, { recursive: true })
const assertions = []
const traces = {}
const errors = []
const note = (name, actual, expected) => {
  deepStrictEqual(actual, expected, name)
  assertions.push(name)
}

async function open(browser, viewport = { width: 1440, height: 900 }) {
  const page = await browser.newPage({ viewport })
  page.on('pageerror', e => {
    if (e.message !== 'The source image cannot be decoded.' && !e.stack?.includes('fetchTranslation'))
      errors.push(e.message)
  })
  page.setDefaultTimeout(9000)
  await page.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5297/', {waitUntil:'domcontentloaded',timeout:60000})
  await page.locator('.tl-canvas').waitFor({ timeout: 60000 })
  await page.evaluate(async () => {
    const { useEditorStore } = await import('/src/stores/editor.ts')
    const { useEdgeSelectionStore } = await import('/src/stores/edgeSelection.ts')
    const registry = await import('/src/nodes/registry.tsx')
    const graph = await import('/src/canvas/graph.ts')
    const { nodePageIndex } = await import('/src/canvas/node-page-index.ts')
    const { nodePortOcclusionSignature } = await import('/src/canvas/port-occlusion-index.ts')
    const { canvasFlowDeclarations } = await import('/src/canvas/agent-flow-declarations.ts')
    const { batchConnectionFromSelection } = await import('/src/canvas/batch-connection.ts')
    const editor = useEditorStore.getState().editor
    const id = k => k.startsWith('shape:') ? k : 'shape:' + k
    const shape = k => editor.getShape(id(k))
    const getRect = k => {
      const r = editor.getShapePageBounds(id(k))
      return r && [r.x,r.y,r.width,r.height]
    }
    const add = (k, type, x, y, props = {}, meta = {}, fields = {}) =>
      editor.createShape({
        id:id(k),type:'node-card',x,y,
        props:{ nodeType:type,title:k,w:300,h:190,text:'',config:registry.getNodeType(type)?.initialConfig || '',...props },
        meta,...fields
      })
    const edit = (k, update) => editor.updateShape({ id:id(k),type:shape(k).type,...update })
    const bind = (edgeId, target, terminal) => editor.createBinding({
      fromId:id(edgeId), toId:id(target), type:'arrow',
      props:{terminal,normalizedAnchor:{x:terminal === 'start' ? .98 : .02,y:.5},isExact:false,isPrecise:true,snap:'none'}
    })
    const arrow = (name, source, target, meta = {}, opacity=1) => {
      const a = shape(source), b = shape(target)
      editor.createShape({id:id(name),type:'arrow',x:(a || b).x,y:(a || b).y,opacity,
        props:{kind:'arc',color:'blue',fill:'none',dash:'solid',size:'m',font:'sans',
          arrowheadStart:'none',arrowheadEnd:'arrow',start:{x:0,y:0},
          end:{x:b ? b.x-(a?.x || 0)+70 : 530,y:b ? b.y-(a?.y || 0)+40 : 100},bend:16,labelPosition:.5,scale:1},
        meta:{...meta}})
      if (a) bind(name,source,'start')
      if (b) bind(name,target,'end')
    }
    const connect = (from,to,fromPort,toPort) => graph.createEdge(editor,
      {shapeId:id(from),portId:fromPort},{shapeId:id(to),portId:toPort})
    const camera = (x=0,y=0,z=1) => editor.setCamera({x,y,z},{immediate:true})
    const canonicalGraph = () => {
      const { edges, nodes, groups } = graph.deriveGraph(editor)
      return {
        nodes:nodes.map(n=>({id:n.id,type:n.type,ports:n.ports.map(p=>[p.id,p.type,p.cardinality,p.schema?.id ?? null]),
          content:n.content,x:n.x,y:n.y,w:n.w,h:n.h})),
        edges:edges.map(e=>[e.from.nodeId,e.from.portId,e.to.nodeId,e.to.portId,e.connectOrder??null]),
        groups
      }
    }
    const topology = targets => {
      const i = nodePageIndex(editor)
      const edges = rows => (rows ?? []).map(r=>[r.startId,r.fromPort,r.endId,r.toPort,r.connectOrder,r.iterationProvenance])
      return Object.fromEntries(targets.map(k=>[k,{
        sequence:i.sequence.get(id(k))??null,
        in:edges(i.incomingByNode.get(id(k))),
        ordered:edges(i.orderedIncomingByNode.get(id(k))),
        out:edges(i.outgoingByNode.get(id(k))),
        ports:{in:[...(i.portConnections.get(id(k))?.in ?? [])].sort(),out:[...(i.portConnections.get(id(k))?.out ?? [])].sort()},
        artifacts:(i.artifacts.get(id(k))??[]).map(a=>a.id)
      }]))
    }
    const exact = () => JSON.stringify({
      records:[...editor.store.allRecords()]
        .filter(r=>r.typeName==='binding'||r.typeName==='shape')
        .map(r=>[r.id,r]).sort((a,b)=>a[0].localeCompare(b[0]))
    })
    const screenPoint = (svg,t) => {
      const p=svg.getPointAtLength(svg.getTotalLength()*t)
      const pt=new DOMPoint(p.x,p.y).matrixTransform(svg.getScreenCTM())
      return [pt.x,pt.y]
    }
    const dataPath = k => document.querySelector('.data-edge-layer [data-edge-id="' + id(k) + '"] .data-edge-visible')
    const samples = p => [0,.13,.5,.77,1].map(t=>screenPoint(p,t).map(n=>Math.round(n*10000)/10000))
    const rendered = k => {
      const el=dataPath(k)
      if(!el) return null
      const style=getComputedStyle(el)
      return {d:el.getAttribute('d'),stroke:style.stroke,strokeWidth:style.strokeWidth,strokeDasharray:style.strokeDasharray,
        samples:samples(el),visibility:style.visibility}
    }
    const relations = () => {
      const root=document.querySelector('.agent-flow-relation-layer')
      if (!root) return {lines:[],labels:[]}
      const svg=root.getBoundingClientRect()
      return {
        lines:[...root.querySelectorAll('.agent-flow-control-path')].map(e=>({
          owner:e.getAttribute('data-control-owner'),target:e.getAttribute('data-control-target'),kind:e.getAttribute('data-control-kind'),
          sourceSide:e.getAttribute('data-anchor-source'),targetSide:e.getAttribute('data-anchor-target'),
          samples:samples(e).map(([x,y])=>[Math.round((x-svg.left)*100)/100,Math.round((y-svg.top)*100)/100]),
          opacity:getComputedStyle(e).opacity,stroke:getComputedStyle(e).stroke,dash:getComputedStyle(e).strokeDasharray
        })),
        labels:[...root.querySelectorAll('.agent-flow-control-label')].map(e=>{
          const b=e.getBoundingClientRect()
          return {text:e.textContent,role:e.getAttribute('role'),tab:e.getAttribute('tabindex'),
            box:[b.x-svg.left,b.y-svg.top,b.width,b.height].map(n=>Math.round(n*100)/100)}
        })
      }
    }
    const wait = () => new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(r))))
    editor.deleteShapes([...editor.getCurrentPageShapeIds()])
    editor.selectNone()
    editor.clearHistory()
    camera()
    window.perfQa = {
      editor,graph,id,shape,getRect,add,edit,bind,arrow,connect,camera,canonicalGraph,topology,exact,nodePageIndex,
      nodePortOcclusionSignature,batchConnectionFromSelection,canvasFlowDeclarations,screenPoint,dataPath,rendered,wait,relations,
      getSelectedEdge: () => useEdgeSelectionStore.getState().selectedEdgeId,
      setSelectedEdge: edge => edge ? useEdgeSelectionStore.getState().select(edge) : useEdgeSelectionStore.getState().clear()
    }
  })
  return page
}

async function indexAndBatch(browser) {
  const page = await open(browser)
  try {
    const summary = await page.evaluate(async () => {
      const q=window.perfQa, e=q.editor, {add,edit,arrow,shape,id,topology,canonicalGraph}=q
      // The browser tldraw build intentionally jitters fractional z-orders using
      // Math.random(). Both arms must receive the SAME generated z-orders;
      // changing that input can reorder unnumbered dynamic field connections.
      // Scope the deterministic stream only to the synchronous fixture, leaving
      // browser startup, generated shape IDs, rendering and user actions alone.
      const originalRandom=Math.random
      let state=0x23abc821
      Math.random=()=>{
        state=(Math.imul(state,1664525)+1013904223)>>>0
        return state/4294967296
      }
      try {
      const ops={}
      add('img0','image',-430,510,{mediaId:'fixture-old.png'})
      add('img1','image',40,110,{mediaId:'fixture-alpha.png'})
      add('img2','image',60,570,{mediaId:'fixture-beta.png'})
      add('img3','image',90,1030,{mediaId:'fixture-gamma.png'})
      add('images','image-gen',675,465)
      add('gate','processor',1190,110)
      add('words','text',50,1600,{text:'一条需要最小输入的脚本'})
      add('code','code',560,1380,{config:JSON.stringify({ source:'return {first:"台词",second:"镜头"}',outputMode:'fields',outputs:[
        {name:'first',type:'string',portId:'out-first'},{name:'second',type:'string',portId:'out-second'}
      ]})})
      add('cycle-a','processor',1300,1330)
      add('cycle-b','processor',1770,1330)
      add('cycle-c','processor',2240,1330)
      add('asset','image',1300,620,{mediaId:'irrelevant.png'},{artifactProducerId:id('images'),artifactProducerPortId:'out-image'})
      arrow('old-unordered','img0','images',{fromPort:'out-image',toPort:'in-images'})
      arrow('orphan-terminal','orphan-missing','gate',{fromPort:'out-text',toPort:'in-value'})
      arrow('cycle-chain','cycle-a','cycle-b',{fromPort:'out-value',toPort:'in-value'})
      const indexes=['images','img0','img1','img2','img3','gate','asset','code','cycle-a','cycle-b','cycle-c']
      const firstIndex=q.nodePageIndex(e)
      edit('words',{props:{text:'实时生成的脚本二号',exec:'running'},meta:{progress:37}})
      ops.textDoesNotInvalidate = firstIndex === q.nodePageIndex(e)
      const from = {
        shapeId:id('img3'),portId:'out-image',portType:'image',direction:'out',
        memberIds:['img3','img2','img1'].map(id)
      }
      e.clearHistory()
      const exactBefore=q.exact()
      ops.batch=q.graph.tryConnectBatch(e,from,id('images'),undefined,'in-images')
      const exactAfter=q.exact()
      ops.afterBatch = topology(indexes)
      ops.batchOrder = ops.afterBatch.images.ordered.map(r=>r[0])
      const afterGraph=canonicalGraph()
      e.undo()
      ops.oneUndo = q.exact() === exactBefore
      e.redo()
      ops.oneRedo = q.exact() === exactAfter
      ops.redoExposesImmediately = JSON.stringify(canonicalGraph()) === JSON.stringify(afterGraph)
      // Preserve hidden visual marker in persisted graph and exclude the visual artifact
      // from execution dependencies; destination-only dangling binding still occupies one.
      const rescueBefore=q.exact()
      ops.orphan = q.graph.tryConnectBatch(e,{
        shapeId:id('words'),portId:'out-text',portType:'text',direction:'out',
        memberPorts:[{shapeId:id('words'),portType:'text',portId:'out-text'},{shapeId:id('code'),portType:'text',portId:'out-first'}]
      },id('gate'))
      ops.orphanAtomic=q.exact()===rescueBefore
      const dupBefore=q.exact()
      ops.duplicate=q.graph.tryConnectBatch(e,from,id('images'),undefined,'in-images')
      ops.duplicateAtomic=q.exact()===dupBefore
      const cycleBefore=q.exact()
      ops.cycle=q.graph.tryConnectBatch(e,{
        shapeId:id('cycle-b'),portId:'out-value',portType:'any',direction:'out',
        memberPorts:[{shapeId:id('cycle-b'),portType:'any',portId:'out-value'},{shapeId:id('cycle-c'),portType:'any',portId:'out-value'}]
      },id('cycle-a'))
      ops.cycleAtomic=q.exact()===cycleBefore
      const dyn=q.graph.tryConnectBatch(e,{
        shapeId:id('words'),portId:'out-text',portType:'text',direction:'out',
        memberPorts:[{shapeId:id('words'),portType:'text',portId:'out-text'},{shapeId:id('code'),portType:'text',portId:'out-first'}]
      },id('images'))
      ops.dynamicCreated=dyn
      ops.dynamicSibling=q.connect('code','images','out-second','in-text')
      const code=JSON.parse(shape('code').props.config)
      code.outputs[0].name='新字段'
      code.outputs[0].portId='out-renamed'
      edit('code',{props:{config:JSON.stringify(code)}})
      const changeBefore=q.exact()
      ops.stale=q.graph.tryConnectBatch(e,{
        shapeId:id('words'),portId:'out-text',portType:'text',direction:'out',
        memberPorts:[{shapeId:id('words'),portType:'text',portId:'out-text'},{shapeId:id('code'),portType:'text',portId:'out-first'}]
      },id('images'))
      ops.staleAtomic=q.exact()===changeBefore
      ops.portsAfterRename=canonicalGraph().nodes.find(n=>n.id===id('code')).ports.map(p=>p[0])
      const hideBefore=q.nodePageIndex(e)
      edit('asset',{meta:{artifactLinkHidden:true}})
      ops.hideIsTopology=hideBefore!==q.nodePageIndex(e)
      ops.afterHide=topology(indexes)
      ops.result=canonicalGraph()
      ops.orderedIndexEvidence=(q.nodePageIndex(e).orderedIncomingByNode.get(id('images'))??[])
        .map(edge=>[edge.startId,edge.fromPort,edge.toPort,edge.connectOrder,String(edge.arrow.index)])
      return ops
      } finally {
        Math.random=originalRandom
      }
    })
    traces.graph = summary
    note('unrelated source text/execution does not invalidate topology',summary.textDoesNotInvalidate,true)
    note('three image wires created, no silent skip',summary.batch,{created:3,skipped:0})
    note('one undo restored every persisted binding/shape',summary.oneUndo,true)
    note('one redo restored every persisted binding/shape',summary.oneRedo,true)
    note('redo updates graph on the same tick',summary.redoExposesImmediately,true)
    note('multi-input order retained, original last',summary.batchOrder,['shape:img3','shape:img2','shape:img1','shape:img0'])
    note('dangling target occupied an existing single-input',summary.orphan.created,0)
    note('dangling target rejected without editing user graph',summary.orphanAtomic,true)
    note('same batch duplicate skipped',summary.duplicate.skipped,3)
    note('exact duplicate did not change records',summary.duplicateAtomic,true)
    note('cycle error follows original UX',summary.cycle.error,'批量连接会形成循环，未创建任何连线')
    note('cycle failure does not alter current canvas',summary.cycleAtomic,true)
    note('heterogeneous dynamic fields can be individually selected',summary.dynamicCreated.created,2)
    note('independent named output is not swallowed by same source replacement',summary.dynamicSibling,true)
    note('stale dynamic port refused immediately',summary.stale.error,'所选节点的输出端口已变化或不可用')
    note('stale dynamic port failure writes nothing',summary.staleAtomic,true)
    note('dynamic port declarations stay ordered',summary.portsAfterRename,['in-text','in-json','out-renamed','out-second'])
    note('artifact topology sees hide on the same tick',summary.hideIsTopology,true)
  } finally { await page.close() }
}

async function pointerSelection(page,x,y) {
  await page.evaluate(([x,y])=>window.dispatchEvent(new PointerEvent('pointerdown',{
    clientX:x,clientY:y,bubbles:true,cancelable:true,pointerId:1,pointerType:'mouse',button:0,buttons:1
  })),[x,y])
}

async function linesAndGroups(browser) {
  const page=await open(browser)
  const png = name => process.env.CANVAS_QA_PERF_SCREENSHOTS==='1'
    ? page.screenshot({path:path.join(out,name+'.png'),animations:'disabled'})
    : Promise.resolve()
  const settle=()=>page.evaluate(()=>window.perfQa.wait())
  try {
    await page.evaluate(async () => {
      const q=window.perfQa, {add,arrow,editor:e,edit,id,camera}=q
      add('source','text',100,100,{text:'上游条件'})
      add('target','processor',840,410)
      add('source2','text',100,100,{text:'相同位置但不同源'})
      add('target2','processor',840,410)
      arrow('overlap-a','source','target',{fromPort:'out-text',toPort:'in-value'})
      arrow('overlap-b','source2','target2',{fromPort:'out-text',toPort:'in-value'})
      add('internal','text',100,480,{text:'嵌套同伴'})
      add('outer-peer','text',-360,60,{text:'外部同伴'})
      add('agent-main','agent',270,670)
      add('branch','text',900,90,{text:'控制目标'})
      add('blocker','text',520,485,{w:200,h:110})
      add('hidden','text',530,230,{w:220,h:40},{},{opacity:0})
      add('provenance','image',1050,70,{w:260,h:190},{artifactProducerId:id('source2'),artifactProducerPortId:'out-text'})
      const controller=q.shape('agent-main')
      edit('agent-main',{props:{config:JSON.stringify({...JSON.parse(controller.props.config),role:'coordinator',allowedNodeIds:[id('branch'),id('target')]})}})
      e.groupShapes([id('source'),id('internal')],{groupId:id('inner')})
      e.groupShapes([id('inner'),id('outer-peer')],{groupId:id('outer')})
      e.selectNone()
      e.clearHistory()
      camera()
    })
    await page.waitForFunction(()=>window.perfQa.dataPath('overlap-a') && window.perfQa.relations().lines.length===2)
    await settle()
    const read=()=>page.evaluate(()=>{
      const q=window.perfQa, mask=document.querySelector('.data-edge-layer mask')
      return {a:q.rendered('overlap-a'),b:q.rendered('overlap-b'),
        dataCount:document.querySelectorAll('.data-edge-visible').length,
        boxes:[...mask.querySelectorAll('rect[fill="black"]')].map(r=>['x','y','width','height'].map(k=>Number(r.getAttribute(k)))).sort((a,b)=>a.join().localeCompare(b.join())),
        outer:q.getRect('outer'),inner:q.getRect('inner'),source:q.getRect('source'),
        control:q.relations(),groupIds:q.canonicalGraph().groups.map(g=>g.nodeIds)}
    })
    const first=await read()
    const click=async(k,t)=>{
      const [x,y]=await page.evaluate(({k,t})=>window.perfQa.screenPoint(window.perfQa.dataPath(k),t),{k,t})
      await page.mouse.move(x,y)
      await settle()
      const scissors=await page.locator('.data-edge-scissors').count()
      await pointerSelection(page,x,y)
      await settle()
      return {scissors,selected:await page.evaluate(()=>window.perfQa.getSelectedEdge())}
    }
    note('overlap fixture has coincident curves and nonempty ports',first.a.d,first.b.d)
    const overlap=await click('overlap-a',.36)
    note('data edge overlap selects a real wire',typeof overlap.selected,'string')
    note('hover still grants scissors on ordinary wire',overlap.scissors,1)
    // Card covering the very same sampled point must take precedence, not make
    // the wire selectable in its middle. The lock is removed after observation.
    const pt=await page.evaluate(()=>{
      const q=window.perfQa
      const [x,y]=q.screenPoint(q.dataPath('overlap-a'),.36)
      const p = q.editor.screenToPage({x,y})
      q.add('cover','text',p.x-50,p.y-55,{w:300,h:190})
      q.setSelectedEdge(null)
      return [x,y]
    })
    await page.mouse.move(pt[0]-31,pt[1]-13)
    await page.mouse.move(...pt)
    await settle()
    note('covering card beats ordinary edge hit',await page.locator('.data-edge-scissors').count(),0)
    await page.evaluate(()=>{window.perfQa.editor.deleteShape('shape:cover')})
    await page.mouse.move(735,35)
    await settle()
    const beforeMove=await read()
    await png('group-before')
    await page.evaluate(()=>{
      const q=window.perfQa, e=q.editor, o=q.shape('outer')
      e.clearHistory()
      e.markHistoryStoppingPoint('qa-move-outer')
      q.edit('outer',{x:o.x+140,y:o.y+85,rotation:.16})
    })
    await settle()
    const moved=await read()
    note('moving outer group changes descendant geometry',moved.source.join()===beforeMove.source.join(),false)
    // Older overlay ignores group-only revisions. Track the known discrepancy
    // separately from A/B so new candidate must match a deliberate fresh remount.
    const staleBeforeRefresh=moved.a.d===beforeMove.a.d
    await page.evaluate(()=>{
      // Arrow drag-style phase compares the same final drawing with forced
      // re-read (orthogonal edit), not a different geometric algorithm.
      const q=window.perfQa, s=q.shape('source')
      q.editor.run(()=>q.edit('source',{props:{h:s.props.h+1}}),{history:'ignore'})
    })
    await settle()
    await page.evaluate(()=>{
      const q=window.perfQa, s=q.shape('source')
      q.editor.run(()=>q.edit('source',{props:{h:s.props.h-1}}),{history:'ignore'})
    })
    await settle()
    const refreshed=await read()
    await png('group-after')
    await page.evaluate(()=>{
      const q=window.perfQa, e=q.editor
      e.undo()
    })
    await settle()
    const undone=await read()
    note('group undo returns original node bounds',undone.source,beforeMove.source)
    await page.evaluate(()=>{window.perfQa.editor.redo()})
    await settle()
    const redone=await read()
    note('group redo restores moved child bounds',redone.source,refreshed.source)
    await page.evaluate(()=>{
      const q=window.perfQa
      q.camera(-65,-21,1)
    })
    await settle()
    const panned=await read()
    await page.evaluate(()=>{window.perfQa.camera(-85,-31,.72)})
    await settle()
    const zoomed=await read()
    await png('group-zoom')
    note('control lines remain separate and present after pan',panned.control.lines.length,2)
    note('control lines remain separate after zoom',zoomed.control.lines.length,2)
    traces.small={first,beforeMove,refreshed,panned,zoomed,overlap,staleBeforeRefresh,
      redrawWithoutNudge:{first:moved.a.d===refreshed.a.d,undo:undone.a.d===beforeMove.a.d,redo:redone.a.d===refreshed.a.d}}
  } finally {await page.close()}
}


async function longViewport(browser) {
  const page=await open(browser)
  try {
    const dimensions = await page.evaluate(() => {
      const q=window.perfQa,e=q.editor
      e.run(()=>{
        q.add('long-left','text',-3500,200,{text:'画面外源端'})
        q.add('long-right','processor',3650,500)
        q.arrow('long-span','long-left','long-right',{fromPort:'out-text',toPort:'in-value'})
        q.add('corner-left','text',-5000,1400,{text:'仅记录跨屏'})
        q.add('corner-right','processor',3400,1340)
        q.arrow('offscreen-curve','corner-left','corner-right',{fromPort:'out-text',toPort:'in-value'})
        // Don’t let either quiet group consume the active viewport/its overdraw.
        for(let i=0;i<166;i++){
          const x=8000+(i%16)*940,y=8800+Math.floor(i/16)*340
          q.add('far-source-'+i,'text',x,y,{text:'离屏脚本 '+i})
          q.add('far-target-'+i,'processor',x+460,y)
          q.arrow('far-wire-'+i,'far-source-'+i,'far-target-'+i,{fromPort:'out-text',toPort:'in-value'})
        }
      })
      q.camera(-80,-32,1)
      e.clearHistory()
      return {nodes:q.canonicalGraph().nodes.length,edges:q.canonicalGraph().edges.length}
    })
    note('long fixture triggered the large graph tier at >300 nodes',dimensions.nodes,336)
    note('all semantic edges survived loading large graph',dimensions.edges,168)
    await page.waitForFunction(()=>Boolean(window.perfQa.dataPath('long-span')),null,{timeout:30000})
    const sample = await page.evaluate(() => {
      const q=window.perfQa
      const p=q.dataPath('long-span'), host=document.querySelector('.canvas-host').getBoundingClientRect()
      let hit
      for(let t=.42;t<=.75;t+=.0005){
        const pt=q.screenPoint(p,t)
        if(pt[0]>host.left+360 && pt[0]<host.right-280 && pt[1]>host.top+180 && pt[1]<host.bottom-260){hit=pt;break}
      }
      const start=q.screenPoint(p,0),end=q.screenPoint(p,1)
      return {hit,start,end,line:q.rendered('long-span'),leftOff:start[0]<host.left,rightOff:end[0]>host.right,
        mountedEdges:document.querySelectorAll('.data-edge-layer .data-edge-visible').length,
        masks:document.querySelectorAll('.data-edge-layer mask rect[fill="black"]').length}
    })
    note('long edge starts offscreen left',sample.leftOff,true)
    note('long edge ends offscreen right',sample.rightOff,true)
    ok(sample.hit, 'a true curved screen sample must be in the safe clickable area')
    await page.mouse.move(...sample.hit)
    await page.waitForFunction(()=>document.querySelector('.data-edge-scissors'))
    await pointerSelection(page,...sample.hit)
    await page.waitForFunction(()=>window.perfQa.getSelectedEdge()==='shape:long-span')
    note('can select an intersecting long edge with both endpoints offscreen',await page.evaluate(()=>window.perfQa.getSelectedEdge()),'shape:long-span')
    const screenshot= name => process.env.CANVAS_QA_PERF_SCREENSHOTS==='1'
      ? page.screenshot({path:path.join(out,name+'.png'),animations:'disabled'})
      : Promise.resolve()
    await screenshot('long-crossing')
    const graphStructure=g=>({nodes:g.nodes.map(n=>Object.fromEntries(Object.entries(n).filter(([key])=>!['x','y','w','h'].includes(key)))),edges:g.edges,groups:g.groups})
    const graphBefore=await page.evaluate(()=>window.perfQa.canonicalGraph())
    await page.evaluate(()=>{window.perfQa.camera(-7870,-8720,.94)})
    await page.waitForFunction(()=>Boolean(window.perfQa.dataPath('far-wire-0')))
    await page.mouse.move(660,50)
    const far=await page.evaluate(async ()=>{
      const q=window.perfQa
      await q.wait()
      return {mountedEdges:document.querySelectorAll('.data-edge-layer .data-edge-visible').length,
        graph:q.canonicalGraph(),first:q.rendered('far-wire-0')}
    })
    note('viewport omission does not remove any saved edges or nodes',graphStructure(far.graph),graphStructure(graphBefore))
    await screenshot('far-cluster')
    await page.evaluate(()=>{window.perfQa.camera(-80,-32,1);window.perfQa.setSelectedEdge(null)})
    await page.waitForFunction(()=>Boolean(window.perfQa.dataPath('long-span')))
    const returned=await page.evaluate(async()=>{
      const q=window.perfQa
      await q.wait()
      return {graph:q.canonicalGraph(),line:q.rendered('long-span')}
    })
    note('panning out and back restores exact path geometry, paint and style',returned.line,sample.line)
    note('panning out and back preserves the graph',graphStructure(returned.graph),graphStructure(graphBefore))
    traces.long={
      logical:dimensions, line:sample.line, hit:sample.hit, farLine:far.first, graphEdges:graphBefore.edges,
      viewportMounted:[sample.mountedEdges,far.mountedEdges],viewMasks:sample.masks
    }
  } finally { await page.close() }
}

async function pages(browser) {
  const page=await open(browser)
  try {
    const result=await page.evaluate(async()=>{
      const q=window.perfQa, e=q.editor, p=e.getCurrentPageId(), second='page:qa-perf-second'
      q.add('primary','text',100,110,{text:'首页'})
      q.add('target','processor',770,320)
      q.arrow('primary-link','primary','target',{fromPort:'out-text',toPort:'in-value'})
      const initial=q.topology(['primary','target','secondary'])
      e.createPage({id:second,name:'隔离页'})
      e.setCurrentPage(second)
      q.add('secondary','text',100,110,{text:'隔离页'})
      const other=q.topology(['primary','target','secondary'])
      e.setCurrentPage(p)
      const back=q.topology(['primary','target','secondary'])
      return {initial,other,back}
    })
    note('same-tick page swap hides old node and binding from topology',result.other.primary.sequence,null)
    note('same-tick page swap observes newly added node',result.other.secondary.sequence,1)
    note('return to page restores identical port and edge declarations',result.back,result.initial)
    traces.pages=result
  }finally {await page.close()}
}

// Render paths are compared in screen coordinates where appropriate; the optimized
// SVG is allowed to refactor its parent transforms. Counts may deliberately differ
// between baseline/candidate, as long as every visible/alive record stays equivalent.
function comparable(report){
  const {graph,small,long,pages}=report.traces
  const stripped={...small}
  delete stripped.staleBeforeRefresh
  delete stripped.redrawWithoutNudge
  // Arrow IDs are dynamically allocated. Compare the
  // unordered graph edge relation by value, but preserve ordered ports and
  // the exact same-tick port/visual state checks in the fixture itself.
  const canonical=structuredClone(graph)
  const stable=items=>items.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))
  stable(canonical.result.edges)
  for(const phase of [canonical.afterBatch,canonical.afterHide])
    for(const n of Object.values(phase)) {
      stable(n.in)
      stable(n.out)
    }
  return {graph:canonical,small:stripped,long:{logical:long.logical,line:long.line,farLine:long.farLine,graphEdges:long.graphEdges},pages}
}
async function run(){
  const browser=await launchQaBrowser(process.env.CANVAS_QA_BROWSER_BIN ? {executablePath:process.env.CANVAS_QA_BROWSER_BIN} : {})
  let failure
  try{
    const large = process.env.CANVAS_QA_PERF_SUITE === 'large'
    if (large) {
      const { largeMutations } = require('./qa-canvas-large-mutations.cjs')
      await largeMutations(browser, { open, note, traces })
    } else {
      for(const exercise of [indexAndBatch,linesAndGroups,longViewport,pages]) await exercise(browser)
    }
    note('no new page exception in the independent fixtures',errors,[])
    const path=process.env.CANVAS_QA_PERF_ORACLE
    if(path){
      const old=JSON.parse(fs.readFileSync(path,'utf8'))
      if (large) {
        note('dynamic port path, mask and graph transitions match baseline',traces.dirty.steps,old.traces.dirty.steps)
        note('every projected minimap node, edge, selected marker and viewport matches baseline',traces.dirty.minimap,old.traces.dirty.minimap)
      } else {
      note('same structural/visual/control traces as the old source oracle',comparable({traces}),comparable(old))
      note('nested parent movement no longer leaves stale path',traces.small.redrawWithoutNudge.first,true)
      note('nested parent undo no longer leaves stale path',traces.small.redrawWithoutNudge.undo,true)
      note('nested parent redo no longer leaves stale path',traces.small.redrawWithoutNudge.redo,true)
      if (process.env.CANVAS_QA_EXPECT_LARGE_CULL==='1')
        note('large idle scene paints strictly fewer offscreen paths',traces.long.viewportMounted[0]<old.traces.long.viewportMounted[0],true)
      }
    }
  }catch(err){failure=err;console.error(String(err),err.stack?.split('\n').slice(-6).join('\n'))}
  finally{
    fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({source:process.env.CANVAS_QA_REVISION,assertions,traces,status:failure?'fail':'pass',errors},null,2))
    await browser.close()
  }
  console.log('Canvas equivalence: '+assertions.length+' assertions; '+(failure?'FAIL':'PASS'))
  if(failure)process.exitCode=1
}
run().catch(e=>{console.error(e);process.exitCode=1})
