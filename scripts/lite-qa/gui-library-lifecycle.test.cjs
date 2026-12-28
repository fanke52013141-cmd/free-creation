'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {verifyLibraryProject,insertLibraryResourceViaGui}=require('./gui-library-lifecycle.cjs')
test('reused resource readback requires latest body and exactly one real persisted text node', t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'fc-library-readback-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const id='fixture-project',receipt={v1:'original text',v2:'new revised text'},dir=path.join(root,'projects',id)
  fs.mkdirSync(dir,{recursive:true})
  const node={id:'shape:reused',typeName:'shape',type:'node-card',props:{nodeType:'text',text:receipt.v2}}
  const store={ [node.id]:node },project={meta:{id},tldrawSnapshot:{store}}
  const save=()=>fs.writeFileSync(path.join(dir,'project.json'),JSON.stringify(project))
  save();assert.equal(verifyLibraryProject(root,id,receipt),node.id)
  node.props.text=receipt.v1;save();assert.throws(()=>verifyLibraryProject(root,id,receipt),/latest revision body/)
  node.props.text=receipt.v2;store.duplicate={...node,id:'shape:duplicate'};save();assert.throws(()=>verifyLibraryProject(root,id,receipt),/exactly one node/)
  delete store.duplicate;node.props.nodeType='file';save();assert.throws(()=>verifyLibraryProject(root,id,receipt))
})


test('reuse on a blank canvas opens the asset manager before using its resource tab',async()=>{
  const calls=[]
  const locator=(scope)=>({
    getByRole:(role,{name})=>locator(scope+' > '+role+':'+name),
    locator:selector=>locator(scope+' > '+selector),
    getByPlaceholder:label=>locator(scope+' > input:'+label),
    filter:({hasText})=>locator(scope+' > text:'+hasText),
    click:async()=>calls.push(['click',scope]),
    waitFor:async options=>calls.push(['wait',scope,options?.state]),
    fill:async text=>calls.push(['fill',scope,text]),
    press:async key=>calls.push(['press',scope,key])
  })
  await insertLibraryResourceViaGui(locator('page'),{title:'fixture',v2:'revision 2'})
  assert.deepEqual(calls,[
    ['click','page > button:打开资产管理'],
    ['wait','page > .assets-panel','visible'],
    ['click','page > .assets-panel > button:资源库'],
    ['wait','page > .assets-panel > .library-picker','visible'],
    ['fill','page > .assets-panel > .library-picker > input:搜索资源库','fixture'],
    ['press','page > .assets-panel > .library-picker > button:加入资源「fixture」','Enter'],
    ['wait','page > .node-card[data-node-type="text"] > text:revision 2',undefined],
    ['click','page > button:关闭面板'],
    ['wait','page > .assets-panel','hidden']
  ])
})

test('collapsed library search is opened through its visible button before filling',async()=>{
  const {openLibrarySearch}=require('./gui-library-lifecycle.cjs')
  for(const initiallyOpen of [false,true]){
    let expanded=initiallyOpen;const calls=[]
    const input={waitFor:async({state})=>{assert.equal(state,'visible');assert.equal(expanded,true);calls.push('input-visible')}}
    const button={getAttribute:async n=>{assert.equal(n,'aria-expanded');return String(expanded)},click:async()=>{expanded=true;calls.push('click')}}
    const page={locator:selector=>{assert.equal(selector,'.resource-library-page');return {getByRole:(role,{name,exact})=>{assert.equal(name,'搜索资源');assert.equal(exact,true);return role==='button'?button:input}}}}
    assert.equal(await openLibrarySearch(page),input)
    assert.deepEqual(calls,initiallyOpen?['input-visible']:['click','input-visible'])
  }
})
