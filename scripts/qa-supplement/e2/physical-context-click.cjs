'use strict'
const assert=require('node:assert/strict')
// A real visible pointer at a stationary canvas target. Keep the original
// 2s/4-frame/0.25px gate and original refusal paths. Diagnostics are bounded
// aggregate structural counts only: never record coordinates or raw styles.
async function physicalContextClick(page,card,observe,diagnose){
 let capture
 try{capture=await card.evaluate(async element=>{
  const started=performance.now(),deadline=started+2000
  const counts={rafCallbacks:0,sampledFrames:0,lateRafFrames:0,insideFrames:0,hitFrames:0,outsideFrames:0,noHitFrames:0,dockFrames:0,cameraMaskFrames:0,foreignBlockerFrames:0,stationaryFrames:0,movingFrames:0,positionMovedFrames:0,sizeMovedFrames:0,shapeTransformChangedFrames:0,cameraTransformChangedFrames:0,activeAnimationFrames:0,maxStableFrames:0,maxRafGapMs:0}
  const visibility=['visible','hidden','prerender'].includes(document.visibilityState)?document.visibilityState:'unknown'
  const shape=element.closest?.('.tl-shape')??null
  const camera=element.closest?.('.tl-shapes')??element.closest?.('.tl-canvas')??null
  const transform=e=>e?(typeof getComputedStyle==='function'?getComputedStyle(e).transform:(e.style?.transform??null)):null
  const hasAnimation=e=>Boolean(e?.getAnimations?.().some(a=>a.playState==='running'||a.pending===true))
  let last=null,stable=0
  let previousRaf=started
  const finish=(outcome,reason,category,point=null)=>({point,diagnostic:{stage:'before-hover-stability',outcome,reason,category,visibility,shapeFound:Boolean(shape),cameraFound:Boolean(camera),...counts,elapsedMs:Math.max(0,Math.round(performance.now()-started))}})
  // A throttled background renderer may not give another RAF at all. A timer
  // terminates the same original 2s window; no extra waiting window is opened.
  const frame=()=>new Promise(resolve=>{
   let settled=false,id=null
   const done=ok=>{if(settled)return;settled=true;clearTimeout(timer);if(!ok&&id!==null)cancelAnimationFrame(id);resolve(ok)}
   const timer=setTimeout(()=>done(false),Math.max(1,Math.ceil(deadline-performance.now())))
   id=requestAnimationFrame(()=>done(true))
  })
  try{while(performance.now()<deadline){
   if(!await frame())return finish('failed','CONTEXT_POINTER_NOT_STABLE','raf-deadline')
   counts.rafCallbacks++;const now=performance.now();counts.maxRafGapMs=Math.max(counts.maxRafGapMs,Math.max(0,Math.round(now-previousRaf)));previousRaf=now
   if(now>deadline){counts.lateRafFrames++;return finish('failed','CONTEXT_POINTER_NOT_STABLE','frame-after-deadline')}
   if(!element.isConnected)return finish('failed','CONTEXT_TARGET_DETACHED','detached')
   const b=element.getBoundingClientRect(),x=b.left+b.width/2,y=b.top+b.height/2,hit=document.elementFromPoint(x,y)
   const current={left:b.left,top:b.top,right:b.right,bottom:b.bottom,width:b.width,height:b.height,x,y,inside:b.left>=0&&b.top>=0&&b.right<=innerWidth&&b.bottom<=innerHeight,hit:!!hit&&(hit===element||element.contains(hit)),shapeTransform:transform(shape),cameraTransform:transform(camera)}
   counts.sampledFrames++
   if(current.inside)counts.insideFrames++;else counts.outsideFrames++
   if(current.hit)counts.hitFrames++;if(!hit)counts.noHitFrames++
   if(hasAnimation(element)||hasAnimation(element.querySelector?.('.node-card')))counts.activeAnimationFrames++
   const dock=!current.hit&&Boolean(hit?.closest('.palette-utility,.dock-search,.dock-controls,.canvas-dock'))
   const mask=!current.hit&&Boolean(hit?.matches('.tl-hit-test-blocker:not(.tl-hit-test-blocker__hidden)'))
   if(dock)counts.dockFrames++;if(mask)counts.cameraMaskFrames++
   if(last){
    const positionMoved=Math.abs(last.left-current.left)>=0.25||Math.abs(last.top-current.top)>=0.25
    const sizeMoved=Math.abs(last.width-current.width)>=0.25||Math.abs(last.height-current.height)>=0.25
    if(positionMoved)counts.positionMovedFrames++;if(sizeMoved)counts.sizeMovedFrames++
    if(last.shapeTransform!==current.shapeTransform)counts.shapeTransformChangedFrames++
    if(last.cameraTransform!==current.cameraTransform)counts.cameraTransformChangedFrames++
   }
   const still=last&&['left','top','right','bottom'].every(k=>Math.abs(last[k]-current[k])<0.25)
   if(last){if(still)counts.stationaryFrames++;else counts.movingFrames++}
   if(current.inside&&!current.hit&&!dock&&!mask){counts.foreignBlockerFrames++;return finish('failed','CONTEXT_UNEXPECTED_POINTER_BLOCKER','foreign-blocker')}
   stable=still&&current.inside&&current.hit?stable+1:0;counts.maxStableFrames=Math.max(counts.maxStableFrames,stable);last=current
   if(performance.now()>deadline)return finish('failed','CONTEXT_POINTER_NOT_STABLE','sampling-after-deadline')
   if(stable>=4)return finish('observed',null,'stable-hit',{x:current.x,y:current.y,stableFrames:stable,inside:true,hit:true})
  }
  return finish('failed','CONTEXT_POINTER_NOT_STABLE','rect-or-hit-not-stable')
  }catch{return finish('failed','CONTEXT_POINTER_DIAGNOSTIC_EVALUATION_FAILED','evaluation-failed')}
 })}catch(error){
  // A closed/disconnected renderer may prevent sending any aggregate at all.
  // Do not invent counts; emit an explicitly unavailable phase and rethrow.
  diagnose?.({stage:'before-hover-stability',outcome:'failed',reason:'CONTEXT_POINTER_DIAGNOSTIC_EVALUATION_UNAVAILABLE',category:'evaluation-unavailable'})
  throw error
 }finally{if(capture)diagnose?.(capture.diagnostic)}
 if(capture.diagnostic.reason)throw Error(capture.diagnostic.reason)
 const point=capture.point
 assert(Number.isFinite(point.x)&&Number.isFinite(point.y)&&point.inside&&point.hit&&point.stableFrames>=4)
 let check
 try{
  await page.mouse.move(point.x,point.y)
  check=await card.evaluate((element,p)=>{const b=element.getBoundingClientRect(),x=b.left+b.width/2,y=b.top+b.height/2,hit=document.elementFromPoint(p.x,p.y);return {samePosition:Math.abs(x-p.x)<0.5&&Math.abs(y-p.y)<0.5,inside:b.left>=0&&b.top>=0&&b.right<=innerWidth&&b.bottom<=innerHeight,hit:!!hit&&(hit===element||element.contains(hit))}},point)
 }catch(error){diagnose?.({stage:'after-hover-check',outcome:'failed',reason:'CONTEXT_POINTER_DIAGNOSTIC_EVALUATION_UNAVAILABLE',category:'evaluation-unavailable'});throw error}
 finally{if(check){const ready=check.samePosition&&check.inside&&check.hit;diagnose?.({stage:'after-hover-check',outcome:ready?'observed':'failed',reason:ready?null:'CONTEXT_POINTER_CHANGED_AFTER_HOVER',category:ready?'stable-hit':'hover-changed',...check})}}
 const ready=check.samePosition&&check.inside&&check.hit
 observe?.({stableFrames:point.stableFrames,...check});assert(ready,'CONTEXT_POINTER_CHANGED_AFTER_HOVER')
 await page.mouse.click(point.x,point.y,{button:'right'})
}
module.exports={physicalContextClick}
