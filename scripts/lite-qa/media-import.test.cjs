'use strict'
const test=require('node:test'),assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {importAudioFile}=require('./media.cjs')
test('WAV acceptance uses ordinary file IPC, validates one audio record and exact persisted bytes',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'fc-lite-wav-import-test-'))
  try{
    const fixture=path.resolve(__dirname,'../../test/assets/speech-sample.wav')
    const relative='projects/test-project/media/sample.wav'
    const destination=path.join(root,relative)
    fs.mkdirSync(path.dirname(destination),{recursive:true});fs.copyFileSync(fixture,destination)
    const asset={path:relative,id:'test',kind:'audio',mime:'audio/wav'}
    let result={assets:[asset],errors:[]},calls=0
    const page={evaluate:async(_fn,{name,args})=>{
      calls++
      assert.equal(name,'importMedia')
      assert.deepEqual(args,[{projectId:'test-project',paths:[fixture]}])
      return {ok:true,data:result}
    }}
    assert.deepEqual(await importAudioFile(page,'test-project',root,fixture),asset)
    assert.equal(calls,1)
    result={assets:[],errors:[{reason:'fixture refusal'}]}
    await assert.rejects(importAudioFile(page,'test-project',root,fixture),/reported errors/)
    result={assets:[{...asset,mime:'image/png'}],errors:[]}
    await assert.rejects(importAudioFile(page,'test-project',root,fixture),/audio\/wav/)
    result={assets:[asset],errors:[]};fs.truncateSync(destination,10)
    await assert.rejects(importAudioFile(page,'test-project',root,fixture),/WAV bytes changed/)
  }finally{fs.rmSync(root,{recursive:true,force:true})}
})
