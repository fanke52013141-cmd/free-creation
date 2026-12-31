'use strict'
// Called only inside the project's GitHub-hosted, zero-egress Windows QA wrapper, AFTER
// locked dependency install and firewall enforcement. Never run on a customer installation.
const fs=require('node:fs'), os=require('node:os'), path=require('node:path'), ctr=require('node:crypto')
const {spawnSync}=require('node:child_process'), assert=require('node:assert/strict')
const {cases,modes,parseSuite,parseBrowser,verifyScreens}=require('./qa-receipts.cjs')
const root=process.cwd(), git=(...args)=>{const r=spawnSync('git',args,{cwd:root,encoding:'utf8'});assert.equal(r.status,0);return r.stdout.trim()}
const sha=s=>ctr.createHash('sha256').update(s).digest('hex')
function main(){
 const [pub,iso]=process.argv.slice(2)
 assert.equal(process.platform,'win32');assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.CANVAS_V2_ISOLATED_RUNNING,'1')
 const pin=JSON.parse(fs.readFileSync(path.join(__dirname,'product-pin.json'),'utf8'))
 for(const x of [pin.commit,pin.tree])assert(/^[a-f0-9]{40}$/.test(x))
 const head=git('rev-parse','HEAD'),parents=git('rev-list','--parents','-1','HEAD').split(/\s+/)
 assert.equal(head,process.env.GITHUB_SHA);assert.deepEqual(parents,[head,pin.commit]);assert.equal(git('rev-parse',pin.commit+'^{tree}'),pin.tree)
 assert.equal(process.env.GITHUB_REF,'refs/heads/qa/af-d5-verify-'+pin.commit)
 assert.equal(git('status','--porcelain','-uall'),'')
 const allowed=['.github/workflows/qa-af-d5-verify.yml','scripts/qa-d5-verify/isolate.ps1','scripts/qa-d5-verify/product-pin.json','scripts/qa-d5-verify/run.cjs','scripts/qa-d5-verify/qa-receipts.cjs','scripts/qa-d5-verify/qa-receipts.test.cjs']
 assert.deepEqual(git('diff','--name-status',pin.commit,head).split('\n').sort(),allowed.map(p=>'A\t'+p).sort())
 assert(Object.keys(pin.immutableSourceBlobs).length===6)
 for(const [p,expected] of Object.entries(pin.immutableSourceBlobs))assert.equal(git('rev-parse',head+':'+p),expected)
 const legacy=JSON.parse(fs.readFileSync(path.join(pub,'isolation.json'),'utf8').replace(/^\uFEFF/,''));assert.equal(legacy.status,'active');assert.equal(legacy.sha,head)
 const priv=fs.mkdtempSync(path.join(iso,'d5-run-'))
 const raw=path.join(priv,'test.json')
 const receipt={product:pin.commit,tree:pin.tree,qa:head,fixtures:'synthetic only',testLayer:'service/renderer/contract, not native human approval',windowsNativeInteraction:false,realProvider:false,humanApproval:'not-performed',gates:[]}
 function run(name,args,extraEnv={}){const res=spawnSync(process.execPath,args,{cwd:root,env:{...process.env,...extraEnv},windowsHide:true,encoding:'utf8',maxBuffer:32*1024*1024})
   const out=res.stdout||'', err=res.stderr||'';fs.writeFileSync(path.join(priv,name+'.stdout'),out);fs.writeFileSync(path.join(priv,name+'.stderr'),err)
   const meta={gate:name,exit:Number.isInteger(res.status)?res.status:null,status:'failed',stdoutSha256:sha(out),stderrSha256:sha(err)}
   receipt.gates.push(meta);return {res,meta,out}
 }
 const s=run('service-contract',['scripts/run-vitest.cjs','run','--maxWorkers=1','--minWorkers=1','--reporter=json','--outputFile='+raw,...cases.keys()])
 try{assert.equal(s.res.status,0);const bytes=fs.readFileSync(raw);Object.assign(s.meta,parseSuite(bytes,root),{status:'passed',rawSha256:sha(bytes)})}catch{/* preserve fail-closed receipt; no raw data in public evidence */}
 for(const mode of modes){
   const dir=path.join(priv,'browser-'+mode)
   const z=run('ui-'+mode,['scripts/acceptance/selective-refresh-ui-browser.cjs',dir],{D5_UI_CASE:mode})
   try{assert.equal(z.res.status,0);Object.assign(z.meta,parseBrowser(z.out,mode),{status:'passed'})
    z.meta.screens=verifyScreens(dir,mode)
    // Strictly selected generated fixture PNGs, not any user captures or raw logs.
    const shots=path.join(pub,'d5-screens',mode)
    fs.mkdirSync(shots,{recursive:true})
    for(const shot of z.meta.screens)fs.copyFileSync(path.join(dir,shot.name),path.join(shots,shot.name))
   }catch{z.meta.status='failed'}
 }
 assert.equal(git('rev-parse','HEAD'),head);assert.equal(git('status','--porcelain','-uall'),'')
 receipt.passed=receipt.gates.length===5 && receipt.gates.every(g=>g.status==='passed')
 fs.writeFileSync(path.join(pub,'d5-technical.json'),JSON.stringify(receipt,null,2),{flag:'wx',mode:0o600})
 process.exitCode=receipt.passed?0:1
}
try{main()}catch{console.error('D5 technical gate blocked before verified receipt.');process.exitCode=1}
