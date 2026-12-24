'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),http=require('node:http')
const {imageEndpoint}=require('./image-endpoint.cjs')
const {pngSize,hash}=require('./native-utils.cjs')
test('real installed SDK sends JSON then original+annotated PNG multipart to loopback, no external generation', async () => {
  const {createOpenAICompatible}=await import('@ai-sdk/openai-compatible')
  const {generateImage}=await import('ai')
  const {createCanvas,loadImage}=require('@napi-rs/canvas')
  const fixture=imageEndpoint()
  const fixtureRoot=path.join(__dirname,'../../qa-fixtures/media/images')
  const source=fs.readFileSync(path.join(fixtureRoot,'I-GRID2.png')), expected=fs.readFileSync(path.join(fixtureRoot,'I-P.png'))
  const decoded=await loadImage(source), canvas=createCanvas(decoded.width,decoded.height),ctx=canvas.getContext('2d')
  ctx.drawImage(decoded,0,0);ctx.strokeStyle='#f00';ctx.lineWidth=4;ctx.strokeRect(100,100,70,70)
  const marked=canvas.toBuffer('image/png');assert.notEqual(hash(marked),hash(source))
  const called=[]
  const srv=http.createServer(async(req,res)=>{
    const pieces=[]
    try{
      for await(const bytes of req)pieces.push(bytes)
      assert.equal(req.headers.authorization,'Bearer offline-fixture')
      const result=await fixture.handle(req.method,req.url,req.headers,Buffer.concat(pieces))
      called.push(req.url);res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(result))
    }catch{res.writeHead(422,'Invalid fixture').end('fixture validation failed')}
  })
  await new Promise((ok,fail)=>{srv.once('error',fail);srv.listen(0,'127.0.0.1',ok)})
  try{
    const model=createOpenAICompatible({name:'local-fixture',baseURL:'http://127.0.0.1:'+srv.address().port+'/v1',apiKey:'offline-fixture'}).imageModel('gpt-image-1')
    const first=await generateImage({model,prompt:'local-offline-image',maxRetries:0})
    assert.equal(hash(first.image.uint8Array),hash(source))
    const second=await generateImage({model,prompt:{text:'local-offline-edit',images:[source,marked]},maxRetries:0})
    assert.deepEqual(pngSize(Buffer.from(second.image.uint8Array)),[900,1600]);assert.equal(hash(second.image.uint8Array),hash(expected))
    assert.deepEqual(called,['/v1/images/generations','/v1/images/edits'])
  }finally{await new Promise(r=>{srv.close(r);srv.closeAllConnections()})}
})
