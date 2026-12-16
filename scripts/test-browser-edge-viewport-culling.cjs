// Browser A/B: intercept only the CanvasEditor render flag for the unchanged
// full-SVG control. All graph updates, selection, geometry and wheel routing are real.
const { launchQaBrowser } = require('./qa-browser.cjs')
const { qaOutputPath } = require('./qa-output.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const output = qaOutputPath('qa/edge-viewport-culling')
const url = process.env.CANVAS_QA_URL || 'http://127.0.0.1:5194'
const clip = {x:150,y:195,width:770,height:270}
const edgePath = (p,id) => p.locator('[data-edge-id="'+id+'"] .data-edge-visible')
const setCamera = (p,x,y,z) => p.evaluate(({x,y,z})=>void window.cullingQA.e.setCamera({x,y,z},{immediate:true}),{x,y,z})
const footprint = p => p.evaluate(()=>{
  const layer=document.querySelector('.data-edge-layer')
  return {tier:Number(document.querySelector('.canvas-host').dataset.perfTier),
    edges:layer.querySelectorAll('.data-edge-visible').length, mask:layer.querySelectorAll('mask rect').length}
})
async function fixture(browser, control, count) {
  const page=await browser.newPage({viewport:{width:1024,height:720}})
  page.setDefaultTimeout(10000)
  const errors=[]
  page.on('pageerror',e=>{if(e.message!=='The source image cannot be decoded.'&&!e.stack?.includes('fetchTranslation'))errors.push(e.message)})
  let override=false
  if(control)await page.route('**/src/canvas/CanvasEditor.tsx*',async route=>{
    const response=await route.fetch(), body=await response.text(), regex=/cullOffscreenEdges\s*:\s*perfPolicy\.cullOffscreenEdges/
    override=regex.test(body)
    await route.fulfill({response,body:body.replace(regex,'cullOffscreenEdges: false')})
  })
  await page.goto(url,{timeout:50000})
  await page.waitForSelector('.tl-canvas',{timeout:30000})
  if(control)assert.ok(override,'test control must turn off only the SVG projection')
  const result=await page.evaluate(async count=>{
    const e=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
    const {createEdge,deriveGraph}=await import('/src/canvas/graph.ts')
    const {useEdgeSelectionStore}=await import('/src/stores/edgeSelection.ts')
    const nodes=[
      ['source',-4700,175,'text'],['target',4900,175,'ai-process'],
      ['reverse-source',4800,2050,'text'],['reverse-target',-4900,2120,'ai-process'],
      ['cover',420,190,'text'],['local-source',150,520,'text'],['local-target',620,520,'ai-process']
    ]
    for(let i=0;i<count-7;i++)nodes.push(['far-'+i,9000+Math.floor(i/16)*500,4000+(i%16)*370,i%2===0?'text':'ai-process'])
    const sid=id=>'shape:cull-'+id
    const specs=[['source','target'],['reverse-source','reverse-target'],['local-source','local-target']]
    e.run(()=>{
      e.deleteShapes([...e.getCurrentPageShapeIds()])
      e.createShapes(nodes.map(([id,x,y,nodeType])=>({id:sid(id),type:'node-card',x,y,
        props:{nodeType,title:id==='cover'?'边遮挡实测':nodeType==='text'?'文本来源':'AI 处理',
          text:nodeType==='text'?'测试脚本，没有模型请求。':'',w:300,h:300},meta:{nodeHeightMode:'manual'}})))
      for(const [from,to] of specs)if(!createEdge(e,{shapeId:sid(from),portId:'out-text'},{shapeId:sid(to),portId:'in-text'},false))
        throw Error('fixture crossing edge invalid: '+from)
      const arrows=[],bindings=[]
      for(let i=0;i+1<count-7;i+=2){
        const id=sid('far-edge-'+i)
        const from=nodes[i+7],to=nodes[i+8]
        arrows.push({id,type:'arrow',x:from[1]+300,y:from[2]+150,
          props:{kind:'arc',start:{x:0,y:0},end:{x:to[1]-from[1]-300,y:to[2]-from[2]},bend:40},
          meta:{fromPort:'out-text',toPort:'in-text'}})
        for(const [terminal,shape,x] of [['start',from[0],.98],['end',to[0],.02]])
          bindings.push({id:'binding:cull-'+terminal+'-'+i,type:'arrow',fromId:id,toId:sid(shape),
            props:{terminal,normalizedAnchor:{x,y:.5},isExact:false,isPrecise:true,snap:'none'}})
      }
      e.createShapes(arrows)
      e.createBindings(bindings)
      e.selectNone()
      e.setCamera({x:0,y:0,z:1},{immediate:true})
    },{history:'ignore'})
    window.cullingQA={e,graph:()=>deriveGraph(e),selection:useEdgeSelectionStore}
    const graph=deriveGraph(e)
    return {nodes:graph.nodes.length,edges:graph.edges.length,
      ids:specs.map(([a,b])=>graph.edges.find(edge=>edge.from.nodeId===sid(a)&&edge.to.nodeId===sid(b))?.id)}
  },count)
  assert.equal(result.nodes,count)
  await edgePath(page,result.ids[0]).waitFor({state:'attached'})
  await page.waitForTimeout(400)
  return {page,result,errors}
}
const paint = (page,id) => page.locator('[data-edge-id="'+id+'"] .data-edge-visible').evaluate(el=>{
  const style=getComputedStyle(el)
  return {
    d:el.getAttribute('d'),vectorEffect:el.getAttribute('vector-effect'),
    stroke:style.stroke,width:style.strokeWidth,opacity:style.opacity,
    dash:style.strokeDasharray
  }
})
async function photo(page,name){
  return page.screenshot({path:path.join(output,name+'.png'),clip,animations:'disabled',caret:'hide'})
}
async function diff(page,a,b){
  return page.evaluate(async ({a,b})=>{
    const pixels=async bytes=>{
      const bitmap=await createImageBitmap(new Blob([Uint8Array.from(bytes)],{type:'image/png'}))
      const canvas=document.createElement('canvas')
      canvas.width=bitmap.width;canvas.height=bitmap.height
      const g=canvas.getContext('2d',{willReadFrequently:true})
      g.drawImage(bitmap,0,0)
      const p=g.getImageData(0,0,canvas.width,canvas.height).data
      bitmap.close()
      return p
    }
    const p=await pixels(a),q=await pixels(b),w=770,h=270
    if(p.length!==4*w*h||q.length!==p.length)throw Error('unexpected screenshot dimensions')
    let changed=0,unexplained=0,missing=0,sum=0
    // The fixture has only the existing rose text strokes in the
    // comparison span. Changing fitted SVG layers can alter AA, not geometry.
    const rose = (buffer,x,y,minR) => {
      if(x<0||y<0||x>=w||y>=h)return false
      const i=(y*w+x)*4
      return buffer[i]>=minR&&buffer[i]-buffer[i+1]>=15&&buffer[i+2]-buffer[i+1]>=8
    }
    const nearRose=(buffer,x,y,minR)=>{
      for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++)
        if(rose(buffer,x+dx,y+dy,minR))return true
      return false
    }
    for(let i=0;i<p.length;i+=4){
      const x=(i/4)%w,y=Math.floor(i/4/w)
      const deltas=[0,1,2].map(c=>Math.abs(p[i+c]-q[i+c]))
      sum+=deltas[0]+deltas[1]+deltas[2]
      if(Math.max(...deltas)>4){
        changed++
        if(!nearRose(p,x,y,40)&&!nearRose(q,x,y,40))unexplained++
      }
      if((rose(p,x,y,100)&&!nearRose(q,x,y,100))||
         (rose(q,x,y,100)&&!nearRose(p,x,y,100)))missing++
    }
    return {changed,pixels:p.length/4,unexplained,missing,meanRgbDelta:sum/(3*p.length/4)}
  },{a:[...a],b:[...b]})
}
;(async()=>{
  fs.mkdirSync(output,{recursive:true})
  const browser=await launchQaBrowser()
  try{
    const a=await fixture(browser,true,320)
    const before=await footprint(a.page)
    assert.equal(before.edges,a.result.edges)
    const expected=[]
    for(const id of a.result.ids)expected.push(await paint(a.page,id))
    const old=await photo(a.page,'01-unculled')
    assert.deepEqual(a.errors,[])
    await a.page.close()
    const b=await fixture(browser,false,320),p=b.page
    const [across,back,local]=b.result.ids
    const after=await footprint(p)
    assert.equal(after.tier,3)
    assert.equal(after.edges,3,'both crossing lines, including backwards, and the local line')
    assert.ok(after.mask<before.mask/10)
    assert.deepEqual([b.result.nodes,b.result.edges],[a.result.nodes,a.result.edges])
    for(let n=0;n<b.result.ids.length;n++)assert.deepEqual(await paint(p,b.result.ids[n]),expected[n])
    const pixels=await diff(p,old,await photo(p,'02-culled'))
    assert.ok(pixels.unexplained===0&&pixels.missing===0&&pixels.meanRgbDelta<.4,JSON.stringify(pixels))
    const y=await edgePath(p,across).evaluate(el=>{
      const mid=el.getPointAtLength(el.getTotalLength()/2)
      return new DOMPoint(mid.x,mid.y).matrixTransform(el.getScreenCTM()).y
    })
    await p.mouse.click(850,y)
    await p.waitForFunction(id=>window.cullingQA.selection.getState().selectedEdgeId===id,across)
    await p.mouse.move(560,y)
    await p.locator('.data-edge-scissors').waitFor({state:'hidden'})
    await p.mouse.click(560,y)
    assert.ok(await p.evaluate(()=>window.cullingQA.e.getSelectedShapeIds().includes('shape:cull-cover')))
    await p.evaluate(()=>void window.cullingQA.e.selectNone())
    const target=p.locator('[data-node-id="shape:cull-local-target"] .node-title')
    const rect=await target.boundingBox()
    await p.mouse.move(rect.x+7,rect.y+7)
    await p.evaluate(()=>{
      const layer=document.querySelector('.data-edge-layer')
      const paths=[...layer.querySelectorAll('.data-edge-visible')]
      const changed=new Set()
      const observer=new MutationObserver(records=>{
        for(const record of records){
          if(record.target.matches('.data-edge-visible'))changed.add(record.target.closest('[data-edge-id]').dataset.edgeId)
        }
      })
      observer.observe(layer,{attributes:true,attributeFilter:['d'],subtree:true})
      window.cullingQA.finishDrag=()=>{
        observer.disconnect()
        const current=[...layer.querySelectorAll('.data-edge-visible')]
        return {changed:[...changed],stableOrder:paths.length===current.length&&paths.every((path,i)=>current[i]===path)}
      }
    })
    await p.mouse.down()
    await p.mouse.move(rect.x+77,rect.y-23,{steps:12})
    await p.mouse.up()
    await p.waitForFunction(({id,d})=>{
      const path=document.querySelector('[data-edge-id="'+id+'"] .data-edge-visible')?.getAttribute('d')
      const moved=window.cullingQA.e.getShape('shape:cull-local-target').x>660
      return Boolean(path&&path!==d&&moved)
    },{id:local,d:expected[2].d})
    const dirtyBuild = await p.locator('.data-edge-layer').evaluate(el=>({
      mode:el.getAttribute('data-edge-path-build'),
      count:Number(el.getAttribute('data-edge-path-count'))
    }))
    assert.deepEqual(dirtyBuild,{mode:'incremental',count:1},'single local drag reconstructs only its neighbor path')
    const dragDom=await p.evaluate(()=>window.cullingQA.finishDrag())
    assert.deepEqual(dragDom,{changed:[local],stableOrder:true},'only the incident SVG path changed in place')
    await p.screenshot({path:path.join(output,'03-drag.png'),animations:'disabled'})
    await p.keyboard.press('Control+z')
    await p.waitForFunction(({id,d})=>document.querySelector('[data-edge-id="'+id+'"] .data-edge-visible')?.getAttribute('d')===d,{id:local,d:expected[2].d})
    await p.screenshot({path:path.join(output,'04-undo.png'),animations:'disabled'})
    const sizes=[]
    for(const [width,height] of [[1024,650],[1366,768],[1440,900]]){
      await p.setViewportSize({width,height})
      await p.waitForFunction(w=>Math.abs(window.cullingQA.e.getViewportScreenBounds().width-w)<2,width)
      await setCamera(p,0,0,1)
      await p.evaluate(()=>{
        const {e,selection}=window.cullingQA
        e.selectNone()
        selection.getState().clear()
        window.getSelection()?.removeAllRanges()
      })
      await p.waitForFunction(()=>!document.querySelector('.data-edge.is-dimmed'))
      const current=await footprint(p)
      assert.deepEqual(current,after,'same visible paths and silhouettes at '+width)
      for(let n=0;n<b.result.ids.length;n++)assert.equal((await paint(p,b.result.ids[n])).d,expected[n].d)
      const anchor=await edgePath(p,across).evaluate(el=>{
        const mid=el.getPointAtLength(el.getTotalLength()/2)
        return new DOMPoint(mid.x,mid.y).matrixTransform(el.getScreenCTM()).y
      })
      await p.mouse.click(850,anchor)
      await p.waitForFunction(id=>window.cullingQA.selection.getState().selectedEdgeId===id,across)
      await p.mouse.move(560,anchor)
      await p.locator('.data-edge-scissors').waitFor({state:'hidden'})
      await p.screenshot({path:path.join(output,'05-selected-'+width+'x'+height+'.png'),animations:'disabled'})
      sizes.push({width,height,...current})
    }
    await p.evaluate(()=>window.cullingQA.selection.getState().clear())
    await p.setViewportSize({width:1024,height:720})
    await p.waitForFunction(()=>Math.abs(window.cullingQA.e.getViewportScreenBounds().width-1024)<2)
    await setCamera(p,-9000,-4000,1)
    await edgePath(p,'shape:cull-far-edge-0').waitFor({state:'attached'})
    assert.equal(await edgePath(p,across).count(),0)
    await setCamera(p,0,0,1)
    await edgePath(p,across).waitFor({state:'attached'})
    await edgePath(p,back).waitFor({state:'attached'})
    await p.mouse.move(920,410)
    await p.keyboard.down('Control')
    try{for(let i=0;i<4;i++)await p.mouse.wheel(0,10)}finally{await p.keyboard.up('Control')}
    assert.ok((await p.evaluate(()=>window.cullingQA.e.getCamera().z))<.8)
    await edgePath(p,across).waitFor({state:'attached'})
    await p.getByRole('button',{name:'小地图导航',exact:true}).hover()
    await p.waitForFunction(n=>document.querySelectorAll('#canvas-minimap .dock-minimap-svg line').length===n,b.result.edges)
    assert.deepEqual(b.errors,[])
    await p.close()
    const small=await fixture(browser,false,50)
    const footprint50=await footprint(small.page)
    assert.equal(footprint50.tier,0)
    assert.equal(footprint50.edges,small.result.edges)
    assert.deepEqual(small.errors,[])
    fs.writeFileSync(path.join(output,'report.json'),JSON.stringify({before,after,footprint50,pixels,dirtyBuild,dragDom,sizes,
      checks:['paint pixels','both endpoints offscreen','backward curve','node occlusion','selection','drag and undo','camera jump','real Ctrl-wheel','whole minimap','Tier 0 unchanged','dirty-only stable edge path']},null,2))
    console.log('Viewport culling: visual and interaction parity verified.')
  }catch(err){
    const p=browser.contexts().at(-1)?.pages().at(-1)
    if(p)await p.screenshot({path:path.join(output,'failure.png'),animations:'disabled'}).catch(()=>{})
    throw err
  }finally{await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1})
