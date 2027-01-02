'use strict'
const A = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const m = require('./cleanup-dual-diagnostic.cjs')
let total=0
function test(fn){fn();total++}
const entry = names => names.flatMap(n=>['A',n]).join('\0')+'\0'
test(()=>A.equal(m.exactAdditions(entry(m.EXPECT)),true))
test(()=>A.equal(m.exactAdditions(entry([...m.EXPECT].reverse())),true))
test(()=>A.equal(m.exactAdditions(entry([...m.EXPECT,'src/main/index.ts'])),false))
test(()=>A.equal(m.exactAdditions(entry(m.EXPECT.slice(1))),false))
test(()=>A.equal(m.exactAdditions(entry(m.EXPECT).replace('A\0','M\0')),false))
test(()=>A.equal(m.exactAdditions(entry(m.EXPECT).replace('A\0','D\0')),false))
test(()=>A.equal(m.exactAdditions(entry(m.EXPECT).slice(0,-1)),false))
test(()=>A.equal(m.exactAdditions(entry([...m.EXPECT.slice(1),m.EXPECT[1]])),false))
const owner=[1,2,3].map(round=>({round,verified:true}))
const ui=m.ROUNDS.map((mode,i)=>({round:i+1,mode,verified:true}))
test(()=>A.equal(m.summary(owner,ui,true,true,null).verified,true))
test(()=>A.equal(m.summary(owner,ui,true,false,null).verified,false))
test(()=>A.equal(m.summary(owner,ui,false,true,null).verified,false))
test(()=>A.equal(m.summary(owner,ui,true,true,'HALTED').verified,false))
test(()=>A.equal(m.summary(owner,ui.slice(1),true,true,null).verified,false))
test(()=>A.equal(m.summary(owner,[{...ui[0],verified:false},...ui.slice(1)],true,true,null).verified,false))
test(()=>A.equal(m.summary([{...owner[0],verified:false},...owner.slice(1)],ui,true,true,null).verified,false))
test(()=>A.equal(m.summary(owner,ui.map(r=>({...r,mode:'instrumented'})),true,true,null).verified,false))
test(()=>A.equal(m.summary([owner[0],owner[0],owner[2]],ui,true,true,null).verified,false))
const full=path.resolve('root')
test(()=>A.equal(m.pathIn(full,path.join(full,'inside')),true))
test(()=>A.equal(m.pathIn(full,full),false))
test(()=>A.equal(m.pathIn(full,full+'-sibling'),false))
const frame={seq:1,ms:111,kind:'keydown',target:'more',detail:'Enter',active:'more',panel:'list',first:'overflow',removePresent:false,visible:false}
const final={...frame,seq:2,ms:121,kind:'end',target:'none',detail:null,active:'body',panel:'detail',first:'remove',removePresent:true,visible:true}
const valid={schema:'focus-qa-v1',scriptBlob:'62bfd58689985d1d661a6929ce5e956d971fe805',browser:'143.0.7499.0',observation:{armed:true,ring:[frame],last:final}}
test(()=>A.deepEqual(m.syntheticFocusReceipt(valid),{browser:valid.browser,armed:true,ring:[frame],last:final}))
test(()=>A.equal(m.syntheticFocusReceipt({...valid,browser:'private path'}),null))
test(()=>A.equal(m.syntheticFocusReceipt({...valid,observation:null}),null))
test(()=>A.equal(m.syntheticFocusReceipt({...valid,scriptBlob:'bad'}),null))
test(()=>A.equal(m.syntheticFocusReceipt({...valid,observation:{...valid.observation,ring:Array(181).fill(frame)}}),null))
test(()=>A.equal(m.syntheticFocusReceipt({...valid,observation:{...valid.observation,ring:[{...frame,target:'PRIVATE_MARKER'}]}}),null))
test(()=>A.equal(m.syntheticFocusReceipt({...valid,observation:{...valid.observation,ring:[frame,frame]}}),null))
test(()=>A.equal(m.syntheticFocusReceipt({...valid,observation:{...valid.observation,last:{...final,seq:1}}}),null))
test(()=>A.equal(m.syntheticFocusReceipt({...valid,observation:{...valid.observation,last:{...final,kind:'click'}}}),null))
test(()=>{const v=m.syntheticFocusReceipt({...valid,privacy:'PRIVATE_MARKER',observation:{...valid.observation,ring:[{...frame,note:'PRIVATE_MARKER'}]}});A.ok(v);A.ok(!JSON.stringify(v).includes('PRIVATE_MARKER'))})
// Verify the content-sensitive manifest and missing build checks, not a production build.
const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dual-selftest-')))
try{
 const entries=['main/index.js','main/local-agent.js','main/agent-flow-desktop.js','preload/index.js','renderer/index.html']
 function add(n,v){const f=path.join(tmp,'out',n);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,v)}
 for(const name of entries)add(name,name)
 const before=m.manifest(tmp)
 test(()=>A.equal(before.files,5))
 test(()=>A.deepEqual(m.manifest(tmp),before))
 add(entries[0],'changed')
 test(()=>A.notEqual(m.manifest(tmp).digest,before.digest))
 fs.unlinkSync(path.join(tmp,'out',entries[1]))
 test(()=>A.throws(()=>m.manifest(tmp),/BUILD_ENTRY_MISSING/))
}finally{fs.rmSync(tmp,{recursive:true,force:true})}
test(()=>A.equal(m.focusCoverage(m.syntheticFocusReceipt(valid)),false))
const itemFrame={...frame,seq:2,ms:120,target:'overflow'}
test(()=>A.equal(m.focusCoverage({armed:true,ring:[frame,itemFrame]}),true))
test(()=>A.equal(m.focusCoverage({armed:true,ring:[itemFrame,frame]}),false))
test(()=>A.equal(m.focusCoverage({armed:false,ring:[frame,itemFrame]}),false))
async function laneControls(){
 function harness(serve,ownerObserve=()=>({verified:true,receiptSha:'pin',unsafeToContinue:false,error:null}),check=()=>{}){
   const called=[],files=new Map()
   const write=(name,v)=>{A.ok(!files.has(name));files.set(name,v)}
   const actualServe=async rows=>serve(rows,write)
   const result=m.runLanes({serve:actualServe,analyze(round){called.push(round);const record=ownerObserve(round);write('owner-diagnostic-'+round+'.json',record);return record},check,write,has:n=>files.has(n)})
   return {called,files,result}
 }
 const uiRows=(rows,write,red=false)=>m.ROUNDS.forEach((mode,i)=>{const record={round:i+1,mode,verified:!(red&&i===0)};write('ui-diagnostic-'+(i+1)+'.json',record);rows.push(record)})
 let h=harness(uiRows),r=await h.result
 test(()=>{A.deepEqual(h.called,[1,2,3]);A.equal(r.verified,true);A.equal(h.files.size,6)})
 h=harness((rows,w)=>uiRows(rows,w,true));r=await h.result
 test(()=>{A.deepEqual(h.called,[1,2,3]);A.equal(r.ui[0].verified,false);A.equal(r.verified,false);A.equal(h.files.size,6)})
 for(const fatal of ['UI_PROCESS_TIMEOUT','UI_SERVER_CLEANUP_UNCONFIRMED','UI_PROCESS_SIGNAL','PRIVATE_MARKER']){
   h=harness((rows,w)=>{const actual={round:1,mode:'original',verified:false};rows.push(actual);w('ui-diagnostic-1.json',actual);throw Error(fatal)})
   r=await h.result
   test(()=>{A.deepEqual(h.called,[]);A.equal(h.files.size,6);A.ok(r.owner.every(x=>x.verified===false&&x.blocked===r.halted));A.equal(r.verified,false);A.ok(!JSON.stringify(r).includes('PRIVATE_MARKER'))})
 }
 h=harness(uiRows,round=>({verified:round!==1,receiptSha:'present',unsafeToContinue:false}));r=await h.result
 test(()=>{A.deepEqual(h.called,[1,2,3]);A.equal(r.verified,false)})
 h=harness(uiRows,round=>({verified:false,receiptSha:'present',unsafeToContinue:true}));r=await h.result
 test(()=>{A.deepEqual(h.called,[1]);A.equal(r.verified,false);A.equal(h.files.size,6);A.ok(r.owner.slice(1).every(x=>x.blocked==='EARLIER_OWNER_CLEANUP_UNCONFIRMED'))})
 h=harness(uiRows,()=>({verified:false,receiptSha:null,unsafeToContinue:false}));r=await h.result
 test(()=>{A.deepEqual(h.called,[1]);A.equal(r.verified,false)})
 h=harness(uiRows,()=>{throw Error('PRIVATE_MARKER')});r=await h.result
 test(()=>{A.deepEqual(h.called,[1]);A.equal(r.verified,false);A.ok(!JSON.stringify(r).includes('PRIVATE_MARKER'))})
 h=harness(uiRows,undefined,()=>{throw Error('Source drift')})
 await A.rejects(h.result,/Source drift/);test(()=>A.deepEqual(h.called,[]))
 console.log(JSON.stringify({checks:total,failed:0}))
}
laneControls().catch(()=>{console.error('DUAL_SELFTEST_FAILED');process.exitCode=1})
