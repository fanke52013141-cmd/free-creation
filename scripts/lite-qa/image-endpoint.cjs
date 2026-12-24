'use strict'
// The HTTP fixture does not generate images: it validates actual SDK payloads and
// returns two different, versioned PNGs. Only a local loopback port calls this.
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const {hash,pngSize,api,assetPath}=require('./native-utils.cjs')
function imageEndpoint() {
  const read=n=>fs.readFileSync(path.join(__dirname,'../../qa-fixtures/media/images',n))
  const original=read('I-GRID2.png'),edited=read('I-P.png')
  const stats={generations:0,edits:0,originalIncluded:false,annotatedReferenceIncluded:false}
  async function handle(method,url,headers,body) {
    assert.equal(method,'POST')
    let bytes
    if(url==='/v1/images/generations'){
      const json=JSON.parse(body);assert.equal(json.model,'gpt-image-1');assert.equal(json.prompt,'local-offline-image');assert.equal(json.n,1)
      stats.generations++;bytes=original
    }else{
      assert.equal(url,'/v1/images/edits');assert.match(headers['content-type'],/^multipart\/form-data;/i)
      const form=await new Response(body,{headers:{'content-type':headers['content-type']}}).formData()
      assert.equal(form.get('model'),'gpt-image-1');assert.equal(form.get('prompt'),'local-offline-edit')
      const files=[...form.getAll('image[]'),...form.getAll('image')]
      assert.equal(files.length,2)
      const buffers=await Promise.all(files.map(async f=>Buffer.from(await f.arrayBuffer())))
      stats.originalIncluded=hash(buffers[0])===hash(original)
      stats.annotatedReferenceIncluded=hash(buffers[1])!==hash(buffers[0])&&pngSize(buffers[1]).join('x')===pngSize(original).join('x')
      assert.ok(stats.originalIncluded&&stats.annotatedReferenceIncluded)
      stats.edits++;bytes=edited
    }
    return {created:1,data:[{b64_json:bytes.toString('base64')}]}
  }
  async function run(page,projectId,root,providerId) {
    const req={projectId,providerId,modelId:'gpt-image-1'}
    const generated=await api(page,'gateway.imageGenerate',{...req,prompt:'local-offline-image'})
    assert.equal(hash(fs.readFileSync(assetPath(root,projectId,generated))),hash(original))
    const edit=await api(page,'gateway.imageEdit',{...req,sourceMediaId:generated.id,prompt:'local-offline-edit',config:{version:1,modelKey:providerId+'::gpt-image-1',size:'auto',instruction:'local-offline-edit',annotations:[{id:'qa-box',type:'rect',color:'red',points:[{x:0.2,y:0.2},{x:0.8,y:0.8}]}]}})
    assert.notEqual(generated.id,edit.id);assert.equal(hash(fs.readFileSync(assetPath(root,projectId,edit))),hash(edited))
    const rows=await api(page,'listMedia',projectId)
    assert.ok([generated.id,edit.id].every(id=>rows.some(a=>a.id===id&&a.kind==='image')))
    assert.equal(stats.generations,1);assert.equal(stats.edits,1)
    return {...stats,generatedPixels:pngSize(original),editedPixels:pngSize(edited),storedDistinctPngs:2}
  }
  return {run,handle}
}
module.exports={imageEndpoint}
