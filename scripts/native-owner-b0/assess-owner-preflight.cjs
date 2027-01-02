'use strict';
const fs=require('node:fs'), assert=require('node:assert/strict'), path=require('node:path');
const [lockPath,manifestPath,aPath,bPath,comparePath,outputPath]=process.argv.slice(2);
const read=p=>JSON.parse(fs.readFileSync(p,'utf8'));
const lock=read(lockPath), manifest=read(manifestPath), a=read(aPath), b=read(bPath);
const hex=(v,n=40)=>typeof v==='string'&&new RegExp('^[a-f0-9]{'+n+'}$').test(v);
assert.equal(lock.A.sha,'8d0f539a5478c0d6162dbbdda1541f1dd8aa84f0');
assert.equal(lock.A.tree,'14210c10eaae8a8e0192e6893d3709c40d05be30');
assert.equal(lock.B?.sha,'a0963e2826850c3c62f061b1e2585c3a015e6ce2');assert.equal(lock.B?.tree,'5da5a2bdf9e82f89d14a5ffe8a24757f26f0664f');
const errors=[], arms=[];const check=(ok,tag)=>{if(!ok)errors.push(tag)};
const f=Number.isFinite, num=v=>f(v)?v:null, round=n=> Math.round(n*100)/100;
const pct=(xs,p)=>round([...xs].sort((x,y)=>x-y)[Math.max(0,Math.ceil(xs.length*p)-1)]);
const comparator=require(path.resolve(comparePath));
check(manifest?.isolation==='active'&&manifest?.edition==='official-personal-source-QA'&&manifest?.programFirewallVerified===true&&manifest?.interactiveSession===true&&manifest?.sessionId>0&&manifest?.samePinnedTools===true,'manifest-or-isolation-incomplete');
check(Array.isArray(manifest?.nativeVideoAdapters)&&manifest.nativeVideoAdapters.length>0,'os-adapter-missing');
check(manifest?.source?.A?.sha===lock.A.sha&&manifest?.source?.A?.tree===lock.A.tree&&manifest?.source?.B?.sha===lock.B.sha&&manifest?.source?.B?.tree===lock.B.tree,'manifest-source-mismatch');
check(manifest?.nativeExit?.A===0&&manifest?.nativeExit?.B===0,'native-failed');
check(hex(manifest?.driverHash,64),'driver-unverified');
let row0=null;
for(const [n,r] of [['A',a],['B',b]]){
 check(r?.schemaVersion===1&&r?.benchmark==='native-unpackaged-build-canvas-b0'&&r?.host?.platform==='win32'&&r?.host?.arch==='x64',n+':not-native-Windows');
 check(r?.artifact?.tree===lock[n].tree && r.artifact.commit===lock[n].sha && r.artifact.mode==='qa' && r.artifact.sourceChanges==='' && hex(r.artifact.sha256,64)&&hex(r.artifact.rendererAssetHash,64), n+':source-artifact');
 check(r?.protocol?.seed===571926&&r.protocol?.inputsPerGesture===600&&r.protocol?.fixedScheduleHz===60&&r.protocol?.dpr===1&&r.protocol?.softwareRenderingRequested===false&&r.protocol?.tracingEnabled===false,n+':protocol');
 check(r?.results?.length===1,n+':row-count'); const v=r?.results?.[0];
 check(v?.status==='passed'&&v?.phase==='complete'&&v?.scenario==='sparse'&&v?.count===1000&&v?.repetition===1,n+':behavior');
 check(v?.runtime?.actualWindow?.[0]===1280&&v?.runtime?.actualWindow?.[1]===800&&v?.runtime?.packaged===false&&v?.desktopFocusVerified===true&&v?.foregroundChecks?.length===6&&v.foregroundChecks.every(x=>x===true),n+':window-focus');
 check(v?.diskVerification?.independentReadOnlySqlite===true&&v?.diskVerification?.anchorMatch===true&&v?.diskVerification?.graphVersionMatch===true&&v?.reopened===true&&v?.asyncSave?.ok===true&&v?.diskVerification?.nodes===1000&&v?.diskVerification?.edges===v?.fixture?.edges,n+':disk');
 const renderer=v?.runtime?.webgl;
 const hardwareProof=typeof renderer==='string'&&/nvidia|amd|radeon|intel/i.test(renderer)&&!/swiftshader|llvmpipe|softpipe|warp|microsoft basic render|software raster|software adapter/i.test(renderer)&&v?.runtime?.gpuStatus?.gpu_compositing==='enabled'&&Array.isArray(v?.gpuAdapters)&&v.gpuAdapters.some(d=>d.active===true&&[0x10de,0x1002,0x8086].includes(d.vendorId)&&Number.isInteger(d.deviceId)&&manifest?.nativeVideoAdapters?.some?.(x=>x.vendorId===d.vendorId&&x.deviceId===d.deviceId));
 check(hardwareProof&&v?.gpuClass==='hardware-reported-not-physical-panel-proof',n+':hardware-not-confirmed');
 const acts={};
 for(const k of ['drag','pan','zoom']){
  const t=v?.actions?.[k];const raw=t?.rawFrameIntervalsMs,ts=t?.rawRafTimestampsMs,driver=t?.driver,input=t?.input;
  const evidence=Array.isArray(raw)&&Array.isArray(ts)&&Array.isArray(driver)&&Array.isArray(input)&&raw.length===t.samples&&raw.length>=300&&ts.length===raw.length+1&&ts.every((v,i)=>f(v)&&(!i||v>ts[i-1]))&&raw.every((v,i)=>f(v)&&v>0&&Math.abs(v-round(ts[i+1]-ts[i]))<.0001)&&driver.length===600&&driver.every((e,i)=>e&&f(e.sentMs)&&f(e.lateMs)&&f(e.acknowledgedMs)&&e.lateMs>=0&&e.sentMs>=0&&e.acknowledgedMs>=e.sentMs&&Math.abs(e.lateMs-Math.max(0,e.sentMs-i*1000/60))<=.02&&(!i||e.sentMs>=driver[i-1].sentMs))&&driver.at(-1).sentMs>=599*1000/60-2&&input.length===t.trustedInputCount&&input.length>=450&&input.every((e,i)=>e&&f(e.eventTimeMs)&&f(e.deliveredMs)&&f(e.x)&&f(e.y)&&(!i||e.deliveredMs>=input[i-1].deliveredMs)&&e.control===(k==='zoom')&&(k==='drag'||(f(e.dx)&&f(e.dy))))&&ts[0]>=input[0].deliveredMs&&ts.at(-1)<=input.at(-1).deliveredMs;
  const computed=evidence&&pct(driver.map(e=>e.lateMs),.95);
  const ok=evidence&&t.acceptedForComparison===true&&t.observedCommandCount===600&&t.driverLatenessP95Ms===computed&&computed<=1000/60&&t.p95Ms===pct(raw,.95)&&t.p99Ms===pct(raw,.99)&&!t.behaviorError;
  check(ok,n+':'+k+':sampling');acts[k]={validFrames:num(t?.samples),trustedInputs:num(t?.trustedInputCount),scheduleP95ms:num(t?.driverLatenessP95Ms),frameP95ms:num(t?.p95Ms),eligible:!!ok};
 }
 if(n==='A')row0=v;else {check(hex(v?.fixture?.sha256,64)&&v.fixture.sha256===row0?.fixture?.sha256,'fixture-mismatch');}
 arms.push({arm:n,source:hex(r?.artifact?.commit)?r.artifact.commit:null,tree:hex(r?.artifact?.tree)?r.artifact.tree:null,class:['software','unverified','hardware-reported-not-physical-panel-proof'].includes(v?.gpuClass)?v.gpuClass:'not-proven',gestures:acts,sqlite:v?.diskVerification?{independentReadOnlySqlite:v.diskVerification.independentReadOnlySqlite===true,anchorMatch:v.diskVerification.anchorMatch===true,graphVersionMatch:v.diskVerification.graphVersionMatch===true,nodes:num(v.diskVerification.nodes),edges:num(v.diskVerification.edges)}:null});
}
try{
 assert.deepEqual(a.host,b.host);assert.deepEqual(row0?.runtime,b.results?.[0]?.runtime);assert.deepEqual(row0?.gpuAdapters,b.results?.[0]?.gpuAdapters);
 const c=comparator.compare([a],[b]);assert.equal(c.comparisons.length,1);const row=c.comparisons[0];
 assert.equal(row.key,'sparse:1000');assert.deepEqual(row.n,[1,1]);assert.deepEqual(row.failed,[]);assert.deepEqual(row.problems,[]);
 for(const k of ['drag','pan','zoom']){assert.deepEqual(row.actions[k].notes,['exploratory: fewer than 7 independent trials per arm']);assert.equal(row.actions[k].comparable,false);assert.equal(row.actions[k].frameP95BaselineOverCandidate,null)}
}catch{errors.push('original-compared-scenes-or-settings-ineligible')}
const result={nativePreflight:errors.length?'blocked':'eligible-for-formal-repeats',formalAcceptance:false,reportedSpeedup:null,arms,errors};
if(outputPath)fs.writeFileSync(outputPath,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
else console.log(JSON.stringify(result,null,2));
if(errors.length)process.exitCode=1;

