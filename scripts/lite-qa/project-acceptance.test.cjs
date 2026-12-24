'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const {JSDOM}=require('jsdom')
const h=require('./project-acceptance.cjs')
const canvas='<div class="canvas-page" data-local-agent-project="copy"><div class="tl-container"><div class="node-card" data-node-type="text"></div><div class="node-card" data-node-type="text"></div><span class="port-dot in connected" data-port-id="in-text"></span></div></div>'
function withDom(html,fn){
  const dom=new JSDOM(html,{pretendToBeVisual:true})
  const old={document:global.document,requestAnimationFrame:global.requestAnimationFrame}
  global.document=dom.window.document;global.requestAnimationFrame=dom.window.requestAnimationFrame.bind(dom.window)
  return Promise.resolve().then(()=>fn(dom)).finally(()=>{
    Object.assign(global,old);dom.window.close()
  })
}
function mockPage(afterFirst){
  return {
    waitForFunction:async(fn,args)=>{
      const value=fn(args)
      if(!value)throw Error('mock wait did not observe readiness')
      return {jsonValue:async()=>{afterFirst?.();return value},dispose:async()=>{}}
    },
    evaluate:async(fn,args)=>fn(args)
  }
}
test('requires atomic identity, two rendered text cards, connected input and stable commit',()=>withDom(canvas,async()=>{
  assert.equal(await h.canvasExtent(mockPage(),'copy',true),'copy')
  await assert.rejects(h.canvasExtent(mockPage(),'source',true),/wrong-project/)
  document.querySelector('.port-dot').remove()
  await assert.rejects(h.canvasExtent(mockPage(),'copy',true),/did not observe readiness/)
}))
test('rejects a transient clone mount followed by the ErrorBoundary',()=>withDom(canvas,async()=>{
  const crashed=mockPage(()=>{document.body.innerHTML='<main class="boot-screen-error"><p>Cannot read properties of undefined (reading \'id\')</p></main>'})
  await assert.rejects(h.canvasExtent(crashed,'copy',true),/canvas identity or rendered graph changed/)
  await assert.rejects(h.canvasExtent(mockPage(),'copy',true),/app-render-error/)
  const snapshot=await h.viewSnapshot(mockPage())
  assert.equal(snapshot.bootError,true)
  assert.deepEqual(snapshot.errorCodes,['TYPEERROR_UNDEFINED_ID'])
  assert.equal('bootMessage' in snapshot,false)
}))
test('detects failed open and restore refusal instead of accepting a canvas locator',()=>withDom(canvas,async()=>{
  document.body.innerHTML+='<div id="project-open-failure-title">contains synthetic project name</div>'
  await assert.rejects(h.canvasExtent(mockPage(),'copy',true),/project-open-error/)
  document.querySelector('#project-open-failure-title').remove()
  document.body.innerHTML+='<div class="save-paused-banner">bad restore</div>'
  await assert.rejects(h.canvasExtent(mockPage(),'copy',true),/snapshot-restore-blocked/)
}))
test('storage readback releases active-project ownership on success and failure',async()=>{
  const calls=[]
  let file={meta:{id:'copy'}}
  const page={evaluate:async(_fn,{name,args})=>{
    calls.push([name,args])
    return {ok:true,data:name==='openProject'?file:true}
  }}
  assert.equal(await h.readProjectAtHome(page,'copy'),file)
  file={meta:{id:'original'}}
  await assert.rejects(h.readProjectAtHome(page,'copy'),/did not match/)
  assert.deepEqual(calls.map(c=>c[0]),['openProject','closeProject','openProject','closeProject'])
})
test('clone graph must have separate identities and only reference its own nodes',()=>{
  const graph=(id,a,b,e)=>({meta:{id},nodes:[{id:a},{id:b}],edges:[{id:e,from:{nodeId:a,portId:'out-text'},to:{nodeId:b,portId:'in-text'}}]})
  const source=graph('source','a','b','edge'),copy=graph('copy','c','d','edge-copy')
  h.assertIndependentGraph(source,copy)
  assert.throws(()=>h.assertIndependentGraph(source,graph('copy','a','d','edge-copy')),/reused original node/)
  copy.edges[0].to.nodeId='b'
  assert.throws(()=>h.assertIndependentGraph(source,copy),/missing or source node/)
})
