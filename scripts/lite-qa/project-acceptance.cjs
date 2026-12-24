'use strict'
const assert=require('node:assert/strict')
const {api}=require('./native-utils.cjs')
// Fixed codes only, not raw errors, project names, paths or user/provider content.
function renderErrorCodes(value){
  const text=String(value||'')
  return [
    ['TYPEERROR_UNDEFINED_ID',/Cannot read properties of undefined \(reading ['"]id['"]\)/],
    ['TYPEERROR_NULL_ID',/Cannot read properties of null \(reading ['"]id['"]\)/],
    ['TLDRAW_PAGE_STATE',/getCurrentPageState|_updateCurrentPageState|instance_page_state/],
    ['TLDRAW_STORE',/loadStoreSnapshot|migrateSnapshot|Invalid record|record validation/i],
    ['REACT_RENDER_ERROR',/Minified React error|Maximum update depth exceeded|Rendered (?:more|fewer) hooks/]
  ].filter(([,pattern])=>pattern.test(text)).map(([code])=>code)
}
async function viewSnapshot(page){
  const state=await page.evaluate(()=>{
    const canvas=document.querySelector('.canvas-page')
    return {
      home:Boolean(document.querySelector('.project-home')),
      canvas:Boolean(canvas),
      canvasContainer:Boolean(canvas?.querySelector('.tl-container')),
      hasProjectId:Boolean(canvas?.getAttribute('data-local-agent-project')),
      bootError:Boolean(document.querySelector('.boot-screen-error')),
      bootMessage:document.querySelector('.boot-screen-error p')?.textContent||'',
      projectOpenError:Boolean(document.querySelector('#project-open-failure-title')),
      restoreBlocked:Boolean(document.querySelector('.save-paused-banner')),
      canvasLoading:Boolean(document.querySelector('.canvas-loading')),
      modalCount:document.querySelectorAll('[aria-modal="true"]').length,
      textCards:canvas?.querySelectorAll('.node-card[data-node-type="text"]').length||0,
      connectedInputs:canvas?.querySelectorAll('.port-dot.in.connected[data-port-id="in-text"]').length||0
    }
  })
  const {bootMessage,...safe}=state
  return {...safe,errorCodes:renderErrorCodes(bootMessage)}
}
// Atomic DOM receipt: never wait on .tl-container then read a different,
// unmounted canvas. A clone/reopen needs its actual rendered nodes and edge.
async function canvasExtent(page,expectedId=null,expectedGraph=false){
  const predicate=({expectedId,expectedGraph})=>{
    if(document.querySelector('.boot-screen-error'))return {kind:'app-render-error'}
    if(document.querySelector('#project-open-failure-title'))return {kind:'project-open-error'}
    if(document.querySelector('.save-paused-banner'))return {kind:'snapshot-restore-blocked'}
    const canvas=document.querySelector('.canvas-page')
    const id=canvas?.getAttribute('data-local-agent-project')
    if(!id||!canvas.querySelector('.tl-container'))return false
    if(expectedId&&id!==expectedId)return {kind:'wrong-project'}
    if(expectedGraph){
      const cards=canvas.querySelectorAll('.node-card[data-node-type="text"]')
      const connected=canvas.querySelectorAll('.port-dot.in.connected[data-port-id="in-text"]')
      if(cards.length!==2||connected.length!==1)return false
    }
    return {kind:'ready',id}
  }
  const args={expectedId,expectedGraph}
  const handle=await page.waitForFunction(predicate,args,{timeout:20000})
  try{
    const found=await handle.jsonValue()
    assert.equal(found.kind,'ready','canvas failed: '+found.kind)
    // Let React/tldraw commit two frames; a transient mount immediately replaced
    // by ErrorBoundary must not be accepted as an independent project.
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    const stable=await page.evaluate(predicate,args)
    assert.deepEqual(stable,found,'canvas identity or rendered graph changed during mount')
    return found.id
  }finally{await handle.dispose()}
}
async function readProjectAtHome(page,id){
  // openProject is an IPC ownership transition, not a pure read.
  // Always release the watch / lastProjectId before resuming GUI navigation.
  try{
    const file=await api(page,'openProject',id)
    assert.equal(file?.meta?.id,id,'project readback did not match requested id')
    return file
  }finally{assert.equal(await api(page,'closeProject'),true,'project readback failed to release ownership')}
}
function assertIndependentGraph(source,copy){
  assert.notEqual(source.meta.id,copy.meta.id)
  assert.equal(source.nodes.length,2);assert.equal(source.edges.length,1)
  assert.equal(copy.nodes.length,2);assert.equal(copy.edges.length,1)
  const originalIds=new Set(source.nodes.map(n=>n.id)),copyIds=new Set(copy.nodes.map(n=>n.id))
  assert.equal(originalIds.size,2);assert.equal(copyIds.size,2)
  assert.ok([...copyIds].every(id=>!originalIds.has(id)),'clone reused original node identities')
  assert.notEqual(source.edges[0].id,copy.edges[0].id,'clone reused original edge identity')
  for(const side of ['from','to']){
    const edge=copy.edges[0][side]
    assert.ok(copyIds.has(edge.nodeId),'clone edge references a missing or source node')
    assert.equal(edge.portId,source.edges[0][side].portId)
  }
  assert.notEqual(copy.edges[0].from.nodeId,copy.edges[0].to.nodeId,'clone edge became a self loop')
}
module.exports={renderErrorCodes,viewSnapshot,canvasExtent,readProjectAtHome,assertIndependentGraph}
