// QA-ONLY checkout runner: exact tracked product diff, clean tree, rebuild before native probes.
const assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs'),{spawnSync}=require('node:child_process'),{createHash}=require('node:crypto')
const root=path.resolve(__dirname,'..'), product=process.argv[2]
const qaPaths=['scripts/qa-d7-method-native.cjs','scripts/acceptance/agent-flow-method-native.cjs','scripts/acceptance/agent-flow-method-native-seed.ts']
const git=(args)=>{const r=spawnSync('git',args,{cwd:root,encoding:'utf8'});if(r.status!==0)throw Error('source identity check failed: '+args[0]);return r.stdout.trim()}
const digest=(buffer)=>createHash('sha256').update(buffer).digest('hex')
const phase=name=>{if(process.env.D7_NATIVE_PHASE_FILE)fs.writeFileSync(process.env.D7_NATIVE_PHASE_FILE,name)}
async function main(){
  phase('runner-start')
  assert.equal(process.platform,'win32','native acceptance requires actual Windows')
  assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');assert.equal(process.env.CANVAS_V2_ISOLATED_RUNNING,'1')
  assert.match(product,/^[a-f0-9]{40}$/,'pass exact integrated product commit SHA')
  assert.ok(!process.env.CANVAS_AGENT_USE_REAL_MODELS,'real providers forbidden')
  const head=git(['rev-parse','HEAD'])
  assert.equal(head,process.env.GITHUB_SHA);assert.equal(process.env.GITHUB_REF,'refs/heads/qa/d7-native-method-feature-strict-'+product)
  assert.deepEqual(git(['rev-list','--parents','-1','HEAD']).split(/\s+/),[head,product])
  // Permit a QA runner commit on the precise product; never a product modification.
  const changed=git(['diff','--name-only',product,head,'--','.']).split(/\r?\n/).filter(Boolean)
  const allowed=[...qaPaths,'.github/workflows/qa-d7-native-method.yml','scripts/qa-d7-native/run-safe.cjs','scripts/qa-d7-native/product-pin.json','scripts/qa-d7-native/isolate.ps1']
  assert.deepEqual(changed.sort(),allowed.sort(),'exact QA-only additions required')
  const dirty=git(['status','--porcelain','--untracked-files=all']).split(/\r?\n/).filter(Boolean)
  assert.equal(dirty.length,0,'clean product and QA checkout required before rebuild')
  phase('pin-verified')
  const out=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'fc-d7-evidence-'))
  // The isolated parent receives the private path via a controlled file; never print it.
  assert(!process.env.GITHUB_OUTPUT,'must not expose isolated private evidence path via workflow output')
  if(process.env.D7_EVIDENCE_PATH_FILE)fs.writeFileSync(process.env.D7_EVIDENCE_PATH_FILE,out)
  phase('out-allocated');phase('build-start')
  const build=spawnSync(process.env.ComSpec||'cmd.exe',['/d','/s','/c','npm run build:qa'],{cwd:root,timeout:420000,stdio:'inherit'})
  if(build.error||build.status!==0)throw Error('fresh exact-source QA build failed')
  phase('build-complete')
  const files=[];const walk=(dir)=>{for(const f of fs.readdirSync(dir,{withFileTypes:true})) {const item=path.join(dir,f.name);if(f.isDirectory())walk(item);else if(f.isFile())files.push(item)}}
  walk(path.join(root,'out'));files.sort()
  const built=Object.fromEntries(files.map(f=>[path.relative(root,f).replaceAll('\\','/'),digest(fs.readFileSync(f))]))
  for (const f of ['out/main/index.js','out/main/local-agent.js','out/renderer/index.html'])assert.ok(built[f],f+' not built')
  const tree=git(['rev-parse',product+'^{tree}'])
  fs.writeFileSync(path.join(out,'D7-build-files.json'),JSON.stringify({head,product,tree,files:built,qaFiles:Object.fromEntries(qaPaths.map(f=>[f,digest(fs.readFileSync(path.join(root,f)))]))},null,2))
  // Keep temporary bundle under the repo to resolve Electron's ABI-matched native modules.
  phase('bundle-start')
  const cache=path.join(root,'node_modules','.cache');fs.mkdirSync(cache,{recursive:true})
  const tmp=fs.mkdtempSync(path.join(cache,'qa-d7-native-')), outfile=path.join(tmp,'seed.cjs')
  const esbuild=require(require.resolve('esbuild',{paths:[path.dirname(require.resolve('vite/package.json'))]}))
  esbuild.buildSync({absWorkingDir:root,entryPoints:[qaPaths[2]],bundle:true,platform:'node',packages:'external',format:'cjs',outfile,logLevel:'error',alias:{'@shared':'./src/shared','@free-creation/model-contracts':'./packages/model-contracts/src/index.ts','@free-creation/model-runtime':'./packages/model-runtime/src/index.ts','@free-creation/license-protocol':'./packages/license-protocol/src/index.ts'}})
  phase('bundle-complete');phase('native-main')
  try{await require('./acceptance/agent-flow-method-native.cjs').main(outfile,out,{commit:product,tree,qaHead:head},digest(Buffer.from(JSON.stringify(built))))}
  finally{fs.rmSync(tmp,{recursive:true,force:true})}
  phase('native-return');phase('done')
}
main().catch(e=>{console.error(e);process.exitCode=1})
