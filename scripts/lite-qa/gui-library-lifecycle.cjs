'use strict'
// Real extracted application: create and update a text resource by visible
// controls, check old/new versions, search, insert into the canvas, and reopen
// from persistent storage after restarting. No provider requests or mocks.
const assert=require('node:assert/strict')
const crypto=require('node:crypto')
const fs=require('node:fs')
const path=require('node:path')
const {api}=require('./native-utils.cjs')
const {until}=require('./gateway.cjs')

const library=page=>page.locator('.resource-library-page')
const detail=page=>page.getByRole('dialog',{name:'资源详情',exact:true})
const card=(page,title)=>library(page).locator('.library-resource-card').filter({has:page.getByText(title,{exact:true})})
const preview=page=>detail(page).locator('.library-preview-text')
const version=(page,n)=>detail(page).getByRole('group',{name:'资源版本历史'}).getByRole('button').filter({has:page.getByText(n+'.0',{exact:true})})
async function enter(page,home){
  await home(page)
  await page.getByRole('button',{name:'资源库',exact:true}).click()
  await library(page).waitFor()
}
async function leave(page){
  if(await detail(page).isVisible())await detail(page).getByRole('button',{name:'关闭详情',exact:true}).click()
  await library(page).getByRole('button',{name:'返回项目列表',exact:true}).click()
  await page.locator('.project-home').waitFor()
}
async function openLibrarySearch(page){
  const scope=library(page), toggle=scope.getByRole('button',{name:'搜索资源',exact:true})
  if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click()
  const input=scope.getByRole('textbox',{name:'搜索资源',exact:true})
  await input.waitFor({state:'visible'})
  return input
}
async function checkVersions(page,receipt){
  await preview(page).filter({hasText:receipt.v2}).waitFor()
  assert.equal(await preview(page).innerText(),receipt.v2)
  assert.equal(await version(page,2).getAttribute('aria-pressed'),'true')
  await version(page,1).click()
  await preview(page).filter({hasText:receipt.v1}).waitFor()
  assert.equal(await preview(page).innerText(),receipt.v1)
  assert.equal(await version(page,1).getAttribute('aria-pressed'),'true')
  await version(page,2).click()
  await preview(page).filter({hasText:receipt.v2}).waitFor()
  assert.equal(await preview(page).innerText(),receipt.v2)
}
async function createAndReviseResource(page,receipt,evidence){
  await library(page).getByRole('button',{name:'新建资源',exact:true}).click()
  const form=page.getByRole('dialog',{name:'新建资源',exact:true})
  await form.getByRole('button',{name:'保存资源',exact:true}).click()
  await form.getByRole('alert').filter({hasText:'请填写资源名称'}).waitFor()
  await form.getByLabel('资源名称',{exact:true}).fill(receipt.title)
  await form.getByRole('button',{name:'添加文本',exact:true}).click()
  await form.locator('.library-component-text').fill(receipt.v1)
  await form.getByRole('button',{name:'保存资源',exact:true}).click()
  await form.waitFor({state:'hidden'})
  await preview(page).filter({hasText:receipt.v1}).waitFor()
  assert.equal(await version(page,1).getAttribute('aria-pressed'),'true')
  await detail(page).getByRole('button',{name:'编辑资源',exact:true}).click()
  const edit=page.getByRole('dialog',{name:'编辑资源',exact:true})
  assert.equal(await edit.locator('.library-component-text').inputValue(),receipt.v1)
  await edit.locator('.library-component-text').fill(receipt.v2)
  await edit.getByPlaceholder('例如：补充侧面参考图并调整人物描述').fill('QA revision')
  await edit.getByRole('button',{name:'保存为新版本',exact:true}).click()
  await edit.waitFor({state:'hidden'})
  await checkVersions(page,receipt)
  await evidence('28-library-versions')
  await detail(page).getByRole('button',{name:'关闭详情',exact:true}).click()
  const search=await openLibrarySearch(page)
  await search.fill(receipt.title+'-absent')
  await library(page).getByRole('heading',{name:'没有匹配的资源',exact:true}).waitFor()
  assert.equal(await library(page).locator('.library-resource-card').count(),0)
  await search.fill(receipt.title)
  await card(page,receipt.title).waitFor()
  assert.equal(await library(page).locator('.library-resource-card').count(),1)
  await card(page,receipt.title).hover()
  await library(page).getByRole('button',{name:'收藏：'+receipt.title,exact:true}).click()
  await library(page).getByRole('button',{name:'取消收藏：'+receipt.title,exact:true}).waitFor()
  await library(page).getByRole('checkbox',{name:'仅看收藏',exact:true}).check()
  await card(page,receipt.title).waitFor()
  assert.equal(await library(page).locator('.library-resource-card').count(),1)
  assert.equal((await api(page,'searchLibrary',{query:receipt.title,favoriteOnly:true,limit:2})).items[0]?.title,receipt.title)
}
function verifyLibraryProject(root,id,receipt){
  const file=JSON.parse(fs.readFileSync(path.join(root,'projects',id,'project.json'),'utf8'))
  assert.equal(file.meta.id,id)
  const rows=Object.values(file.tldrawSnapshot.store).filter(x=>x.typeName==='shape'&&x.type==='node-card')
  assert.equal(rows.length,1,'resource reuse must create exactly one node')
  assert.equal(rows[0].props.nodeType,'text')
  assert.equal(rows[0].props.text,receipt.v2,'latest revision body must actually be transferred')
  return rows[0].id
}
function node(page,receipt){return page.locator('.node-card[data-node-type="text"]').filter({hasText:receipt.v2})}
async function insertLibraryResourceViaGui(page,receipt){
  console.log('[native QA] library: open canvas asset management and select its resource tab')
  // The resource tab belongs to the side panel, not the canvas itself. A freshly
  // created project has no side panel mounted (as the native failure screenshots prove).
  await page.getByRole('button',{name:'打开资产管理',exact:true}).click()
  const panel=page.locator('.assets-panel')
  await panel.waitFor({state:'visible'})
  await panel.getByRole('button',{name:'资源库',exact:true}).click()
  const picker=panel.locator('.library-picker')
  await picker.waitFor({state:'visible'})
  await picker.getByPlaceholder('搜索资源库').fill(receipt.title)
  await picker.getByRole('button',{name:'加入资源「'+receipt.title+'」',exact:true}).press('Enter')
  await node(page,receipt).waitFor()
  await page.getByRole('button',{name:'关闭面板',exact:true}).click()
  await panel.waitFor({state:'hidden'})
}
async function guiLibraryLifecycle({page,home,extent,dataRoot,evidence}){
  const suffix=crypto.randomUUID().slice(0,8)
  const receipt={title:'QA resource '+suffix,v1:'QA library initial '+suffix,v2:'QA library revised '+suffix,projectName:'QA resource project '+suffix}
  await enter(page,home)
  await createAndReviseResource(page,receipt,evidence)
  const result=await api(page,'searchLibrary',{query:receipt.title,limit:10})
  assert.equal(result.items.length,1);assert.equal(result.items[0].revisionNumber,2);receipt.resourceId=result.items[0].id
  await leave(page)
  await page.getByRole('button',{name:'新建项目',exact:true}).click()
  await page.getByPlaceholder('给这个项目起个名字').fill(receipt.projectName)
  await page.getByRole('button',{name:'创建项目',exact:true}).click()
  receipt.projectId=await extent()
  await insertLibraryResourceViaGui(page,receipt)
  await evidence('29-library-reused-latest')
  await home(page)
  receipt.nodeId=verifyLibraryProject(dataRoot,receipt.projectId,receipt)
  return receipt
}
async function verifyLibraryReopened({page,home,open,dataRoot,evidence},receipt){
  await enter(page,home)
  await library(page).getByRole('button',{name:'我的收藏',exact:true}).click()
  const search=await openLibrarySearch(page)
  await search.fill(receipt.title)
  await card(page,receipt.title).hover()
  assert.equal(await library(page).getByRole('button',{name:'取消收藏：'+receipt.title,exact:true}).getAttribute('aria-pressed'),'true')
  await card(page,receipt.title).click()
  await checkVersions(page,receipt)
  const resource=await api(page,'getLibraryResource',{resourceId:receipt.resourceId})
  assert.equal(resource.isFavorite,true)
  assert.equal(resource.revisions.length,2)
  assert.equal(resource.selectedRevisionNumber,2)
  const remove=detail(page).getByRole('button',{name:'删除资源',exact:true})
  await remove.click()
  const confirm=page.getByRole('dialog',{name:'删除资源「'+receipt.title+'」？',exact:true})
  await confirm.getByRole('button',{name:'取消',exact:true}).click()
  await confirm.waitFor({state:'hidden'})
  await preview(page).filter({hasText:receipt.v2}).waitFor()
  await evidence('30-library-after-restart')
  await detail(page).getByRole('button',{name:'关闭详情',exact:true}).click()
  await card(page,receipt.title).hover()
  await library(page).getByRole('button',{name:'取消收藏：'+receipt.title,exact:true}).click()
  await library(page).getByRole('heading',{name:'没有匹配的资源',exact:true}).waitFor()
  assert.equal((await api(page,'searchLibrary',{query:receipt.title,favoriteOnly:true,limit:2})).items.length,0)
  assert.equal((await api(page,'getLibraryResource',{resourceId:receipt.resourceId})).revisions.length,2)
  await leave(page)
  assert.equal(await open(receipt.projectName,receipt.projectId),receipt.projectId)
  await node(page,receipt).waitFor()
  await home(page)
  assert.equal(verifyLibraryProject(dataRoot,receipt.projectId,receipt),receipt.nodeId)
  return {revisions:2,favoritePersisted:true,unfavoriteFiltered:true,searchResult:true,latestBodyReused:true,deleteCancelled:true,reopened:true}
}
module.exports={openLibrarySearch,guiLibraryLifecycle,verifyLibraryReopened,createAndReviseResource,verifyLibraryProject,insertLibraryResourceViaGui}
