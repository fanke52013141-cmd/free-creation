'use strict'
const assert=require('node:assert/strict')
// Real visible pointer use at a freshly rehydrated canvas. No force, DOM
// click, synthetic event, style mutation, actionability skip, or fake result.
// Require a stationary real target hit on several actual animation frames,
// then make an ordinary physical right-click and let the caller verify the menu.
async function physicalContextClick(page,card,observe){
 const point=await card.evaluate(async element=>{
  const frame=()=>new Promise(r=>requestAnimationFrame(r));let last=null,stable=0;const until=performance.now()+2000
  while(performance.now()<until){
   await frame();if(performance.now()>until)break;if(!element.isConnected)throw Error('CONTEXT_TARGET_DETACHED')
   const b=element.getBoundingClientRect(),x=b.left+b.width/2,y=b.top+b.height/2,hit=document.elementFromPoint(x,y)
   const current={left:b.left,top:b.top,right:b.right,bottom:b.bottom,x,y,inside:b.left>=0&&b.top>=0&&b.right<=innerWidth&&b.bottom<=innerHeight,hit:!!hit&&(hit===element||element.contains(hit))}
   if(current.inside&&!current.hit){const dock=hit?.closest('.palette-utility,.dock-search,.dock-controls,.canvas-dock');const mask=hit?.matches('.tl-hit-test-blocker:not(.tl-hit-test-blocker__hidden)');if(!dock&&!mask)throw Error('CONTEXT_UNEXPECTED_POINTER_BLOCKER')}
   const still=last&&['left','top','right','bottom'].every(k=>Math.abs(last[k]-current[k])<0.25)
   stable=still&&current.inside&&current.hit?stable+1:0;last=current;
   if(stable>=4)return {x:current.x,y:current.y,stableFrames:stable,inside:true,hit:true}
  }
  throw Error('CONTEXT_POINTER_NOT_STABLE')
 })
 assert(Number.isFinite(point.x)&&Number.isFinite(point.y)&&point.inside&&point.hit&&point.stableFrames>=4)
 await page.mouse.move(point.x,point.y)
 const check=await card.evaluate((element,p)=>{const b=element.getBoundingClientRect(),x=b.left+b.width/2,y=b.top+b.height/2,hit=document.elementFromPoint(p.x,p.y);return {samePosition:Math.abs(x-p.x)<0.5&&Math.abs(y-p.y)<0.5,inside:b.left>=0&&b.top>=0&&b.right<=innerWidth&&b.bottom<=innerHeight,hit:!!hit&&(hit===element||element.contains(hit))}},point)
 observe?.({stableFrames:point.stableFrames,...check});assert(check.samePosition&&check.inside&&check.hit,'CONTEXT_POINTER_CHANGED_AFTER_HOVER')
 await page.mouse.click(point.x,point.y,{button:'right'})
}
module.exports={physicalContextClick}
