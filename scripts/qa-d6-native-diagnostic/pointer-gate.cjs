'use strict'
// Run the exact, pinned real-renderer acceptance script against a fresh Vite
// instance owned by this process. Never reuse a manually running or stale server.
const assert=require('node:assert/strict'), path=require('node:path')
const {spawn}=require('node:child_process')
const root=path.resolve(__dirname,'../..')
async function main(){
 const {createServer}=await import('vite')
 const server=await createServer({configFile:path.join(root,'vite.browser.config.ts'),server:{host:'127.0.0.1',port:0,strictPort:true}})
 try {
  await server.listen()
  const address=server.httpServer?.address()
  assert(address&&typeof address==='object'&&address.address==='127.0.0.1'&&address.port>0,'fresh loopback Vite listener required')
  const url='http://127.0.0.1:'+address.port
  // Same warmup as the existing UI suite: first actual renderer boot can
  // discover dependencies. Warmup is never a test observation or substitute.
  const {chromium}=require('playwright')
  const warmBrowser=await chromium.launch({headless:true})
  try {
   const page=await warmBrowser.newPage()
   await page.route('**/*',r=>{
    const u=new URL(r.request().url())
    return u.protocol==='data:'||u.protocol==='blob:'||u.origin===url?r.continue():r.abort()
   })
   await page.goto(url,{timeout:90000})
   await page.waitForSelector('.tl-canvas',{timeout:90000})
   await page.waitForTimeout(2000)
  } finally {
   await warmBrowser.close()
  }
  const child=spawn(process.execPath,['scripts/acceptance/agent-flow-preview-pointer.cjs'],{
   cwd:root,stdio:'inherit',windowsHide:true,env:{...process.env,CANVAS_QA_URL:url}
  })
  const result=await new Promise((resolve,reject)=>{
   child.once('error',reject)
   child.once('exit',(code,signal)=>resolve({code,signal}))
  })
  assert.deepEqual(result,{code:0,signal:null},'mounted preview acceptance failed')
 } finally {
  await server.close()
 }
}
main().catch(error=>{console.error(error);process.exitCode=1})
