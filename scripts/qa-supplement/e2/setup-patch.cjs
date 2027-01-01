'use strict'
const assert=require('node:assert/strict')
/** Only the synthetic fixture's graph.patch setup; never replay the business action under test. */
async function setupPatch({projectId,ops,read,write,sleep,now=Date.now,limitMs=12000}) {
 const end=now()+limitMs; let lastVersion=-1,attempts=0
 do {
  const live=await read('latest'), disk=await read('persisted')
  assert.equal(live.projectId,projectId);assert.equal(disk.projectId,projectId)
  assert.equal(live.view,'latest');assert.equal(disk.view,'persisted')
  assert(Number.isSafeInteger(live.graphVersion));assert(Number.isSafeInteger(disk.graphVersion))
  if(live.unsaved||live.graphVersion!==disk.graphVersion||lastVersion!==disk.graphVersion){lastVersion=disk.graphVersion;await sleep(180);continue}
  const r=await write({projectId,expectedGraphVersion:disk.graphVersion,ops})
  if(r?.status==='completed')return r.data
  // These two explicit phases are BEFORE the renderer is authorized to apply changes.
  // Do not retry desktop responses, post-commit verification, uncertain results or storage errors.
  if(!(r?.status==='failed'&&r?.error?.code==='REVISION_CONFLICT'&&
       ['precheck','patch-admission'].includes(r.error.phase)&&++attempts<3))
   throw Object.assign(new Error('graph.patch setup refused: '+(r?.error?.code||r?.status||'MISSING_RECEIPT')),{phase:r?.error?.phase})
  lastVersion=-1;await sleep(180)
 }while(now()<end)
 throw new Error('TIMEOUT: setup graph never reached a stable saved revision')
}
module.exports={setupPatch}
