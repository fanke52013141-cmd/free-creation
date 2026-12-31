// Portable source acceptance. No paid services, no user database, no synthetic human sign-off.
const fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process')
const root=path.resolve(__dirname,'..'),which=process.argv[2]||'host'
if(!['host','wire','gui','catalog'].includes(which))throw Error('Usage: node scripts/qa-d6-smoke.cjs host|wire|gui|catalog')
const esbuild=require(require.resolve('esbuild',{paths:[path.dirname(require.resolve('vite/package.json'))]}))
const dir=fs.mkdtempSync(path.join(root,'.qa-d6-'))
function compile(src){const outfile=path.join(dir,path.basename(src).replace(/\.ts$/,'.cjs'))
 esbuild.buildSync({absWorkingDir:root,entryPoints:[src],bundle:true,platform:'node',packages:'external',format:'cjs',outfile,logLevel:'error',alias:{
 '@shared':'./src/shared','@free-creation/model-contracts':'./packages/model-contracts/src/index.ts','@free-creation/model-runtime':'./packages/model-runtime/src/index.ts','@free-creation/license-protocol':'./packages/license-protocol/src/index.ts'}})
 return outfile}
try{
 const env={...process.env},electron=require('electron')
 let exe, args
 if(which==='gui'){exe=process.execPath;args=[path.join(root,'scripts/acceptance/agent-flow-plan-native.cjs'),compile('scripts/acceptance/agent-flow-plan-seed.ts')];delete env.ELECTRON_RUN_AS_NODE}
 else {exe=electron;env.ELECTRON_RUN_AS_NODE='1';args=[compile('scripts/acceptance/agent-flow-plan-'+(which==='catalog'?'wire':which)+'.ts')];if(which==='wire')args.push(compile('src/local-agent/index.ts'));else args.push(which==='host'?'--d6-host':'--catalog-only')}
 const r=spawnSync(exe,args,{cwd:root,env,stdio:'inherit',timeout:180000})
 if(r.error)throw r.error
 process.exitCode=r.status??1
}finally{fs.rmSync(dir,{recursive:true,force:true})}
