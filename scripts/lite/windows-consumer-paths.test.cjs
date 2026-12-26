'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const {profile,artifactName,archiveFolder,archiveName}=require('./profiles.cjs')
const {windowsConsumerPathBudget,windowsConsumerRoots}=require('./windows-consumer-paths.cjs')
const p=profile('lite-image'),sha='7a3e1109bd228af6775aa66afe60b1e11d13effa',folder=archiveFolder(p,'windows-x64')
const path163='Free Creation Lite Image/resources/app/node_modules/@aws-sdk/client-bedrock-runtime/node_modules/@smithy/node-http-handler/dist-es/node-http2-connection-manager.js'
const shortened=folder+path163.slice('Free Creation Lite Image'.length)
test('old actual longest path failed nested default Windows extraction; compact wrapper and folder fit representative OneDrive path',()=>{
  const oldRoot='C:\\Users\\Administrator\\Downloads\\portable-lite-image-windows-x64-'+sha+'\\Free-Creation-lite-image-windows-x64-'+sha.slice(0,12)+'\\'
  assert.equal(path163.length,163);assert.ok(oldRoot.length+path163.length>259)
  assert.equal(shortened.length,147)
  const stats=windowsConsumerPathBudget([{path:folder,directory:true},{path:shortened,directory:false}],p,sha)
  assert.equal(stats.maxRelativePath,147);assert.equal(stats.maxFilePath,258)
  assert.equal(stats.scenarios.length,8);assert.ok(stats.scenarios.some(s=>s.name==='business-onedrive-actions-wrapper'))
  assert.equal(archiveName(p,'windows-x64',sha),'FC-Win-Image-7a3e1109bd22');assert.equal(artifactName(p,'windows-x64'),'FC-WI')
})
test('bounded maximum rejects new long file and directory paths',()=>{
  assert.throws(()=>windowsConsumerPathBudget([{path:shortened+'xx',directory:false}],p,sha),/file path too long/)
  assert.throws(()=>windowsConsumerPathBudget([{path:folder+'/'+('a'.repeat(128)),directory:true},{path:folder+'/ok.exe',directory:false}],p,sha),/directory path too long/)
})
test('block traversal, device names, Windows-invalid names and case-insensitive duplicates',()=>{
  for(const bad of ['../evil','wrong/app.exe',folder+'/../evil',folder+'/NUL.txt',folder+'/x:stream',folder+'/foo?bar',folder+'/trailing.',folder+'/trailing ',folder+'//empty',folder+'/a\x01b'])assert.throws(()=>windowsConsumerPathBudget([{path:bad,directory:false}],p,sha),/Unsafe Windows payload path/)
  assert.throws(()=>windowsConsumerPathBudget([{path:folder+'/Test.js',directory:false},{path:folder+'/test.js',directory:false}],p,sha),/Duplicate Windows payload path/)
  assert.throws(()=>windowsConsumerPathBudget([{path:folder,directory:true}],p,sha),/No regular/)
})
test('all supported consumer roots remain distinct and include both extract and artifact routes',()=>{for(const product of ['lite-image','lite-media']){const roots=windowsConsumerRoots(profile(product),sha);assert.equal(new Set(roots.map(x=>x[1])).size,8);assert.ok(roots.every(x=>x[1].length>=60&&x[1].length<=110))}})
