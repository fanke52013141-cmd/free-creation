'use strict'
// Synthetic QA only. node -r /absolute/focus-probe.cjs scripts/test-browser-node-references.cjs
// Observe focus lifecycle only; do not change focus, dispatch actions, or replace any assertion.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const script = path.resolve(process.cwd(), 'scripts/test-browser-node-references.cjs')
const gitBlob = b => crypto.createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex')
if (path.resolve(process.argv[1]||'.')!==script || gitBlob(fs.readFileSync(script))!=='62bfd58689985d1d661a6929ce5e956d971fe805') throw Error('FOCUS_QA_SOURCE_MISMATCH')
const qa=require(path.resolve(process.cwd(), 'scripts/qa-browser.cjs'))
const launch=qa.launchQaBrowser
const port=process.env.CANVAS_QA_URL||'http://127.0.0.1:5194'
const u=new URL(port)
if(!['localhost','127.0.0.1','[::1]'].includes(u.hostname)||u.protocol!=='http:') throw Error('FOCUS_QA_LOOPBACK_REQUIRED')
const out=process.env.FOCUS_QA_RECEIPT
if(!out||!path.isAbsolute(out)||fs.existsSync(out)) throw Error('FOCUS_QA_NEW_RECEIPT_REQUIRED')
qa.launchQaBrowser=async (...args)=>{
 const browser=await launch(...args)
 const newPage=browser.newPage.bind(browser)
 const close=browser.close.bind(browser)
 let page
 browser.newPage=async (...a)=>{
  page=await newPage(...a)
  await page.addInitScript(()=>{
   let seq=0
   let armed=false
   const ring=[]
   function cat(e){
    if(!e||e===document)return 'none'
    if(e===document.body)return 'body'
    if(!(e instanceof Element))return 'other'
    if(e.closest('button[aria-label="取消引用"]'))return 'remove'
    if(e.closest('.reference-overflow-item'))return 'overflow'
    if(e.closest('.reference-more'))return 'more'
    if(e.closest('.reference-fullview'))return 'panel'
    if(e.closest('.connected-input-list'))return 'strip'
    if(e.closest('.tl-canvas'))return 'canvas'
    return 'other'
   }
   function snap(kind='',target=null,detail=null){
    const p=document.querySelector('.reference-fullview')
    const remove=p?.querySelector('button[aria-label="取消引用"]')
    return {seq:++seq,ms:Math.round(performance.now()),kind,target:cat(target),detail,active:cat(document.activeElement),
     panel:p?(p.querySelector('.reference-overflow-item')?'list':'detail'):'none',
     first:cat(p?.querySelector('button')),removePresent:!!remove,visible:!!remove?.checkVisibility?.({visibilityProperty:true})}
   }
   const save=(...a)=>{if(armed && ring.length<180)ring.push(snap(...a))}
   for(const t of ['focusin','focusout','mouseover','mouseout','pointerover','pointerout','keydown','keyup','click']){
    document.addEventListener(t,e=>{
     const c=cat(e.target)
     if(t==='keydown'&&e.key==='Enter'&&c==='more')armed=true
     if(!armed)return
     if(t==='keydown'||t==='keyup'){if(!['Enter','Escape','Tab'].includes(e.key))return;save(t,e.target,e.key)}
     else if(t==='click')save(t,e.target,e.detail===0?0:1)
     else if(!['other','none'].includes(c)||!['other','none'].includes(cat(e.relatedTarget)))save(t,e.target,cat(e.relatedTarget))
     if(t==='click'&&c==='overflow'){
      let n=0;const watch=()=>{save('raf');if(++n<12)requestAnimationFrame(watch)};requestAnimationFrame(watch)
      for(const ms of [0,50,175,350,750])setTimeout(()=>save('t'+ms),ms)
     }
    },true)
   }
   Object.defineProperty(window,'__fcSyntheticFocusReceipt',{value:()=>({armed,ring,last:snap('end')})})
  })
  return page
 }
 browser.close=async (...a)=>{
  try {
   let r=null
   try { r=page&&await page.evaluate(()=>window.__fcSyntheticFocusReceipt?.()) } catch { /* preserve the original failure on navigation/target loss */ }
   fs.writeFileSync(out,JSON.stringify({schema:'focus-qa-v1',scriptBlob:'62bfd58689985d1d661a6929ce5e956d971fe805',browser:browser.version(),observation:r??null},null,2),{flag:'wx'})
  } finally { await close(...a) }
 }
 return browser
}
