'use strict'
// Verify the exact consumer ZIP using Windows' built-in extractors, not 7-Zip.
// Every file, directory, size and SHA-256 is checked; Explorer must supply the
// copy used by the original full native app acceptance suite.
const fs=require('node:fs')
const path=require('node:path')
const {createHash}=require('node:crypto')
const {execFileSync}=require('node:child_process')

// The runner launches Node from PowerShell 7, whose PSModulePath would otherwise
// be inherited through the intermediate process by Windows PowerShell 5.1.
// Restrict only the owned child, not the user's environment or installed modules.
function inboxPowerShellEnvironment(env=process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key])=>!/^PSModulePath$/i.test(key)))
}
function inboxPowerShellExecutable(env=process.env) {
  const root=Object.entries(env).find(([key,value])=>/^SystemRoot$/i.test(key)&&value)?.[1]
  if(!root||!path.win32.isAbsolute(root))throw Error('Windows SystemRoot is required for the inbox extractor')
  return path.win32.join(root,'System32','WindowsPowerShell','v1.0','powershell.exe')
}
function hash(bytes){return createHash('sha256').update(bytes).digest('hex')}
function treeManifest(root) {
  if(!fs.statSync(root).isDirectory())throw Error('Expected a complete package directory')
  const readable=process.platform==='win32'?path.toNamespacedPath(root):root, entries=[]
  function visit(parent,relative='') {
    for(const item of fs.readdirSync(parent,{withFileTypes:true})) {
      const actual=path.join(parent,item.name),name=relative?relative+'/'+item.name:item.name
      if(item.isDirectory()) {
        entries.push({path:name,directory:true})
        visit(actual,name)
      } else if(item.isFile()) {
        const bytes=fs.readFileSync(actual)
        entries.push({path:name,directory:false,size:bytes.length,sha256:hash(bytes)})
      } else throw Error('Unexpected Windows package filesystem entry: '+name)
    }
  }
  visit(readable)
  entries.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0)
  const files=entries.filter(e=>!e.directory)
  return {entries,files:files.length,directories:entries.length-files.length,bytes:files.reduce((sum,e)=>sum+e.size,0),
    treeSha256:hash(JSON.stringify(entries))}
}
function assertExactTree(destination,folderName,expected) {
  const roots=fs.readdirSync(destination)
  if(roots.length!==1||roots[0]!==folderName)throw Error('Extracted archive does not contain exactly the packaged root folder')
  const actual=treeManifest(path.join(destination,folderName))
  const wanted=new Map(expected.entries.map(entry=>[entry.path,entry]))
  for(const entry of actual.entries){
    const before=wanted.get(entry.path)
    if(!before)throw Error('Unexpected extracted entry: '+entry.path)
    if(before.directory!==entry.directory||before.size!==entry.size||before.sha256!==entry.sha256)
      throw Error('Extracted entry differs from packaged bytes: '+entry.path)
    wanted.delete(entry.path)
  }
  if(wanted.size)throw Error('Incomplete extraction: '+wanted.size+' missing entries (first '+wanted.keys().next().value+')')
  if(actual.treeSha256!==expected.treeSha256)throw Error('Extracted tree digest differs')
  return actual
}
// Use the names the user actually sees in their Downloads folder, including an
// accidentally nested Actions download. Pad the simulated user directory so
// both built-in extractors exercise a destination prefix of at least 100 UTF-16
// units (similar to a longer OneDrive + Downloads path), without extended paths.
function consumerDestination(stage,outerName,archiveName,minimumPrefix=100,pathApi=path) {
  const base=pathApi.join(stage,'下载')
  const plain=pathApi.join(base,outerName,archiveName)
  const shortage=minimumPrefix-(plain.length+1)
  return shortage>1?pathApi.join(base,'用户'.repeat(Math.floor((shortage-1)/2))+('目录'.slice(0,(shortage-1)%2)),outerName,archiveName):plain
}

function verifyWindowsConsumerZip({stage,zipped,folderName,outerName,archiveName,expected,pathBudget,environment=process.env,timeoutMs=6*60*1000}) {
  if(process.platform!=='win32')throw Error('Native Windows extractors required')
  const testedPathPrefixChars={}
  let explorerDestination
  for(const [mode,method] of [['PowerShell','powerShell'],['Explorer','explorer']]) {
    const dest=consumerDestination(path.join(stage,method),outerName,archiveName)
    testedPathPrefixChars[method]=dest.length+1
    const localZip=path.join(path.dirname(dest),archiveName+'.zip')
    fs.mkdirSync(dest,{recursive:true})
    if(fs.readdirSync(dest).length)throw Error('Consumer extraction must start in a fresh empty directory')
    // Keep the ZIP alongside its default-name output, as in actual downloads.
    fs.copyFileSync(zipped,localZip,fs.constants.COPYFILE_EXCL)
    for(const entry of [{path:folderName,directory:true},...expected.entries.map(e=>({...e,path:folderName+'/'+e.path}))])
      if(dest.length+1+entry.path.length>(entry.directory?247:259))
        throw Error('Consumer destination exceeds Windows safe path budget: '+entry.path)
    console.log('[native QA] BEGIN Windows built-in '+mode+' consumer extraction')
    execFileSync(inboxPowerShellExecutable(environment),['-NoProfile','-NonInteractive','-File',path.join(__dirname,'windows-extract.ps1'),
      '-Mode',mode,'-ZipPath',localZip,'-Destination',dest,'-ExpectedFiles',String(expected.files),'-ExpectedBytes',String(expected.bytes)],
      {stdio:'inherit',timeout:timeoutMs,windowsHide:true,env:inboxPowerShellEnvironment(environment)})
    assertExactTree(dest,folderName,expected)
    fs.rmSync(localZip,{force:true}) // only the owned temporary duplicate
    console.log('[native QA] PASS '+mode+' exact tree ('+expected.files+' files / '+expected.treeSha256+')')
    if(mode==='Explorer')explorerDestination=dest
    else fs.rmSync(dest,{recursive:true,force:true,maxRetries:3}) // verified duplicate, retain Explorer copy for real acceptance
  }
  if(!explorerDestination)throw Error('Explorer extraction did not pass')
  return {destination:explorerDestination,receipt:{
    powerShellBuiltIn:true,explorerBuiltIn:true,files:expected.files,directories:expected.directories,bytes:expected.bytes,
    treeSha256:expected.treeSha256,nativeLaunchSource:'explorer',testedPathPrefixChars,pathBudget}}
}
module.exports={treeManifest,assertExactTree,consumerDestination,verifyWindowsConsumerZip,inboxPowerShellEnvironment,inboxPowerShellExecutable}
