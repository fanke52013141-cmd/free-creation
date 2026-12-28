'use strict'
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
const { createHash } = require('node:crypto'), { execFileSync } = require('node:child_process')
const {profile,platform,archiveName,archiveFolder,artifactName,findUnpacked,resources}=require('./profiles.cjs')
const {treeManifest,verifyWindowsConsumerZip}=require('./windows-extraction.cjs')
const {macTree,verifyMacTree}=require('./mac-extraction.cjs')
const {windowsConsumerPathBudget}=require('./windows-consumer-paths.cjs')
const {audit,walk}=require('./packed-audit.cjs')
const {join,basename}=path
const exec=(f,args,options={})=>execFileSync(f,args,{stdio:'inherit',...options})
async function fileDigest(file) {
  const h=createHash('sha256')
  for await (const bytes of fs.createReadStream(file)) h.update(bytes)
  return h.digest('hex')
}
function checkReceipt(s,p,os=process.platform,arch=process.arch) {
  const expected=['native-environment','cold-process-1','cold-process-2','cold-process-3','fresh-home-resource-library-model-settings','create-project-and-exclusive-palette',
    'canvas-connect-run-and-readback','real-image-import-crop-split','capture-find-and-reuse-library-asset-in-another-project','gui-library-create-revise-reuse','local-provider-pi-queue-and-image-wires','save-duplicate-independent-project',
    'create-every-allowed-node-and-read-from-disk','gui-file-import-reuse-reopen','gui-website-ai-process-and-chat','gui-chat-vision-recovery','gui-image-edit',p.media?'offline-video-frame-clip-audio-vad-timeline':'image-edition-has-no-media-runtime','gui-toapis-image-models',...(p.media?['gui-local-media-transforms-and-timeline','gui-video-and-speech-generation']:[])]
  if(s?.status!=='passed'||s.profile!==p.id||s.platform!==os||s.arch!==arch||!Array.isArray(s.checks)||
    s.checks.length!==expected.length||s.checks.some(c=>c.status!=='passed')||new Set(s.checks.map(c=>c.name)).size!==s.checks.length||expected.some(n=>!s.checks.some(c=>c.name===n))) throw Error('Invalid native QA receipt')
  // Named stages alone are not enough: an older receipt for the same stage
  // did not exercise two independent windows or the integrated model settings.
  const prove=(name,fields,counts,subkey)=>{
    const record=s.checks.find(c=>c.name===name).details
    const details=subkey?record?.[subkey]:record
    const matches=(actual,expected)=>actual&&Object.entries(expected).every(([k,v])=>actual[k]===v)
    if(!matches(details,fields)||(counts&&!matches(details.wire,counts)))throw Error('Missing native GUI proof: '+name)
  }
  prove('gui-chat-vision-recovery',{
    twoFloatingWindowsIsolated:true,floatingDraftAndTitleRestored:true,projectSwitchClearsFloatingChats:true,decodedCompactImageThumbnails:2,floatingNavigationRequests:0,
    blockedImageDraftPreserved:true,blockedRequests:0,verifiedImageInRequestMatchesFile:true,newTextSessionIsolated:true,retryReviewRequired:true,declinedRetryRequests:0,failedTurnRecoveredWithoutDuplicate:true
  },{textVerified:1,visionTextVerified:1,visionVerified:1,visionSent:1,freshText:1,failedText:1,retriedText:1,invalid:0})
  prove('gui-library-create-revise-reuse',{newResource:true,invalidInputRejected:true,revisionHistory:2,latestRevisionReused:true})
  prove('cold-process-3',{favoritePersisted:true,unfavoriteFiltered:true,reopened:true},undefined,'libraryReopened')
  prove('gui-website-ai-process-and-chat',{actualGuiAiProcess:true,actualGuiDialogue:true,chatTurns:2,reopened:true,persistedResults:true},{validation:1,process:1,chat:2,invalidWire:0,unexpected:0,badAuth:0})
}
async function main() {
  const p=profile(), target=platform(), sha=String(process.env.GITHUB_SHA || execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'})).trim()
  const head=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
  if (head!==sha) throw Error('Checkout differs from the requested revision')
  const name=archiveName(p,target,sha), folderName=archiveFolder(p,target)
  const stage=fs.mkdtempSync(join(process.env.RUNNER_TEMP||os.tmpdir(),'FC-copy-')), folder=join(stage,folderName)
  const app=findUnpacked('dist-lite/'+p.id,p), delivery=path.resolve('lite-delivery'), zipped=join(delivery,name+'.zip')
  fs.mkdirSync(folder); fs.mkdirSync(delivery,{recursive:true})
  if(fs.existsSync(zipped)) throw Error('Previous archive exists; start with a fresh job')
  try {
    if(process.platform==='win32') {
      // Copy all Electron companions; no user profile or old build outputs are sourced.
      fs.cpSync(app,folder,{recursive:true})
    } else {
      exec('ditto',[app,join(folder,p.product+'.app')])
      exec('codesign',['--verify','--deep','--strict',join(folder,p.product+'.app')])
    }
    fs.copyFileSync('scripts/lite/README-使用说明.txt',join(folder,'README-使用说明.txt'))
    fs.writeFileSync(join(folder,'SOURCE.txt'),[p.id,target,sha,'Internal test build. Not signed for public distribution.',''].join('\n'))
    let clean, windowsConsumerExtraction,macConsumerExtraction
    if(process.platform==='win32') {
      const expected=treeManifest(folder)
      const pathBudget=windowsConsumerPathBudget([{path:folderName,directory:true},...expected.entries.map(e=>({path:folderName+'/'+e.path,directory:e.directory}))],p,sha)
      console.log('[native QA] Windows consumer safe-path budget '+JSON.stringify(pathBudget))
      exec('7z',['a','-tzip','-mx=5',zipped,folderName],{cwd:stage})
      const nativeConsumer=verifyWindowsConsumerZip({stage,zipped,folderName,outerName:artifactName(p,target),archiveName:name,expected,pathBudget})
      clean=nativeConsumer.destination
      windowsConsumerExtraction=nativeConsumer.receipt
    } else {
      const expected=macTree(folder)
      exec('ditto',['-c','-k','--sequesterRsrc','--keepParent',folder,zipped])
      clean=join(stage,'验收 完整副本')
      fs.mkdirSync(clean)
      exec('ditto',['-x','-k',zipped,clean])
      const extractedRoots=fs.readdirSync(clean);if(extractedRoots.length!==1||extractedRoots[0]!==folderName)throw Error('Unexpected Mac ZIP top-level contents')
      macConsumerExtraction={...verifyMacTree(join(clean,folderName),expected),nativeLaunchSource:'ditto'}
    }
    const copied=join(clean,folderName), unpacked=process.platform==='win32'?copied:join(copied,p.product+'.app')
    const exe=process.platform==='win32'?join(unpacked,p.product+'.exe'):unpacked
    const evidence=path.resolve('lite-evidence'), summary=join(evidence,'summary.json')
    fs.mkdirSync(evidence,{recursive:true})
    if(fs.existsSync(summary)) throw Error('Stale acceptance evidence present')
    if(process.platform==='darwin') exec('codesign',['--verify','--deep','--strict',unpacked])
    const {installedFiles}=audit(unpacked,p)
    if(p.media){
      for(const t of ['ffmpeg','ffprobe']) exec(join(resources(unpacked),'bin',t+(process.platform==='win32'?'.exe':'')),['-version'])
    }
    exec(process.execPath,['scripts/test-lite-package.cjs','--profile',p.id,'--executable',exe,'--evidence',evidence],{timeout:20*60*1000,env:{...process.env,LITE_SOURCE_SHA:sha}})
    checkReceipt(JSON.parse(fs.readFileSync(summary,'utf8')),p)
    const digest=await fileDigest(zipped)
    fs.writeFileSync(zipped+'.sha256',digest+'  '+basename(zipped)+'\n')
    let extractedBytes=0
    walk(copied,(f,e)=>{if(e.isFile())extractedBytes+=fs.statSync(f).size})
    const filename=basename(zipped)
    const receipt={filename,profile:p.id,target,sourceSha:sha,sha256:digest,archiveBytes:fs.statSync(zipped).size,extractedBytes,applicationFiles:installedFiles,
      nativeExtractedAcceptance:'passed',acceptanceReceiptSHA256:await fileDigest(summary),paidProvidersTested:false,
      signing:process.platform==='darwin'?'ad-hoc; not notarized':'no Authenticode signature',
      ...(windowsConsumerExtraction?{windowsConsumerExtraction}:{}),...(macConsumerExtraction?{macConsumerExtraction}:{})}
    fs.writeFileSync(join(delivery,name+'.json'),JSON.stringify(receipt,null,2)+'\n')
    console.log(JSON.stringify(receipt))
    if(process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### '+name+'\n\nNative extracted archive passed. '+receipt.archiveBytes+' bytes. SHA256: `'+digest+'`.\n')
  } finally { fs.rmSync(stage,{recursive:true,force:true,maxRetries:3}) }
}
module.exports={fileDigest,checkReceipt}
if(require.main===module) main().catch(err=>{console.error(err.message);process.exitCode=1})
