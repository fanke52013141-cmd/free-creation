'use strict'
const fs=require('node:fs'), {join,basename}=require('node:path'), {execFileSync}=require('node:child_process')
const {profile,archiveName}=require('./profiles.cjs'), {fileDigest,checkReceipt}=require('./archive.cjs')
const {windowsConsumerRoots,WINDOWS_FILE_PATH_LIMIT,WINDOWS_DIRECTORY_PATH_LIMIT}=require('./windows-consumer-paths.cjs')

function assertWindowsConsumerReceipt(r,p,sha){
  const v=r.windowsConsumerExtraction,b=v?.pathBudget
  const integer=(n,min=1)=>Number.isSafeInteger(n)&&n>=min
  const roots=windowsConsumerRoots(p,sha)
  if(v?.powerShellBuiltIn!==true||v.explorerBuiltIn!==true||v.nativeLaunchSource!=='explorer'||
     !integer(v.files)||!integer(v.directories,0)||!integer(v.bytes)||v.bytes!==r.extractedBytes||
     !/^[0-9a-f]{64}$/.test(v.treeSha256||'')||
     !integer(v.testedPathPrefixChars?.powerShell,100)||!integer(v.testedPathPrefixChars?.explorer,100)||
     !b||b.files!==v.files||b.directories!==v.directories+1||!integer(b.maxRelativePath)||
     !integer(b.maxFilePath)||b.maxFilePath>WINDOWS_FILE_PATH_LIMIT||
     !integer(b.maxDirectoryPath)||b.maxDirectoryPath>WINDOWS_DIRECTORY_PATH_LIMIT||
     !Array.isArray(b.scenarios)||b.scenarios.length!==roots.length||
     new Set(b.scenarios.map(x=>x?.name)).size!==roots.length||
     roots.some(([name,root])=>{const row=b.scenarios.find(x=>x?.name===name);return !row||row.prefixCodeUnits!==root.length+1||!integer(row.maxFilePath)||!integer(row.maxDirectoryPath)||row.maxFilePath>WINDOWS_FILE_PATH_LIMIT||row.maxDirectoryPath>WINDOWS_DIRECTORY_PATH_LIMIT})||
     b.maxFilePath!==Math.max(...b.scenarios.map(x=>x.maxFilePath))||b.maxDirectoryPath!==Math.max(...b.scenarios.map(x=>x.maxDirectoryPath)))throw Error('Invalid Windows built-in extraction receipt: '+r.filename)
}


async function prepareDraftRelease(dir='lite-delivery',env=process.env){
  if(!env.GITHUB_REF?.startsWith('refs/heads/lite/portable-') || env.GITHUB_EVENT_NAME!=='push') throw Error('Restricted draft branch only')
  const sha=env.GITHUB_SHA
  if(typeof sha!=='string'||!(/^[0-9a-f]{40}$/).test(sha)) throw Error('Invalid source revision')
  const tag='lite-portable-'+sha.slice(0,12)
  const expected=[], archives=[], lines=['内测便携包（非公开草稿），来源提交：'+sha,'','| 版本 | 平台 | 下载文件 | ZIP 字节 | SHA256 |','| --- | --- | --- | ---: | --- |']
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
    // Downloaded separately from the same workflow run, never trust just the
    // 'passed' flag carried beside the ZIP. Re-check its original native proof.
    const raw=join(env.LITE_QA_RECEIPTS_DIR||'lite-raw-qa','qa-'+id+'-'+platform+'-'+sha,'summary.json')
    if(!fs.lstatSync(raw).isFile() || r.acceptanceReceiptSHA256!==await fileDigest(raw))throw Error('Native receipt hash mismatch: '+name)
    const proof=JSON.parse(fs.readFileSync(raw,'utf8'))
    if(proof.sourceSha!==sha)throw Error('Native receipt belongs to another source revision: '+name)
    checkReceipt(proof,profile(id),platform==='windows-x64'?'win32':'darwin',platform==='windows-x64'?'x64':'arm64')
    if(platform==='windows-x64')assertWindowsConsumerReceipt(r,profile(id),sha)
    else {
      const v=r.macConsumerExtraction
      if(v?.nativeLaunchSource!=='ditto'||!Number.isSafeInteger(v.files)||v.files<1||
         !Number.isSafeInteger(v.links)||v.links<1||!Number.isSafeInteger(v.directories)||v.directories<1||
         !Number.isSafeInteger(v.bytes)||v.bytes<=0||v.bytes!==r.extractedBytes||
         !/^[0-9a-f]{64}$/.test(v.treeSha256||''))throw Error('Invalid macOS bundle extraction receipt: '+r.filename)
    }
    expected.push(zip,checksum,metadata); archives.push(zip)
    lines.push('| '+id+' | '+platform+' | '+name+'.zip | '+r.archiveBytes+' | `'+r.sha256+'` |')
  }
  const received=fs.readdirSync(dir)
  if(received.length!==expected.length||expected.some(f=>!received.includes(basename(f)))) throw Error('Unexpected or duplicate candidate attachments')
  lines.push('','下载区仅提供四个 ZIP；每包 SHA256 已在上表列出，原始验收收据及 .sha256 继续保留在同提交的 Actions artifacts。')
  lines.push('','Windows：只下载本页对应 FC-Win-Image-…zip 或 FC-Win-Media-…zip（均为 x64），不要下载 Actions 的外层压缩包。在文件资源管理器右键选择「全部解压缩」，等待完整解压，再打开 FC-Image 或 FC-Media 文件夹双击同名 Free Creation Lite Image.exe 或 Free Creation Lite Media.exe。不要在压缩包预览中双击 exe、也不要只复制 exe。Mac（Apple 芯片）：解压后打开同名目录内的 Free Creation Lite Image.app 或 Free Creation Lite Media.app，可将整个 .app 拖到“应用程序”。无需单独安装运行库。')
  lines.push('','Windows 两个包通过系统内置 PowerShell/资源管理器分别完整解压和逐文件校验，并从资源管理器解包目录启动验收；Mac 包经系统 ditto 解压，核对全部文件内容、软链接和可执行权限后启动验收。不代表所有付费供应商实单测试。Windows 未签名，macOS 为 ad hoc 签名、未经公证；不适用于 Intel Mac/iOS。不得据此认定具备公开商业分发授权。')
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
