import type { AdoptionQuery } from '@shared/agent-flow/coordination'
type Bookmark=AdoptionQuery&{eventId:string}
const key=(projectId:string,nodeId:string):string=>'flow-adoption-event:'+JSON.stringify([projectId,nodeId])
export function readAdoptionBookmark(projectId:string,nodeId:string):Bookmark|null {
  try {
    const row=JSON.parse(localStorage.getItem(key(projectId,nodeId))??'null') as Bookmark|null
    if(row?.projectId===projectId&&row.nodeId===nodeId&&typeof row.expectedTaskId==='string'&&
      Number.isSafeInteger(row.expectedWaitRevision)&&row.expectedWaitRevision>0&&typeof row.eventId==='string')return row
  }catch{/* malformed bookmark is not approval */}
  return null
}
export function writeAdoptionBookmark(bookmark:Bookmark):boolean {
  try {localStorage.setItem(key(bookmark.projectId,bookmark.nodeId),JSON.stringify(bookmark));return true}
  catch{return false}
}
export function clearAdoptionBookmark(projectId:string,nodeId:string,eventId:string):void {
  if(readAdoptionBookmark(projectId,nodeId)?.eventId===eventId)try{localStorage.removeItem(key(projectId,nodeId))}catch{/* read-only storage */}
}
export async function recoverAdoptionBookmark(projectId:string,nodeId:string):Promise<'none'|'returned'|'unknown'> {
  const prior=readAdoptionBookmark(projectId,nodeId)
  if(!prior)return 'none'
  try {
    const result=await window.api.readFlowAdoptionReceipt(prior)
    if(!result.ok)return 'unknown'
    if(result.data)clearAdoptionBookmark(projectId,nodeId,prior.eventId)
    return result.data?'returned':'none'
  }catch{return 'unknown'}
}
