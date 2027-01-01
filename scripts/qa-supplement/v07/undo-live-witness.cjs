'use strict'
const assert=require('node:assert/strict')
const BUDGET_MS=24000,POLL_MS=350
// Observe the public latest graph only. The caller issues one real key press
// before entering; this helper has no page, keyboard, editor, save or write API.
async function observeLatestUndo({read,projectId,nodeId,originalTitle,sleep,now=Date.now,onFirst}){
 const started=now(),deadline=started+BUDGET_MS
 let readCount=0
 while(now()<deadline){
  const g=await read();readCount++
  assert(g&&g.projectId===projectId&&g.view==='latest'&&Array.isArray(g.nodes),'GUI single undo latest view identity mismatch')
  // graph.get returns the strict public graphNodeDto, not raw persisted
  // tldraw nodes: toGraphView maps node.id to nodeId. Never fallback to id.
  assert(g.nodes.every(n=>n&&typeof n.nodeId==='string'&&!Object.prototype.hasOwnProperty.call(n,'id')),'GUI single undo public graph node DTO invalid')
  const found=g.nodes.filter(n=>n.nodeId===nodeId);assert.equal(found.length,1,'GUI single undo original sentinel must exist exactly once')
  const elapsedMs=now()-started;assert(Number.isSafeInteger(elapsedMs)&&elapsedMs>=0&&elapsedMs<=BUDGET_MS,'GUI single undo latest title outside 24s')
  const sample={restoredTitle:found[0].title===originalTitle,unsaved:g.unsaved===true,elapsedMs,readCount}
  if(readCount===1)onFirst?.(sample)
  if(sample.restoredTitle)return sample
  const remaining=deadline-now();if(remaining<=0)break
  await sleep(Math.min(POLL_MS,remaining))
 }
 throw Error('GUI single undo latest title not observed within 24s before save')
}
module.exports={observeLatestUndo,BUDGET_MS}
