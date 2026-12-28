'use strict'
// Inspect the staged and extracted macOS trees without dereferencing links while
// walking. macOS bundles legitimately contain internal framework symlinks.
const fs=require('node:fs'),path=require('node:path'),{createHash}=require('node:crypto')
function macTree(folder){
  const root=fs.realpathSync(folder),entries=[]
  const sha=b=>createHash('sha256').update(b).digest('hex')
  function walk(dir){
    for(const name of fs.readdirSync(dir)){
      const f=path.join(dir,name),p=path.relative(root,f),s=fs.lstatSync(f)
      if(s.isSymbolicLink()){
        const target=fs.readlinkSync(f)
        const relative=path.relative(root,fs.realpathSync(f))
        if(path.isAbsolute(target)||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw Error('Mac bundle symlink escapes packaged root')
        entries.push([p,'link',target])
      }else if(s.isDirectory()){entries.push([p,'dir']);walk(f)}
      else if(s.isFile()){
        entries.push([p,'file',s.size,s.mode & 0o111,sha(fs.readFileSync(f))])
      }else throw Error('Unexpected special entry in Mac package')
    }
  }
  walk(root);entries.sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0)
  const files=entries.filter(x=>x[1]==='file')
  if(!files.length)throw Error('Empty Mac package')
  return {files:files.length,links:entries.filter(e=>e[1]==='link').length,directories:entries.filter(e=>e[1]==='dir').length,bytes:files.reduce((n,e)=>n+e[2],0),treeSha256:sha(JSON.stringify(entries))}
}
function verifyMacTree(folder,staged){
  const extracted=macTree(folder)
  if(extracted.treeSha256!==staged.treeSha256)throw Error('Extracted Mac package differs in files, links, contents or executable bits')
  return extracted
}
module.exports={macTree,verifyMacTree}
