'use strict'
// Controlled CSS/DOM regression, not a substitute for the full native D6 GUI run.
// The fixture contains no business data, provider, model calls or human approval.
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const assert = require('node:assert/strict')
const root = resolve(__dirname, '../..')
const file = p => readFileSync(resolve(root,p),'utf8')
const app = file('src/renderer/src/assets/app.css')
const foundation = file('src/renderer/src/assets/ui-foundation.css')
const preview = file('src/renderer/src/canvas/flow-graph-preview-panel.css')
const match = (s,re) => { const m=s.match(re);assert(m,'source CSS rule missing');return m[0] }
const cases = [[1440,900],[1366,768],[960,640],[680,700],[560,700],[380,680]]
const actualRules = [
  match(app,/^:root\s*\{[^}]+\}/m),match(app,/\*\s*\{\s*box-sizing: border-box;\s*\}/m),
  match(foundation,/^:root\s*\{[^}]+\}/m),
  match(app,/\.canvas-host\s*\{\s*flex: 1;[^}]+\}/),
  match(app,/\.side-panel\s*\{\s*position: absolute;[^}]+\}/),
  match(app,/\.canvas-host\s*\{\s*--drawer-space:[^}]+\}/),
  match(app,/@media \(max-width: 1235px\)\s*\{\s*\.canvas-host\s*\{[^}]+\}\s*\}/),
  match(app,/\.canvas-host:has\(> \.flow-stage-rail\) > :is\(\.side-panel, \.node-contract-panel, \.chat-side-panel\)\s*\{[^}]+\}/),
  preview
].join('\n')
const panel = match(preview,/^\.flow-graph-preview-panel\s*\{[^}]+\}/m)
const offset = preview.match(/\.canvas-host:has\(> \.side-panel, > \.node-contract-panel, > \.chat-side-panel\) > \.flow-graph-preview-panel\s*\{([^}]+)\}/)
const narrow = preview.match(/@media \(max-width: (\d+)px\)\s*\{\s*\.canvas-host:has\(> \.flow-graph-preview-panel\):has\(> \.side-panel, > \.node-contract-panel, > \.chat-side-panel\)\s*\{\s*--side-panel-width: min\((\d+)px, max\((\d+)px, (\d+)vw\), calc\(100% - (\d+)px\)\);/)
const right = Number(panel.match(/right: (\d+)px;/)?.[1])
const maximum = Number(panel.match(/width: (?:min\()?(\d+)px/)?.[1])
const drawer = Number(foundation.match(/--side-panel-width: (\d+)px;/)?.[1])
const responsive = app.match(/@media \(max-width: (\d+)px\)\s*\{\s*\.canvas-host\s*\{\s*--side-panel-width: min\((\d+)px, max\((\d+)px, (\d+)vw\), (\d+)vw\);/)
assert(Number.isFinite(right)&&Number.isFinite(maximum)&&Number.isFinite(drawer)&&responsive)
if(offset){
 assert.match(offset[1],/right: calc\(var\(--drawer-space\) \+ 16px\);/)
 assert.match(offset[1],/width: min\(280px, calc\(100% - var\(--drawer-space\) - 32px\)\);/)
 assert(!/z-index/.test(offset[1]),'do not cover the drawer by increasing z-index')
}
function geometry() {
 // Analytic projection of the source declarations, not browser-measured layout.
 const results=[]
 for(const [width,height] of cases)for(const hasDrawer of [false,true]){
  const responsiveLimit=Number(responsive[1])
  let side=hasDrawer?(width<=responsiveLimit?Math.min(+responsive[2],Math.max(+responsive[3],+responsive[4]*width/100),+responsive[5]*width/100):drawer):0
  if(hasDrawer&&narrow&&width<=+narrow[1])side=Math.min(+narrow[2],Math.max(+narrow[3],+narrow[4]*width/100),width-+narrow[5])
  const r=right+(hasDrawer&&offset?side:0)
  const w=hasDrawer&&offset?Math.min(maximum,width-side-2*right):Math.min(maximum,width-2*right)
  const left=width-r-w, end=width-r
  const overlap=hasDrawer?Math.max(0,Math.min(end,width)-Math.max(left,width-side)):0
  results.push({width,height,hasDrawer,side,previewWidth:w,previewRight:r,left,overlap})
 }
 console.log(JSON.stringify({kind:'analytic-source-geometry',results}))
 assert(results.every(r=>r.overlap===0&&r.left>=0&&r.previewWidth>=160),'preview intersects right drawer or is unusably narrow')
 console.log('PASS: analytic source CSS geometry, 12 open/closed drawer cases')
}
async function browser(){
 const {chromium}=require('playwright')
 const b=await chromium.launch({headless:true})
 try{
  for(const [width,height] of cases)for(const hasDrawer of [false,true]){
   const page=await b.newPage({viewport:{width,height}})
   await page.route('**/*',r=>r.abort())
   try{
    const drawerMarkup=hasDrawer?'<div class="side-panel side-panel--flow"><div class="side-panel-head">Synthetic overview remains visible</div></div>':''
    // The mount tree reproduces the direct siblings in CanvasEditor, not a new layout.
    await page.setContent('<style>'+actualRules+'\nbody{margin:0;display:flex;height:100vh}.fixture-shell{display:flex;flex:1;height:100vh}</style><main class="fixture-shell"><div class="canvas-host"><div class="flow-stage-rail"></div><div class="flow-graph-preview-panel"><div class="flow-graph-preview-panel-title">外部建图预览（1）</div><div class="flow-graph-preview-panel-item" data-plan-revision="2" aria-busy="false"><div class="flow-graph-preview-panel-item-head"><strong>验证预览长标题</strong></div><details open><summary>查看方案</summary><p>AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA</p></details><div class="flow-graph-preview-panel-actions"><button class="flow-graph-preview-confirm">确认落画布</button><button class="flow-graph-preview-discard">取消</button></div></div></div>'+drawerMarkup+'</div></main>')
    const check=await page.evaluate(()=>{
     const p=document.querySelector('.flow-graph-preview-panel'),button=p.querySelector('.flow-graph-preview-discard'),side=document.querySelector('.side-panel')
     const r=p.getBoundingClientRect(),b=button.getBoundingClientRect(),s=side?.getBoundingClientRect()
     const hit=document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)
     return {width:r.width,left:r.left,right:r.right,sideLeft:s?.left,sideVisible:!!s&&s.width>0,
      target:hit===button||button.contains(hit),overflow:p.scrollWidth-p.clientWidth,buttonLabel:button.textContent,enabled:!button.disabled,offset:parseFloat(getComputedStyle(p).right)}
    })
    assert(check.left>=0&&check.width>=160&&check.target&&check.enabled&&check.buttonLabel==='取消')
    assert(check.overflow<=1,'preview has horizontal overflow')
    if(hasDrawer){assert(check.sideVisible&&check.right<=check.sideLeft-15,'drawer obstructs preview')}
    else assert(!check.sideVisible&&check.offset===16,'base placement changed')
    await page.locator('.flow-graph-preview-discard').evaluate(e=>{window.__fixtureCancelCount=0;e.addEventListener('click',()=>{window.__fixtureCancelCount++})})
    await page.locator('.flow-graph-preview-panel-item[data-plan-revision="2"]').getByRole('button',{name:'取消',exact:true}).click({timeout:15000})
    assert.equal(await page.evaluate(()=>window.__fixtureCancelCount),1)
   }finally{await page.close()}
  }
  console.log('PASS: real browser source CSS fixture, 12 drawer cases, original single cancel click reachable')
 }finally{await b.close()}
}
;(async()=>{geometry();if(!process.argv.includes('--geometry-only'))await browser()})().catch(e=>{console.error(e);process.exitCode=1})
