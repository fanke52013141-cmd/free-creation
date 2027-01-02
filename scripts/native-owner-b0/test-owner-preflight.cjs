'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),cp=require('node:child_process'),os=require('node:os');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'native-receipt-test-'));
const clone=x=>JSON.parse(JSON.stringify(x));
const lock=JSON.parse(fs.readFileSync(path.join(__dirname,'source-lock.json'),'utf8'));
const comp=process.argv[2];assert.ok(comp);
let pass=0;
const check=(n,fn)=>{fn();pass++;console.log('PASS '+n)};
const round=n=>Math.round(n*100)/100;
const rect={x:100,y:100,width:120,height:200};const surface={viewport:{x:0,y:0,width:1280,height:800},cssViewport:{width:1280,height:800,dpr:1,visible:'visible'},anchor:rect,reference:{...rect,x:500},visibleCardIds:['fixture-anchor','fixture-reference']};
function action(kind){
 const ts=Array.from({length:301},(_,i)=>i*16.67);
 const samples=ts.slice(1).map((v,i)=>round(v-ts[i]));
 const drivers=Array.from({length:600},(_,i)=>({sentMs:round(i*1000/60+1),lateMs:1,acknowledgedMs:round(i*1000/60+3)}));
 const input=Array.from({length:450},(_,i)=>({eventTimeMs:i*20,deliveredMs:i*20,x:500,y:300,dx:0,dy:1,control:kind==='zoom',rafMs:10}));
 return {acceptedForComparison:true,observedCommandCount:600,samples:samples.length,rawFrameIntervalsMs:samples,rawRafTimestampsMs:ts,driver:drivers,input,trustedInputCount:450,driverLatenessP95Ms:1,p95Ms:16.67,p99Ms:16.67,facts:{point:{x:10,y:20},dx:88,dy:20,refDx:0,refDy:0,zoom:1}};
}
function row(n){return {schemaVersion:1,createdAt:n==='A'?'2027-01-02T00:00:01Z':'2027-01-02T00:00:02Z',benchmark:'native-unpackaged-build-canvas-b0',host:{platform:'win32',arch:'x64'},artifact:{...lock[n],commit:lock[n].sha,mode:'qa',sourceChanges:'',sha256:(n==='A'?'a':'b').repeat(64),rendererAssetHash:'f'.repeat(64)},protocol:{seed:571926,inputsPerGesture:600,fixedScheduleHz:60,dpr:1,softwareRenderingRequested:false,tracingEnabled:false,runLabel:n,driver:'absolute-clock-scheduled CDP',window:{width:1280,height:800}},results:[{status:'passed',phase:'complete',scenario:'sparse',count:1000,repetition:1,runtime:{actualWindow:[1280,800],packaged:false,webgl:'NVIDIA',gpuStatus:{gpu_compositing:'enabled'}},desktopFocusVerified:true,foregroundChecks:Array(6).fill(true),gpuAdapters:[{active:true,vendorId:0x10de,deviceId:123}],initialSurface:clone(surface),diskVerification:{independentReadOnlySqlite:true,anchorMatch:true,graphVersionMatch:true,nodes:1000,edges:333},reopened:true,asyncSave:{ok:true},gpuClass:'hardware-reported-not-physical-panel-proof',actions:{drag:action('drag'),pan:action('pan'),zoom:action('zoom')},fixture:{sha256:'c'.repeat(64),edges:333}}]}}
function manifest(){return{isolation:'active',edition:'official-personal-source-QA',programFirewallVerified:true,interactiveSession:true,sessionId:1,samePinnedTools:true,nativeVideoAdapters:[{vendorId:0x10de,deviceId:123}],source:clone(lock),nativeExit:{A:0,B:0},driverHash:'d'.repeat(64)}}
function run(edit,status=1){const a=row('A'),b=row('B'),m=manifest(),l=clone(lock);edit(b,m,a,l);for(const [n,r] of Object.entries({a,b,m,l}))fs.writeFileSync(path.join(tmp,n),JSON.stringify(r));const out=cp.spawnSync(process.execPath,[path.join(__dirname,'assess-owner-preflight.cjs'),...[l,m,a,b].map((_,i)=>path.join(tmp,['l','m','a','b'][i])),comp]);assert.equal(out.status,status,Buffer.concat([out.stdout,out.stderr]).toString());if(out.stdout.length){const j=JSON.parse(out.stdout);assert.equal(j.formalAcceptance,false);assert.equal(j.reportedSpeedup,null);return j}}
try{
 check('original compare and direct evidence both accept complete synthetic preflight, never formal pass',()=>run(()=>{},0));
 check('wrong B commit',()=>run(b=>b.artifact.commit='c'.repeat(40)));
 check('wrong B tree',()=>run(b=>b.artifact.tree='c'.repeat(40)));
 check('unknown lock',()=>run((b,m,a,l)=>l.B.sha='c'.repeat(40)));
 check('dirty source',()=>run(b=>b.artifact.sourceChanges=' M src'));
 check('native nonzero',()=>run((b,m)=>m.nativeExit.B=1));
 check('no actual isolation',()=>run((b,m)=>m.programFirewallVerified=false));
 check('missing foreground proof',()=>run(b=>b.results[0].foregroundChecks[3]=false));
 check('unverified GPU class',()=>run(b=>b.results[0].gpuClass='software'));
 check('GPU status alone is insufficient',()=>run(b=>delete b.results[0].gpuAdapters));
 check('OS GPU mismatch',()=>run((b,m)=>m.nativeVideoAdapters=[{vendorId:0x8086,deviceId:123}]));
 check('driver empty objects',()=>run(b=>b.results[0].actions.drag.driver=Array(600).fill({})));
 check('input empty objects',()=>run(b=>b.results[0].actions.zoom.input=Array(450).fill({})));
 check('timestamp falsification',()=>run(b=>b.results[0].actions.pan.rawFrameIntervalsMs[100]=17.5));
 check('driver percentile falsification',()=>run(b=>b.results[0].actions.drag.driverLatenessP95Ms=15));
 check('raw lateMs falsification',()=>run(b=>b.results[0].actions.drag.driver[30].lateMs=2));
 check('unsafe invalid payload never forwarded',()=>{const j=run(b=>{b.artifact.commit='user secret path';b.results[0].gpuClass='sensitive token';b.results[0].diskVerification={untrusted:'private value'};b.results[0].actions.drag.samples='secret path'});assert.ok(!/secret path|sensitive token|private value/.test(JSON.stringify(j)))});
 check('one gesture under-sampled',()=>run(b=>b.results[0].actions.drag.samples=299));
 check('low trusted count',()=>run(b=>b.results[0].actions.zoom.trustedInputCount=449));
 check('late driver',()=>run(b=>{b.results[0].actions.drag.driver.forEach((d,i)=>{d.lateMs=18;d.sentMs=round(i*1000/60+18);d.acknowledgedMs=d.sentMs+3});b.results[0].actions.drag.driverLatenessP95Ms=18}));
 check('SQLite proof absent',()=>run(b=>delete b.results[0].diskVerification));
 check('different graph fixture',()=>run(b=>b.results[0].fixture.sha256='e'.repeat(64)));
 check('matched point from original comparator',()=>run(b=>b.results[0].actions.pan.facts.point.x=999));
 check('layout comparison not valid',()=>run(b=>b.results[0].initialSurface.anchor.width+=5));
 check('missing peer',()=>run(b=>b.results=[]));
 check('sanitizer strips raw error, credentials and unrelated paths',()=>{
  const raw=path.join(tmp,'raw'),out=path.join(tmp,'public');fs.mkdirSync(raw);fs.mkdirSync(out);const a=row('A');a.results[0].error='sensitiveToken';a.results[0].pageErrors=['private path'];a.unexpected='secret marker';fs.writeFileSync(path.join(raw,'A.json'),JSON.stringify(a));
  cp.execFileSync(process.execPath,[path.join(__dirname,'sanitize-preflight-receipt.cjs'),raw,out]);const s=fs.readFileSync(path.join(out,'A-numeric.json'),'utf8');assert.ok(!/sensitiveToken|private path|secret marker/.test(s));assert.equal(JSON.parse(s).row.actions.drag.driver.length,600);
 });
 console.log(JSON.stringify({offlineControls:pass,realElectronRuns:0,formalAcceptance:false}));
}finally{fs.rmSync(tmp,{recursive:true,force:true})}

