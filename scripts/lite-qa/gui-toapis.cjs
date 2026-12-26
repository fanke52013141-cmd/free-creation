'use strict'
// Native offline acceptance. All model selection and generation actions are real
// Playwright clicks in a disposable extracted Electron app. No supplier credentials.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {assetPath,hash,pngSize,api} = require('./native-utils.cjs')
const {until} = require('./gateway.cjs')
const models = ['gemini-2.5-flash-image-preview','gpt-image-2-vip']
const base = 'https://api.toapis.cn/v1'
const name = 'QA ToAPIs image models'
const prompt = '极简商业产品摄影，透明玻璃瓶，自然柔光'
const key = 'synthetic-toapis-qa-not-a-credential'

function installToapis({net,session},fixture){
  if(globalThis.__fcQaToapis)throw Error('fixture already installed')
  const state={models:Object.fromEntries(fixture.models.map(id=>[id,{verified:0,generated:0,polls:0,downloads:0}])),invalid:0,blocked:0}
  const nodeFetch=globalThis.fetch, desktopFetch=net.fetch
  const ok=(expr)=>{if(!expr)throw Error('invalid protocol')}
  // Provider model names may contain dots; remote task IDs must be opaque URL-safe IDs.
  const receiptFor=(id,formal)=>(formal?'task_':'verify_')+(fixture.models.indexOf(id)+1)
  const pathFor=id=>fixture.base+'/images/generations/'+receiptFor(id,true)
  const output=id=>'https://files.toapis.com/generated/'+encodeURIComponent(id)+'.png'
  const guard=(url)=>{try{return ['127.0.0.1','[::1]'].includes(new URL(url).hostname)}catch{return false}}
  // Prevent an unmocked Chromium request from escaping if the driver changes.
  session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(details,done)=>{
    const local=guard(details.url)
    if(!local)state.blocked++
    done({cancel:!local})
  })
  const wrap=original=>async(input,init={})=>{
    const url=String(input instanceof Request ? input.url:input)
    if(guard(url))return original(input,init)
    const method=init.method??'GET'
    const headers=new Headers(init.headers)
    try{
      if(url===fixture.base+'/images/generations'&&method==='POST'){
        ok(headers.get('authorization')==='Bearer '+fixture.key)
        const b=JSON.parse(init.body), rec=state.models[b.model], formal=b.prompt===fixture.prompt
        ok(rec&&b.n===1&&b.size==='1:1'&&typeof b.prompt==='string'&&b.prompt.length>0)
        const keys=Object.keys(b)
        if(b.model==='gpt-image-2-vip'){
          ok(b.quality==='low'&&b.resolution==='1k')
          ok(b.response_format===undefined||b.response_format==='url')
          ok(keys.every(k=>['model','prompt','n','size','resolution','quality','response_format'].includes(k)))
        }else{
          ok(b.metadata?.resolution==='1K'&&Object.keys(b.metadata).length===1)
          ok(keys.every(k=>['model','prompt','n','size','metadata'].includes(k)))
        }
        if(formal){ok(rec.verified===1&&rec.generated===0);rec.generated++}
        else{ok(rec.verified===0&&rec.generated===0);rec.verified++}
        return Response.json({id:receiptFor(b.model,formal),object:'generation.task',status:'queued',progress:0,model:b.model})
      }
      for(const model of fixture.models){
        const rec=state.models[model]
        if(method==='GET'&&url===pathFor(model)){
          ok(headers.get('authorization')==='Bearer '+fixture.key&&rec.generated===1&&rec.polls<2)
          rec.polls++
          return Response.json({id:receiptFor(model,true),object:'generation.task',model,status:rec.polls===1?'in_progress':'completed',
            progress:rec.polls===1?45:100,...(rec.polls===2?{result:{type:'image',data:[{url:output(model)}]}}:{})})
        }
        if(method==='GET'&&url===output(model)){
          ok(!headers.has('authorization')&&!headers.has('x-api-key')&&!headers.has('cookie')&&rec.polls===2&&rec.downloads===0)
          rec.downloads++
          const b=Buffer.from(fixture.b64[model],'base64')
          return new Response(new Uint8Array(b),{headers:{'content-type':'image/png','content-length':String(b.length)}})
        }
      }
      state.blocked++;throw Error('unlisted fixture URL')
    }catch{state.invalid++;return Response.json({error:{message:'offline ToAPIs wire mismatch'}},{status:422})}
  }
  const g=wrap(nodeFetch),d=wrap(desktopFetch)
  globalThis.fetch=g;net.fetch=d
  if(globalThis.fetch!==g||net.fetch!==d)throw Error('failed to bind fixture')
  globalThis.__fcQaToapis={nodeFetch,desktopFetch,state}
}
async function pick(page,trigger,label) {
  await trigger.click()
  const menu=page.locator('.app-select-content')
  await menu.getByRole('option',{name:label,exact:true}).click()
  await menu.waitFor({state:'detached'})
}
const trigger=(scope,label)=>scope.locator('.app-select-trigger[aria-label='+JSON.stringify(label)+']')
const labeled=(scope,page,label)=>scope.locator('label').filter({has:page.getByText(label,{exact:true})}).locator('.app-select-trigger')
async function configure(page){
  await page.getByRole('button',{name:'模型设置',exact:true}).click()
  const settings=page.getByRole('dialog',{name:'模型供应商',exact:true})
  await settings.getByRole('button',{name:'模型管理与验证',exact:true}).click()
  const catalog=page.getByRole('dialog',{name:'模型管理',exact:true})
  await catalog.getByRole('button',{name:'+ 添加连接',exact:true}).click()
  await catalog.getByLabel('连接名称',{exact:true}).fill(name)
  await pick(page,labeled(catalog,page,'服务商类型'),'ToAPIs')
  await catalog.getByLabel('API 地址',{exact:true}).fill(base)
  await catalog.getByLabel('API Key',{exact:true}).fill(key)
  await catalog.getByRole('button',{name:'保存连接',exact:true}).click()
  await until(async()=>await catalog.getByLabel('API Key',{exact:true}).inputValue()===''&&await catalog.getByLabel('模型 ID',{exact:true}).isEnabled(),'new ToAPIs connection saved')
  for(const id of models){
    await catalog.getByLabel('模型 ID',{exact:true}).fill(id)
    await pick(page,labeled(catalog,page,'模型分类'),'图片模型')
    await catalog.getByRole('button',{name:'添加模型',exact:true}).click()
    const m=catalog.locator('.gw-model-card').filter({has:page.locator('strong[title='+JSON.stringify(id)+']')})
    await m.getByRole('button',{name:'验证模型 '+id,exact:true}).click()
    const dialog=page.getByRole('dialog',{name:'验证模型「'+id+'」',exact:true})
    const text=await dialog.innerText()
    assert.match(text,/image\.generate/);assert.doesNotMatch(text,/text\.generate|image\.edit/)
    await dialog.getByRole('button',{name:'开始验证',exact:true}).click()
    await m.locator('.gw-status-verified').filter({hasText:'普通能力：已验证'}).waitFor({timeout:45000})
  }
  await page.keyboard.press('Escape');await catalog.waitFor({state:'hidden'})
}
async function snapshot(page,root,r){
  const file=JSON.parse(fs.readFileSync(path.join(root,'projects',r.id,'project.json'),'utf8'))
  const shapes=Object.values(file.tldrawSnapshot?.store??{}).filter(x=>x.typeName==='shape'&&x.type==='node-card')
  const results=shapes.filter(x=>x.props.nodeType==='image'),gens=shapes.filter(x=>x.props.nodeType==='image-gen')
  assert.equal(results.length,1);assert.equal(gens.length,1)
  const g=gens[0], cfg=JSON.parse(g.props.config), im=results[0].props
  assert.ok(cfg.modelKey.endsWith('::'+r.model));assert.equal(cfg.aspectRatio,'1:1')
  assert.equal(g.props.text,prompt);assert.equal(hash(fs.readFileSync(assetPath(root,r.id,{path:im.mediaPath}))),r.sha)
  assert.ok(JSON.parse(g.meta.nodeResult).results.some(x=>x.mediaId===im.mediaId&&x.mediaPath===im.mediaPath))
  assert.ok((await api(page,'listMedia',r.id)).some(x=>x.id===im.mediaId&&x.path===im.mediaPath))
}
async function preview(page){
  await page.waitForFunction(()=>{const imgs=document.querySelectorAll('.node-card[data-node-type="image"] .node-media img')
    return imgs.length===1&&imgs[0].complete&&imgs[0].naturalHeight>0&&imgs[0].naturalHeight===imgs[0].naturalWidth},null,{timeout:30000})
}
async function verifyToapisReopened(page,root,r){
  await preview(page);await snapshot(page,root,r)
  assert.equal(await trigger(page.locator('.node-card[data-node-type="image-gen"]'),'图片模型').innerText(),r.model)
  return {model:r.model,project:r.id,sha256:r.sha,preview:true}
}
async function checkGuiToapis({app,page,home,extent,dataRoot,evidence}){
  const {createCanvas}=require('@napi-rs/canvas'),images={}
  for(const [i,m] of models.entries()){
    const c=createCanvas(1024,1024),ctx=c.getContext('2d')
    ctx.fillStyle=i?'#64693d':'#4a7089';ctx.fillRect(0,0,1024,1024)
    images[m]=c.toBuffer('image/png');assert.deepEqual(pngSize(images[m]),[1024,1024])
  }
  const b64=Object.fromEntries(models.map(m=>[m,images[m].toString('base64')]))
  await app.evaluate(installToapis,{base,key,models,prompt,b64})
  const generated=[]
  try{
    await home(page);await configure(page)
    for(const [i,model] of models.entries()){
      const projectName='QA ToAPIs '+model
      await home(page);await page.getByRole('button',{name:'新建项目',exact:true}).click()
      await page.getByPlaceholder('给这个项目起个名字').fill(projectName)
      await page.getByRole('button',{name:'创建项目',exact:true}).click()
      const id=await extent()
      const palette=page.getByRole('button',{name:'展开图片创作节点',exact:true})
      if(await palette.getAttribute('aria-expanded')!=='true')await palette.click()
      await page.getByRole('button',{name:'添加生图节点',exact:true}).press('Enter')
      const card=page.locator('.node-card[data-node-type="image-gen"]')
      await pick(page,trigger(card,'选择供应商'),name)
      await pick(page,trigger(card,'图片模型'),name+' · '+model)
      await pick(page,trigger(card,'图片画幅'),'1:1')
      const resolution=trigger(card,'选择分辨率')
      if(await resolution.count()){
        assert.equal((await resolution.innerText()).toLowerCase(),'1k','unexpected paid resolution default')
      }
      await card.getByPlaceholder('描述要生成的画面…',{exact:true}).fill(prompt)
      await card.getByRole('button',{name:'生成图片',exact:true}).click()
      await preview(page)
      await evidence('21-toapis-image-'+i)
      await home(page)
      const r={model,projectName,id,sha:hash(images[model])}
      await snapshot(page,dataRoot,r);generated.push(r)
    }
    const wire=await app.evaluate(()=>globalThis.__fcQaToapis.state)
    assert.deepEqual(wire,{models:Object.fromEntries(models.map(m=>[m,{verified:1,generated:1,polls:2,downloads:1}])),invalid:0,blocked:0})
    return {generated,wire,nativeUserActions:true,liveSupplier:false}
  }finally{
    await app.evaluate(({net})=>{const f=globalThis.__fcQaToapis;if(f){globalThis.fetch=f.nodeFetch;net.fetch=f.desktopFetch;delete globalThis.__fcQaToapis}})
  }
}
module.exports={checkGuiToapis,verifyToapisReopened,installToapis}
