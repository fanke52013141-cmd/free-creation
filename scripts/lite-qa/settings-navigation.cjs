'use strict'
// Native GUI only. The integrated model editor belongs to the selected provider;
// never use IPC writes to manufacture a connection or validation receipt.
const assert=require('node:assert/strict')
function providerButton(modal,name){return modal.locator('.gw-provider-list button.gw-item').filter({has:modal.page().getByText(name,{exact:true})})}
async function settings(page){
  await page.getByRole('button',{name:'模型设置',exact:true}).click()
  const modal=page.getByRole('dialog',{name:'模型供应商',exact:true})
  await modal.waitFor()
  return modal
}
function label(scope,name){return scope.locator('label').filter({has:scope.page().getByText(name,{exact:true})}).locator('.app-select-trigger')}
function modelRow(page,catalog,id){return catalog.locator('article.gw-provider-model').filter({has:page.locator('.gw-model-row span[title='+JSON.stringify(id)+']')})}
async function choose(page,trigger,name){
  await trigger.click()
  const menu=page.locator('.app-select-content');await menu.waitFor()
  await menu.getByRole('option',{name,exact:true}).click()
  await menu.waitFor({state:'hidden'})
}
async function newProvider(page,modal,{template,name,baseURL,apiKey,models}){
  assert.ok(models?.length && template && name)
  await modal.getByRole('button',{name:'新建',exact:true}).click()
  const byDesc=modal.getByRole('button',{name:template})
  const byText=modal.locator('button.gw-spec-btn').filter({hasText:template})
  // Template buttons expose longer descriptions to accessibility APIs; either
  // match the given description or the exact intended visible template.
  const selection=byDesc.or(byText)
  await selection.waitFor()
  assert.equal(await selection.count(),1,'template selector is ambiguous')
  await selection.click()
  await modal.getByLabel('名称',{exact:true}).fill(name)
  await modal.getByLabel('Base URL',{exact:true}).fill(baseURL)
  await modal.getByLabel('API Key',{exact:true}).fill(apiKey)
  const rows=modal.locator('.gw-model-row')
  const defaults=await rows.count()
  for(let i=0;i<defaults;i++)await rows.first().getByRole('button',{name:/^删除模型 /u}).click()
  assert.equal(await rows.count(),0)
  for(const [i,model] of models.entries()){
    await modal.getByRole('button',{name:'添加',exact:true}).click()
    await modal.getByLabel('模型 ID（第 '+(i+1)+' 行）',{exact:true}).fill(model.id)
    if(model.displayName)await modal.getByLabel('模型显示名（第 '+(i+1)+' 行）',{exact:true}).fill(model.displayName)
    const type=modal.locator('.app-select-trigger[aria-label='+JSON.stringify('模型类别（第 '+(i+1)+' 行）')+']')
    if(await type.innerText()!==model.category)await choose(page,type,model.category)
    assert.equal(await type.innerText(),model.category)
  }
  await modal.getByRole('button',{name:'保存',exact:true}).click()
  const saved=providerButton(modal,name);await saved.waitFor()
  return saved
}
async function openCatalog(page,modal,name){
  const saved=providerButton(modal,name);await saved.waitFor();await saved.click()
  const catalog=modal.locator('main.gw-provider-catalog')
  const enter=modal.getByRole('button',{name:'模型能力与验证',exact:true})
  await catalog.or(enter).first().waitFor()
  if(await enter.isVisible())await enter.click()
  await catalog.waitFor()
  const selected=catalog.getByLabel('名称',{exact:true})
  await selected.waitFor()
  assert.equal(await selected.inputValue(),name,'selected catalog must be for this saved provider')
  return catalog
}
module.exports={settings,providerButton,modelRow,label,openCatalog,newProvider,choose}
