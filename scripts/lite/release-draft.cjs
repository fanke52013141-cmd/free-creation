'use strict'
const fs=require('node:fs'), {join}=require('node:path'), {execFileSync}=require('node:child_process')
const {profile,archiveName}=require('./profiles.cjs'), {fileDigest}=require('./archive.cjs')
async function main(){
  const sha=process.env.GITHUB_SHA, tag='lite-portable-'+sha.slice(0,12), dir='lite-delivery'
  if(!process.env.GITHUB_REF?.startsWith('refs/heads/lite/portable-') || process.env.GITHUB_EVENT_NAME!=='push') throw Error('Restricted draft branch only')
  const expected=[], lines=['内测便携包（非公开草稿），来源提交：'+sha,'','| 版本 | 平台 | ZIP 字节 | SHA256 |','| --- | --- | ---: | --- |']
  for(const id of ['lite-image','lite-media']) for(const platform of ['windows-x64','macos-arm64']){
    const name=archiveName(profile(id),platform,sha), zip=join(dir,name+'.zip'), metadata=join(dir,name+'.json'), checksum=zip+'.sha256'
    const r=JSON.parse(fs.readFileSync(metadata,'utf8')), actual=await fileDigest(zip)
    if(r.sourceSha!==sha || r.profile!==id || r.target!==platform || r.filename!==name+'.zip' || r.nativeExtractedAcceptance!=='passed' ||
       r.sha256!==actual || r.archiveBytes!==fs.statSync(zip).size || fs.readFileSync(checksum,'utf8').trim()!==actual+'  '+name+'.zip') throw Error('Invalid artifact: '+name)
    expected.push(zip,checksum,metadata); lines.push('| '+id+' | '+platform+' | '+r.archiveBytes+' | `'+r.sha256+'` |')
  }
  if(fs.readdirSync(dir).length!==expected.length) throw Error('Unexpected or duplicate candidate attachments')
  lines.push('','各包已从 ZIP 解包后在目标系统运行内测；不代表所有付费供应商实单测试。Windows 未签名，macOS 为 ad hoc 签名、未经公证；不适用于 Intel Mac/iOS。不得据此认定具备公开商业分发授权。')
  const notes=join(dir,'release-notes.md');fs.writeFileSync(notes,lines.join('\n')+'\n')
  const gh=(args)=>execFileSync('gh',args,{stdio:'inherit'})
  // Never overwrite a published tag or replace an existing asset.
  gh(['release','create',tag,'--draft','--target',sha,'--title','Free Creation Lite · '+sha.slice(0,12),'--notes-file',notes,...expected])
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1})
