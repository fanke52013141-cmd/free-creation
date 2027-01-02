'use strict';
// Only selected synthetic timing/geometry/device evidence. Never publish exception strings or logs.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const [raw,out]=process.argv.slice(2);
const nums=xs=>Array.isArray(xs)?xs.filter(Number.isFinite):[];
const num=v=>Number.isFinite(v)?v:null;
const bool=v=>v===true;
const digest=v=>typeof v==='string'&&/^[a-f0-9]{40,64}$/.test(v)?v:null;
const enumValue=(v,set)=>set.includes(v)?v:null;
const version=v=>typeof v==='string'&&/^(?:v)?\d+(?:\.\d+){1,4}$/.test(v)?v:null;
const textHash=v=>typeof v==='string'?crypto.createHash('sha256').update(v).digest('hex'):null;
const rect=o=>o?Object.fromEntries(['x','y','width','height'].map(k=>[k,num(o[k])])):null;
const geom=o=>o?{viewport:rect(o.viewport),cssViewport:{width:num(o.cssViewport?.width),height:num(o.cssViewport?.height),dpr:num(o.cssViewport?.dpr),visible:enumValue(o.cssViewport?.visible,['visible','hidden'])},visibleCardIdsHash:Array.isArray(o.visibleCardIds)?textHash(JSON.stringify(o.visibleCardIds)):null,visibleCardCount:Array.isArray(o.visibleCardIds)?o.visibleCardIds.length:null,anchor:rect(o.anchor),reference:rect(o.reference),realEdges:num(o.actualVisibleEdgePaths),mountedCards:num(o.mountedCards),dormantCards:num(o.dormantCards)}:null;
const maps=(xs,keys)=>Array.isArray(xs)?xs.map(o=>Object.fromEntries(keys.map(k=>[k,num(o?.[k])]))):[];
for(const arm of ['A','B']){
 const p=path.join(raw,arm+'.json');if(!fs.existsSync(p))continue;
 const bytes=fs.readFileSync(p),r=JSON.parse(bytes);
 const v=Array.isArray(r.results)?r.results[0]:null;
 const rt=v?.runtime;
 const rec={rawSha256:crypto.createHash('sha256').update(bytes).digest('hex'),schemaVersion:num(r.schemaVersion),benchmark:enumValue(r.benchmark,['native-unpackaged-build-canvas-b0']),artifact:{commit:digest(r.artifact?.commit),tree:digest(r.artifact?.tree),sha256:digest(r.artifact?.sha256),rendererAssetHash:digest(r.artifact?.rendererAssetHash),mode:enumValue(r.artifact?.mode,['qa']),sourceClean:r.artifact?.sourceChanges===''},
 protocol:{seed:num(r.protocol?.seed),hz:num(r.protocol?.fixedScheduleHz),inputs:num(r.protocol?.inputsPerGesture),softwareRequested:bool(r.protocol?.softwareRenderingRequested),tracing:bool(r.protocol?.tracingEnabled)},
 system:{platform:enumValue(r.host?.platform,['win32']),arch:enumValue(r.host?.arch,['x64']),release:version(r.host?.release),cpuHash:textHash(r.host?.cpu),memory:num(r.host?.ramBytes),cpuCount:num(r.host?.cpuCountVisible),node:version(r.host?.node)},rowCount:Array.isArray(r.results)?r.results.length:0};
 if(v){
 const safePhase=['launch','seed','open','drag','pan','zoom','save','reopen','complete'];
 rec.row={status:['passed','failed','running'].includes(v.status)?v.status:'unknown',phase:safePhase.includes(v.phase)?v.phase:'unknown',fixture:{sha256:digest(v.fixture?.sha256),edges:num(v.fixture?.edges),records:num(v.fixture?.records)},count:num(v.count),runtime:rt?{electron:version(rt.electron),chromium:version(rt.chromium),window:nums(rt.actualWindow),webglHash:textHash(rt.webgl),compositing:enumValue(rt.gpuStatus?.gpu_compositing,['enabled','disabled','unavailable','software_only','enabled_on']),packaged:rt.packaged===true}:null,gpuAdapters:Array.isArray(v.gpuAdapters)?v.gpuAdapters.map(d=>({active:bool(d.active),vendorId:num(d.vendorId),deviceId:num(d.deviceId)})):[],gpuClass:enumValue(v.gpuClass,['software','unverified','hardware-reported-not-physical-panel-proof']),focusChecks:Array.isArray(v.foregroundChecks)?v.foregroundChecks.map(bool):[],diskVerification:v.diskVerification?{nodeCount:num(v.diskVerification.nodes),edgeCount:num(v.diskVerification.edges),anchorMatch:bool(v.diskVerification.anchorMatch),graphVersionMatch:bool(v.diskVerification.graphVersionMatch),independentReadOnlySqlite:bool(v.diskVerification.independentReadOnlySqlite)}:null,reopened:bool(v.reopened),openMs:num(v.firstInteractiveMs),saveMs:num(v.asyncSave?.ms),pageErrorCount:Array.isArray(v.pageErrors)?v.pageErrors.length:0,initialSurface:geom(v.initialSurface),actions:{}};
 for(const k of ['drag','pan','zoom']){
 const t=v.actions?.[k];if(!t)continue;
 const facts=t.facts;
 rec.row.actions[k]={accepted:bool(t.acceptedForComparison),samples:num(t.samples),observed:num(t.observedCommandCount),trusted:num(t.trustedInputCount),rafP95:num(t.p95Ms),rafP99:num(t.p99Ms),lateP95:num(t.driverLatenessP95Ms),intervals:nums(t.rawFrameIntervalsMs),timestamps:nums(t.rawRafTimestampsMs),driver:maps(t.driver,['sentMs','lateMs','acknowledgedMs']),input:Array.isArray(t.input)?maps(t.input,['eventTimeMs','deliveredMs','rafMs','x','y','dx','dy']).map((x,i)=>({...x,control:bool(t.input[i].control)})):[],facts:facts?{before:geom(facts.before),after:geom(facts.after),point:rect(facts.point),...Object.fromEntries(['dx','dy','refDx','refDy','zoom','cameraTransformChanges'].map(k=>[k,num(facts[k])])),cameraScaleRange:nums(facts.cameraScaleRange)}:null};
 }}
 fs.writeFileSync(path.join(out,arm+'-numeric.json'),JSON.stringify(rec,null,2)+'\n',{flag:'wx'});
}
