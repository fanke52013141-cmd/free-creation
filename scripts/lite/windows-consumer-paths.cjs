'use strict'
const { win32: path }=require('node:path')
const { archiveName,archiveFolder,artifactName }=require('./profiles.cjs')
const WINDOWS_FILE_PATH_LIMIT=259, WINDOWS_DIRECTORY_PATH_LIMIT=247
const device=/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i

// Representative *ordinary* destinations, not a promise that arbitrarily deep
// custom paths are safe. Count UTF-16 units as Win32 does. Include a corporate
// OneDrive name, long user name and both default duplicate-download suffixes.
function windowsConsumerRoots(p,sha){
  const target='windows-x64',inner=archiveName(p,target,sha),outer=artifactName(p,target)
  const longUser='U'.repeat(32)
  const base=[
    ['downloads',path.join('C:\\Users','Administrator','Downloads')],
    ['onedrive-desktop',path.join('C:\\Users',longUser,'OneDrive','Desktop')],
    ['onedrive-downloads',path.join('C:\\Users','Administrator','OneDrive','Downloads')],
    ['business-onedrive',path.join('C:\\Users',longUser,'OneDrive - Company','Downloads')]
  ]
  return base.flatMap(([name,root])=>[
    [name+'-release',path.join(root,inner+' (1)')],
    [name+'-actions-wrapper',path.join(root,outer+' (1)',inner+' (1)')]
  ])
}
function windowsConsumerPathBudget(entries,p,sha){
  const expectedFolder=archiveFolder(p,'windows-x64'),roots=windowsConsumerRoots(p,sha)
  if(!Array.isArray(entries)||!entries.length)throw Error('Missing Windows payload entries')
  const normalized=new Set();let files=0,directories=0,maxRelativePath=0
  const scenarios=roots.map(([name,root])=>({name,prefixCodeUnits:root.length+1,maxFilePath:0,maxDirectoryPath:0}))
  for(const entry of entries){
    if(typeof entry?.path!=='string'||typeof entry.directory!=='boolean')throw Error('Invalid Windows payload entry')
    const relative=entry.path.replaceAll('\\','/').replace(/\/$/,'')
    const parts=relative.split('/')
    if(parts[0]!==expectedFolder||parts.some(segment=>!segment||segment==='.'||segment==='..'||/[<>:"|?*\x00-\x1f]|[. ]$/.test(segment)||device.test(segment)))throw Error('Unsafe Windows payload path: '+relative)
    const key=relative.toUpperCase()
    if(normalized.has(key))throw Error('Duplicate Windows payload path: '+relative)
    normalized.add(key)
    if(entry.directory)directories++;else files++
    maxRelativePath=Math.max(maxRelativePath,relative.length)
    for(const s of scenarios){
      const length=s.prefixCodeUnits+relative.length
      if(entry.directory){
        if(length>WINDOWS_DIRECTORY_PATH_LIMIT)throw Error('Windows consumer directory path too long ('+s.name+', '+length+'): '+relative)
        s.maxDirectoryPath=Math.max(s.maxDirectoryPath,length)
      }else{
        if(length>WINDOWS_FILE_PATH_LIMIT)throw Error('Windows consumer file path too long ('+s.name+', '+length+'): '+relative)
        s.maxFilePath=Math.max(s.maxFilePath,length)
      }
    }
  }
  if(!files)throw Error('No regular Windows payload files')
  return {files,directories,maxRelativePath,maxFilePath:Math.max(...scenarios.map(s=>s.maxFilePath)),maxDirectoryPath:Math.max(...scenarios.map(s=>s.maxDirectoryPath)),scenarios}
}
module.exports={windowsConsumerPathBudget,windowsConsumerRoots,WINDOWS_FILE_PATH_LIMIT,WINDOWS_DIRECTORY_PATH_LIMIT}
