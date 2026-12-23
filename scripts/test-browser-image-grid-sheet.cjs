/* Real PNGs via the renderer and the browser's media bridge; no model calls. */
const assert = require('node:assert/strict')
const { launchQaBrowser } = require('./qa-browser.cjs')
;(async () => {
  const browser = await launchQaBrowser(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {})
  try {
    const p = await browser.newPage()
    p.setDefaultTimeout(60000)
    await p.goto(process.env.CANVAS_QA_URL || 'http://127.0.0.1:5173', {waitUntil:'domcontentloaded'})
    await p.waitForFunction(()=>window.api?.importMediaBuffer)
    const result = await p.evaluate(async () => {
      const { saveImageContactSheet } = await import('/src/assets/image-contact-sheet.ts')
      const { mediaUrl } = await import('/src/nodes/registry.tsx')
      const projectId = 'qa-grid-proof'
      const sources = [], colors=['#ff0000','#00ff00','#0000ff','#ffff00']
      for(const [i,c] of colors.entries()) {
        const cv=document.createElement('canvas'); cv.width=32;cv.height=18
        const ctx=cv.getContext('2d');ctx.fillStyle=c;ctx.fillRect(0,0,32,18)
        const blob=await new Promise(ok=>cv.toBlob(ok))
        const input=await window.api.importMediaBuffer({projectId,mime:'image/png',name:'proof-'+i+'.png',data:new Uint8Array(await blob.arrayBuffer())})
        if(!input.ok) throw new Error(input.error.message)
        sources.push(input.data)
      }
      const before=sources.map(a=>a.path)
      const asset=await saveImageContactSheet(projectId,[sources[2],sources[0],sources[3],sources[1]],()=>true)
      const im=await createImageBitmap(await (await fetch(mediaUrl(asset.path))).blob())
      const cv=document.createElement('canvas');cv.width=im.width;cv.height=im.height
      const ctx=cv.getContext('2d');ctx.drawImage(im,0,0)
      const samples=[[960,540],[2880,540],[960,1620],[2880,1620]].map(([x,y])=>[...ctx.getImageData(x,y,1,1).data].slice(0,3))
      // The four number badges must contain visible white label ink, not just a dark rectangle.
      const labels=[[1920,1080],[3840,1080],[1920,2160],[3840,2160]].map(([x,y])=>{
        const d=ctx.getImageData(x-250,y-130,250,130).data
        let n=0; for(let i=0;i<d.length;i+=4) if(d[i]>240&&d[i+1]>240&&d[i+2]>240)n++
        return n
      })
      const saved=await window.api.listMedia(projectId)
      return {width:im.width,height:im.height,samples,labels,sourcesIntact:saved.ok&&sources.every((a,i)=>saved.data.find(x=>x.id===a.id)?.path===before[i]),outCount:saved.data?.length}
    })
    assert.deepEqual([result.width,result.height],[3840,2160])
    assert.deepEqual(result.samples,[[0,0,255],[255,0,0],[255,255,0],[0,255,0]])
    assert(result.labels.every(n=>n>20));assert(result.sourcesIntact);assert.equal(result.outCount,5)
    console.log(JSON.stringify(result))
  } finally { await browser.close() }
})().catch(e=>{console.error(e);process.exitCode=1})
