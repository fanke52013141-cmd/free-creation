'use strict'
// No test-hook/editor mutations. These cases use the normal image card's
// continuation buttons, actual node controls, and the saved workbench file.
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const {assetPath,pngSize,hash}=require('./native-utils.cjs')
const {until}=require('./gateway.cjs')

function wraps(page,type){
  return page.locator('.node-card-wrap').filter({has:page.locator('.node-card[data-node-type="'+type+'"]')})
}
function byId(page,id){
  return page.locator('.node-card-wrap[data-node-id='+JSON.stringify(id)+']')
}
async function idOf(card){
  const id=await card.getAttribute('data-node-id')
  assert.ok(id&&id.startsWith('shape:'),'real visible card missing shape identity')
  return id
}
async function fit(page){
  // Real workbench control. Do not set tldraw camera via test-side evaluation.
  await page.getByRole('button',{name:'定位画布内容',exact:true}).click()
}
async function paidFreeImageTransformsViaGui(page,profile,evidence){
  const source=wraps(page,'image')
  await source.first().waitFor()
  assert.equal(await source.count(),1)
  const sourceId=await idOf(source)
  const videoAction=source.getByRole('button',{name:'创建视频节点并将当前图片作为多参素材',exact:true})
  assert.equal(await videoAction.count(),profile==='lite-media'?1:0,'wrong-edition dead video action on image card')
  await source.getByRole('button',{name:'创建裁剪节点并连接当前图片',exact:true}).click()
  await fit(page)
  const crop=wraps(page,'image-crop')
  await crop.waitFor()
  const cropId=await idOf(crop)
  await crop.locator('.port-dot.in.connected[data-port-id="in-image"]').waitFor({state:'attached'})
  const preview=crop.locator('img[alt="待裁剪图片"]')
  await preview.waitFor()
  await until(()=>preview.evaluate(img=>img.complete&&img.naturalWidth>0&&img.naturalHeight>0),'crop source dimensions loaded')
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  const ratio=crop.getByRole('group',{name:'裁剪比例',exact:true}).getByRole('button',{name:'1:1',exact:true})
  await ratio.click()
  assert.match(await ratio.getAttribute('class'),/\bactive\b/,'crop ratio not selected by real GUI')
  await crop.getByRole('button',{name:'裁剪图片',exact:true}).click()
  await crop.locator('.node-status-success').waitFor({state:'attached',timeout:45000})
  await fit(page)
  await until(async()=>await wraps(page,'image').count()===2,'GUI crop creates a real new image card',45000)
  const imageIds=await wraps(page,'image').evaluateAll(cards=>cards.map(c=>c.dataset.nodeId))
  const croppedIds=imageIds.filter(id=>id!==sourceId)
  assert.equal(croppedIds.length,1,'crop did not create exactly one independent card')
  const croppedId=croppedIds[0],cropped=byId(page,croppedId)
  await cropped.locator('.node-media img').waitFor()
  await until(()=>cropped.locator('.node-media img').evaluate(img=>img.complete&&img.naturalWidth>0&&img.naturalHeight>0),'cropped image preview loads')
  await evidence('08-gui-crop-result')
  await cropped.getByRole('button',{name:'创建图片拆分节点并连接当前图片',exact:true}).click()
  await fit(page)
  const split=wraps(page,'image-split')
  await split.waitFor()
  const splitId=await idOf(split)
  await split.locator('.port-dot.in.connected[data-port-id="in-image"]').waitFor({state:'attached'})
  await split.getByRole('spinbutton',{name:'行数',exact:true}).fill('2')
  await split.getByRole('spinbutton',{name:'列数',exact:true}).fill('2')
  await split.getByRole('spinbutton',{name:'面积',exact:true}).fill('100')
  assert.equal(await split.getByRole('spinbutton',{name:'行数',exact:true}).inputValue(),'2')
  assert.equal(await split.getByRole('spinbutton',{name:'列数',exact:true}).inputValue(),'2')
  assert.equal(await split.getByRole('spinbutton',{name:'面积',exact:true}).inputValue(),'100')
  await split.hover()
  await split.getByRole('button',{name:'运行节点',exact:true}).click()
  // This button is based on the actual latest materialized artifact grid,
  // not simply the selected row/column configuration.
  const locate=split.getByRole('button',{name:'定位本批 4 张',exact:true})
  await split.locator('.node-status-success').waitFor({state:'attached',timeout:45000})
  await locate.waitFor({timeout:45000})
  await locate.click()
  await fit(page)
  await until(async()=>await wraps(page,'image').count()===6,'GUI split creates exactly four new image cards',45000)
  await until(()=>wraps(page,'image').evaluateAll(cards=>cards.length===6&&cards.every(card=>{
    const img=card.querySelector('.node-media img')
    return img?.complete&&img.naturalWidth>0&&img.naturalHeight>0
  })),'all split thumbnails rendered')
  await evidence('09-gui-split-results')
  return {sourceId,cropId,croppedId,splitId}
}
function checkGuiCropSplitProject(root,id,receipt){
  const file=JSON.parse(fs.readFileSync(path.join(root,'projects',id,'project.json'),'utf8'))
  assert.equal(file.meta.id,id)
  const shapes=Object.values(file.tldrawSnapshot?.store??{}).filter(r=>r.typeName==='shape'&&r.type==='node-card')
  const shape=(shapeId,type)=>{
    const record=shapes.find(s=>s.id===shapeId&&s.props.nodeType===type)
    assert.ok(record,'expected persisted GUI node missing: '+type)
    return record
  }
  const source=shape(receipt.sourceId,'image'),crop=shape(receipt.cropId,'image-crop'),
    cropped=shape(receipt.croppedId,'image'),split=shape(receipt.splitId,'image-split')
  const sourceBytes=fs.readFileSync(assetPath(root,id,{path:source.props.mediaPath}))
  const [sw,sh]=pngSize(sourceBytes)
  const croppedBytes=fs.readFileSync(assetPath(root,id,{path:cropped.props.mediaPath}))
  const [cw,ch]=pngSize(croppedBytes)
  assert.notEqual(source.props.mediaId,cropped.props.mediaId,'crop reused source asset identity')
  assert.ok(cw>0&&ch>0&&Math.abs(cw-ch)<=1&&cw*ch<sw*sh,'crop did not produce a smaller square PNG')
  assert.notEqual(hash(sourceBytes),hash(croppedBytes),'crop result has unchanged original image bytes')
  const cfg=JSON.parse(crop.props.config)
  assert.equal(cfg.aspectRatio,'1:1')
  const cropResult=JSON.parse(crop.meta.nodeResult)
  assert.equal(cropResult.results.length,1)
  assert.ok(cropResult.results.some(r=>r.mediaId===cropped.props.mediaId&&r.mediaPath===cropped.props.mediaPath),'crop result does not bind to visible artifact')
  assert.ok(file.edges.some(e=>e.from.nodeId===receipt.sourceId&&e.to.nodeId===receipt.cropId&&e.from.portId==='out-image'&&e.to.portId==='in-image'))
  assert.ok(file.edges.some(e=>e.from.nodeId===receipt.croppedId&&e.to.nodeId===receipt.splitId&&e.from.portId==='out-image'&&e.to.portId==='in-image'))
  const splitCfg=JSON.parse(split.props.config)
  assert.deepEqual([splitCfg.rows,splitCfg.columns,splitCfg.scalePercent],[2,2,100])
  const tiles=JSON.parse(split.meta.nodeResult).results
  assert.equal(tiles.length,4)
  assert.equal(new Set(tiles.map(t=>t.mediaId)).size,4)
  assert.ok(tiles.every(t=>t.mediaId!==source.props.mediaId&&t.mediaId!==cropped.props.mediaId),'split reused source/crop asset')
  const pixels=tiles.reduce((sum,t)=>{
    assert.ok(shapes.some(s=>s.props.nodeType==='image'&&s.props.mediaId===t.mediaId&&s.props.mediaPath===t.mediaPath),'split result has no corresponding image card')
    const [w,h]=pngSize(fs.readFileSync(assetPath(root,id,{path:t.mediaPath})))
    assert.ok(w>0&&h>0)
    return sum+w*h
  },0)
  assert.equal(pixels,cw*ch,'the four full-area split tiles do not cover the crop pixels')
  return {realGuiCrop:true,realGuiSplit:true,sourcePixels:[sw,sh],cropPixels:[cw,ch],tileCount:4,tilePixels:pixels,independentAssets:true,connectedFromImageActions:true,screenshots:['08-gui-crop-result.png','09-gui-split-results.png']}
}
module.exports={paidFreeImageTransformsViaGui,checkGuiCropSplitProject}
