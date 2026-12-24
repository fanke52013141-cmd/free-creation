'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),zlib=require('node:zlib')
const {checkGuiCropSplitProject}=require('./gui-image-transforms.cjs')
function chunk(type,bytes){
  const data=Buffer.concat([Buffer.from(type),bytes])
  let crc=0xffffffff
  for(const value of data){
    crc^=value
    for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0)
  }
  const header=Buffer.alloc(4),footer=Buffer.alloc(4)
  header.writeUInt32BE(bytes.length);footer.writeUInt32BE((crc^0xffffffff)>>>0)
  return Buffer.concat([header,data,footer])
}
function png(w,h){
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(w,0);ihdr.writeUInt32BE(h,4);ihdr[8]=8;ihdr[9]=2
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',ihdr),chunk('IDAT',zlib.deflateSync(Buffer.alloc((w*3+1)*h))),chunk('IEND',Buffer.alloc(0))])
}
test('persisted crop/grid receipt requires actual distinct files, graph bindings, four visible output cards and exact pixels',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'fc-lite-gui-transforms-')),id='qa'
  try{
    const folder=path.join(root,'projects',id),mediaFolder=path.join(folder,'media')
    fs.mkdirSync(mediaFolder,{recursive:true})
    const receipt={sourceId:'shape:source',cropId:'shape:crop',croppedId:'shape:cropped',splitId:'shape:split'}
    const makeMedia=(mediaId,w,h)=>{
      const mediaPath='projects/'+id+'/media/'+mediaId+'.png'
      fs.writeFileSync(path.join(root,mediaPath),png(w,h))
      return {mediaId,mediaPath}
    }
    const source=makeMedia('source',4,6),cropped=makeMedia('cropped',4,4),tiles=[1,2,3,4].map(n=>makeMedia('tile'+n,2,2))
    const card=(shapeId,nodeType,props={},meta={})=>({id:shapeId,typeName:'shape',type:'node-card',props:{nodeType,...props},meta})
    const shapeRecords=[
      card(receipt.sourceId,'image',source),
      card(receipt.cropId,'image-crop',{config:JSON.stringify({aspectRatio:'1:1'})},{nodeResult:JSON.stringify({results:[cropped]})}),
      card(receipt.croppedId,'image',cropped),
      card(receipt.splitId,'image-split',{config:JSON.stringify({rows:2,columns:2,scalePercent:100})},{nodeResult:JSON.stringify({results:tiles})}),
      ...tiles.map((tile,n)=>card('shape:tile'+n,'image',tile))
    ]
    const edge=(from,to)=>({from:{nodeId:from,portId:'out-image'},to:{nodeId:to,portId:'in-image'}})
    const data={meta:{id},edges:[edge(receipt.sourceId,receipt.cropId),edge(receipt.croppedId,receipt.splitId)],tldrawSnapshot:{store:Object.fromEntries(shapeRecords.map(x=>[x.id,x]))}}
    const write=()=>fs.writeFileSync(path.join(folder,'project.json'),JSON.stringify(data))
    write()
    assert.deepEqual(checkGuiCropSplitProject(root,id,receipt).cropPixels,[4,4])
    assert.equal(checkGuiCropSplitProject(root,id,receipt).tileCount,4)
    const missing=data.edges.pop();write()
    assert.throws(()=>checkGuiCropSplitProject(root,id,receipt),/assert.ok/)
    data.edges.push(missing)
    const split=shapeRecords[3]
    split.meta.nodeResult=JSON.stringify({results:[tiles[0],tiles[0],tiles[2],tiles[3]]});write()
    assert.throws(()=>checkGuiCropSplitProject(root,id,receipt),/4/)
    split.meta.nodeResult=JSON.stringify({results:tiles})
    delete data.tldrawSnapshot.store['shape:tile0'];write()
    assert.throws(()=>checkGuiCropSplitProject(root,id,receipt),/no corresponding image card/)
    data.tldrawSnapshot.store['shape:tile0']=shapeRecords[4];write()
    fs.writeFileSync(path.join(root,tiles[0].mediaPath),png(1,2))
    assert.throws(()=>checkGuiCropSplitProject(root,id,receipt),/do not cover/)
    fs.writeFileSync(path.join(root,tiles[0].mediaPath),png(2,2))
    assert.equal(checkGuiCropSplitProject(root,id,receipt).tilePixels,16)
  }finally{fs.rmSync(root,{recursive:true,force:true})}
})
