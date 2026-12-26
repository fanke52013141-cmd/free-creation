'use strict'
const {test}=require('node:test'),assert=require('node:assert/strict')
const {readRequest,fixture,baseCounts,png,textModel,visionModel,prompt,answer,hello,helloReply,failurePrompt,retryReply}=require('./gui-chat-vision.cjs')
const text=content=>({role:'user',content}),assistant=content=>({role:'assistant',content})
const media=(bytes,question)=>text([{type:'text',text:question},{type:'image_url',image_url:{url:'data:image/png;base64,'+bytes}}])
const body=(model,messages,stream)=>({model,messages,stream})
const mockProbe='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAAvSURBVFiF7c4xAQAwDIAwNv+eWxl9ggHypqbD/uUcAAAAAAAAAAAAAAAAAACgagEw4wI+0ujnJgAAAABJRU5ErkJggg=='
test('isolated fixture accepts red calibration, exact imported PNG, fresh text context and one intentional retry',async()=>{
  const f=await fixture(),send=b=>fetch(f.base+'/chat/completions',{method:'POST',headers:{authorization:'Bearer not-a-credential-local-fixture','content-type':'application/json'},body:JSON.stringify(b)})
  try{
    assert.equal((await (await send(body(textModel,[text('Reply with OK.')],false))).json()).choices[0].message.content,'OK')
    assert.equal((await (await send(body(visionModel,[media(mockProbe,'What is the main color?')],false))).json()).choices[0].message.content,'red')
    const v=await send(body(visionModel,[media(png.toString('base64'),prompt)],true));assert.match(v.headers.get('content-type'),/event-stream/);assert.ok((await v.text()).includes(answer))
    assert.ok((await (await send(body(textModel,[text(hello)],true))).text()).includes(helloReply))
    const retry=body(textModel,[text(hello),assistant(helloReply),text(failurePrompt)],true)
    assert.equal((await send(retry)).status,400)
    assert.ok((await (await send(retry)).text()).includes(retryReply))
    assert.deepEqual(f.state(),{textVerified:1,visionVerified:1,visionSent:1,freshText:1,failedText:1,retriedText:1,invalid:0})
  }finally{await f.close()}
})
test('malformed paths, foreign or duplicate attachments, unverified vision and cross-session history never count as success',()=>{
  const image=media(png.toString('base64'),prompt),ready={...baseCounts,textVerified:1,visionVerified:1}
  for(const [b,c] of [
    [body(visionModel,[image],true),baseCounts],
    [body(visionModel,[text(prompt)],true),ready],
    [body(visionModel,[media(mockProbe,prompt)],true),ready],
    [body(visionModel,[text([...image.content,image.content[1]])],true),ready],
    [body(visionModel,[media(png.toString('base64'),'What is the main color?')],false),baseCounts],
    [body(textModel,[image,text(hello)],true),ready],
    [body(textModel,[text(hello),assistant(helloReply),text(failurePrompt),text(failurePrompt)],true),ready]
  ])assert.throws(()=>readRequest(b,{...c}))
})
