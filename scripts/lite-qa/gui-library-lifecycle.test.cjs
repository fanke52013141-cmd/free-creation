'use strict'
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path')
const {verifyLibraryProject}=require('./gui-library-lifecycle.cjs')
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
