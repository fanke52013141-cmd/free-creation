// Run once on a clean disposable checkout before the three physical routes.
// Never reads user data, never installs dependencies, and never runs application tests or services.
'use strict'
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),assert=require('node:assert/strict'),crypto=require('node:crypto')
const [source,out,head,tree]=process.argv.slice(2).map((v,i)=>i<2?path.resolve(v):v)
assert(head&&tree&&[head,tree].every(v=>/^[0-9a-f]{40}$/.test(v)),'usage: node prepare-build.cjs source outside-new-dir exactHead exactTree')
assert(!fs.existsSync(out),'refusing overwrite');assert(!out.startsWith(source+path.sep))
const git=(...a)=>cp.execFileSync('git',['-C',source,...a],{encoding:'utf8'}).trim()
function clean(){assert.equal(git('rev-parse','HEAD'),head);assert.equal(git('rev-parse','HEAD^{tree}'),tree);assert.equal(git('status','--porcelain','--untracked-files=all'),'','untracked source or dirty state')}
clean();assert(!fs.existsSync(path.join(source,'out')),'use a fresh checkout; refuses to reuse or delete any pre-existing output')
fs.mkdirSync(out,{recursive:true})
const log=fs.openSync(path.join(out,'build.log'),'wx')
function run(args){const r=cp.spawnSync(process.execPath,args,{cwd:source,stdio:['ignore',log,log],env:process.env,windowsHide:true});assert.equal(r.status,0,'build failed, see log')}
try{
 run([path.join(path.dirname(require.resolve('electron-vite/package.json',{paths:[source]})),'bin','electron-vite.js'),'build','--mode','qa'])
 run([path.join(source,'scripts','check-build-entries.cjs'),'--qa'])
}finally{fs.closeSync(log)}
clean()
const sha=b=>crypto.createHash('sha256').update(b).digest('hex')
const files={}
function walk(rel){const abs=path.join(source,rel),entry=fs.lstatSync(abs);assert(!entry.isSymbolicLink());if(entry.isDirectory())for(const n of fs.readdirSync(abs).sort())walk(path.join(rel,n));else if(entry.isFile())files[rel.split(path.sep).join('/')]=sha(fs.readFileSync(abs))}
walk('out')
assert(files['out/main/local-agent.js']&&files['out/main/index.js'])
fs.writeFileSync(path.join(out,'BUILD.json'),JSON.stringify({head,tree,platform:process.platform,files,sourceLock:sha(fs.readFileSync(path.join(source,'pnpm-lock.yaml'))),rawBuildLog:sha(fs.readFileSync(path.join(out,'build.log')))},null,2))
