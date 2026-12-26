'use strict'
const fs=require('node:fs'), {join,basename}=require('node:path'), {execFileSync}=require('node:child_process')
const {profile,archiveName}=require('./profiles.cjs'), {fileDigest}=require('./archive.cjs')

async function prepareDraftRelease(dir='lite-delivery',env=process.env){
  if(!env.GITHUB_REF?.startsWith('refs/heads/lite/portable-') || env.GITHUB_EVENT_NAME!=='push') throw Error('Restricted draft branch only')
  const sha=env.GITHUB_SHA
  if(typeof sha!=='string'||!(/^[0-9a-f]{40}$/).test(sha)) throw Error('Invalid source revision')
  const tag='lite-portable-'+sha.slice(0,12)
  const expected=[], archives=[], lines=['内测便携包（非公开草稿），来源提交：'+sha,'','| 版本 | 平台 | ZIP 字节 | SHA256 |','| --- | --- | ---: | --- |']
  for(const id of ['lite-image','lite-media']) for(const platform of ['windows-x64','macos-arm64']){
    const name=archiveName(profile(id),platform,sha), zip=join(dir,name+'.zip'), metadata=join(dir,name+'.json'), checksum=zip+'.sha256'
    // The JSON and SHA256 remain required validation inputs, archived in Actions,
    // even though only the actual ZIP is an owner-facing Release attachment.
    for(const f of [zip,checksum,metadata]) {
      if(!fs.lstatSync(f).isFile()) throw Error('Non-regular artifact: '+basename(f))
    }
    const r=JSON.parse(fs.readFileSync(metadata,'utf8')), actual=await fileDigest(zip)
    if(r.sourceSha!==sha || r.profile!==id || r.target!==platform || r.filename!==name+'.zip' || r.nativeExtractedAcceptance!=='passed' ||
       r.sha256!==actual || r.archiveBytes!==fs.statSync(zip).size || fs.readFileSync(checksum,'utf8').trim()!==actual+'  '+name+'.zip') throw Error('Invalid artifact: '+name)
    expected.push(zip,checksum,metadata); archives.push(zip)
    lines.push('| '+id+' | '+platform+' | '+r.archiveBytes+' | `'+r.sha256+'` |')
  }
  const received=fs.readdirSync(dir)
  if(received.length!==expected.length||expected.some(f=>!received.includes(basename(f)))) throw Error('Unexpected or duplicate candidate attachments')
  lines.push('','下载区仅提供四个 ZIP；每包 SHA256 已在上表列出，原始验收收据及 .sha256 继续保留在同提交的 Actions artifacts。')
  lines.push('','Windows：解压后双击对应完整文件夹内的 Free Creation Lite Image.exe 或 Free Creation Lite Media.exe。Mac（Apple 芯片）：解压后打开同名目录内的 Free Creation Lite Image.app 或 Free Creation Lite Media.app，可将整个 .app 拖到“应用程序”。无需单独安装运行库。')
  lines.push('','各包已从 ZIP 解包后在目标系统运行内测；不代表所有付费供应商实单测试。Windows 未签名，macOS 为 ad hoc 签名、未经公证；不适用于 Intel Mac/iOS。不得据此认定具备公开商业分发授权。')
  const notes=join(dir,'release-notes.md');fs.writeFileSync(notes,lines.join('\n')+'\n',{flag:'wx'})
  // Never overwrite a published tag or replace an existing asset.
  return ['release','create',tag,'--draft','--target',sha,'--title','Free Creation Lite · '+sha.slice(0,12),'--notes-file',notes,...archives]
}
async function main(){
  const args=await prepareDraftRelease()
  const retention=require('./release-retention.cjs'),env=process.env
  const managed=env.GITHUB_REPOSITORY===retention.REPO && env.GITHUB_REF===retention.REF
  const api=managed?retention.githubApi(env.GITHUB_REPOSITORY,env.GITHUB_REF.slice('refs/heads/'.length)):null
  if(api && api.head()!==env.GITHUB_SHA)throw Error('Branch advanced; no stale draft will be created')
  execFileSync('gh',args,{stdio:'inherit'})
  if(api){
    const data={repo:env.GITHUB_REPOSITORY,ref:env.GITHUB_REF,sha:env.GITHUB_SHA,event:env.GITHUB_EVENT_NAME,expected:retention.expectedFromPrepared(args,env.GITHUB_SHA)}
    const result=retention.pruneVerifiedDrafts(data,api)
    console.log('Lite draft retention: '+JSON.stringify(result))
  }
}
module.exports={prepareDraftRelease}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1})
