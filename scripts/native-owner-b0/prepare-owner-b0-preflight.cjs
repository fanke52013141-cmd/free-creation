'use strict';
// Generates a QA-only derivative of one locked repository test driver. No production files touched.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const sourcePath = process.argv[2], targetPath = process.argv[3];
assert(sourcePath && targetPath && sourcePath !== targetPath, 'source and distinct new destination required');
const raw = fs.readFileSync(sourcePath,'utf8').replace(/\r\n/g,'\n');
const blob = s => crypto.createHash('sha1').update('blob '+Buffer.byteLength(s)+'\0').update(s).digest('hex');
const h = s => crypto.createHash('sha256').update(s).digest('hex');
assert.equal(blob(raw),'4103930e44b13ece490f2b93a48b865e3168d343','unknown B0 source');
let out = raw;
function replace(before,after) {
  assert.equal(out.split(before).length,2,'unexpected/k-times replacement');
  out = out.replace(before, () => after);
}
replace("LOCALAPPDATA: join(dir, 'local'), CANVAS_LICENSE_DEV_BYPASS: '1' }", "LOCALAPPDATA: join(dir, 'local') }");
replace("  const dir = await mkdtemp(join(tmpdir(), 'canvas-b0-'))", [
"  assert.equal(process.platform, 'win32', 'Windows QA only')",
"  assert.equal(process.env.GITHUB_ACTIONS, 'true')",
"  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted')",
"  assert.equal(process.env.CANVAS_V2_ISOLATED_RUNNING, '1', 'must run inside original isolated QA wrapper')",
"  assert.equal(opts.build, 'qa', 'only pre-built project-authorized personal QA edition')",
"  assert.equal(opts.software, false, 'do not request software mode silently')",
"  assert.equal(opts.sizes.length, 1); assert.equal(opts.sizes[0], 1000)",
"  assert.equal(opts.scenarios.length,1); assert.equal(opts.scenarios[0],'sparse'); assert.equal(opts.repeat,1)",
"  assert.equal(opts.inputs,600); assert.equal(opts.hz,60); assert.equal(opts.seed,571926)",
"  assert.ok(!opts.trace && !opts.screenshots)",
"  assert.ok(!Object.keys(process.env).some(k => /^(?:CANVAS_(?:LICENSE|COMMERCIAL|OWNER|DISTRIBUTION|BUILD_PROFILE|AGENT_PROBE)|CS_LICENSE|ELECTRON_(?:RUN_AS_NODE|RENDERER_URL|OVERRIDE_DIST_PATH)|NODE_OPTIONS|NODE_PATH|.*API_KEY$)/i.test(k)), 'non-isolated environment')",
"  const dir = await mkdtemp(join(tmpdir(), 'canvas-b0-'))"
].join('\n'));
replace("  let app, page, cdp, tracing = false",["  let app, page, cdp, tracing = false",
"  const assertForeground = async () => {",
"    const ok = await app.evaluate(({ BrowserWindow }) => { const ws=BrowserWindow.getAllWindows(); return ws.length===1 && ws[0].isFocused() && ws[0].isVisible() && !ws[0].isMinimized() })",
"    assert.equal(ok, true, 'native window not in foreground')",
"    assert.ok(await page.evaluate(()=>document.visibilityState==='visible' && document.hasFocus()), 'not a visible focused document')",
"    row.foregroundChecks.push(true)",
"  }"].join('\n'));
replace("}, status: 'running', phase: 'launch', pageErrors: []", "}, status: 'running', phase: 'launch', pageErrors: [], foregroundChecks: []");
replace("      row.actions[kind] = await verifyGesture(kind, page, cdp, opts)",["      await assertForeground()", "      row.actions[kind] = await verifyGesture(kind, page, cdp, opts)", "      await assertForeground()"].join('\n'));
replace("    row.reopened = true", [
"    row.reopened = true",
"    const dbFile = join(dir, 'data', 'app.db')",
"    assert.match(id,/^[a-zA-Z0-9_-]+$/)",
"    const f = JSON.parse(await readFile(join(dir,'data','projects',id,'project.json'),'utf8'))",
"    const savedAnchor = f.nodes.find(n=>n.id===ANCHOR)",
"    assert.deepEqual({x:savedAnchor.x,y:savedAnchor.y,nodes:f.nodes.length,edges:f.edges.length},disk)",
"    const node24 = process.env.CANVAS_V2_NODE24_PATH",
"    assert.ok(node24, 'isolated Node24 required for read-only cross-process SQLite verification')",
"    const sql = \"const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1],{readOnly:true});const r=db.prepare('SELECT graph_version FROM projects WHERE id=? AND deleted=0').get(process.argv[2]);db.close();process.stdout.write(JSON.stringify(r??null))\"",
"    const indexRow = JSON.parse(execFileSync(node24,['--no-warnings','-e',sql,dbFile,id],{encoding:'utf8',timeout:15000}))",
"    assert.equal(indexRow?.graph_version,f.meta.graphVersion,'fresh SQLite reader and persisted snapshot version differ')",
"    assert.ok(indexRow.graph_version>row.seedVersion)",
"    row.diskVerification = {independentReadOnlySqlite:true,graphVersionMatch:true,anchorMatch:true,nodes:disk.nodes,edges:disk.edges}"
].join('\n'));
replace("    row.phase = 'complete'", [
"    const gpu = await app.evaluate(async ({app}) => {const x=await app.getGPUInfo('complete');return (x.gpuDevice||[]).map(d=>({active:d.active===true,vendorId:d.vendorId,deviceId:d.deviceId}))})",
"    const activeHardware=gpu.some(d=>d.active && [0x10de,0x1002,0x8086].includes(d.vendorId))",
"    const renderer=row.runtime.webgl||''",
"    const software=/swiftshader|llvmpipe|softpipe|warp|microsoft basic render|software raster|software adapter/i.test(renderer)",
"    const composited=row.runtime.gpuStatus.gpu_compositing==='enabled'",
"    row.gpuClass=software ? 'software' : (activeHardware && renderer && composited && /nvidia|amd|radeon|intel/i.test(renderer) ? 'hardware-reported-not-physical-panel-proof' : 'unverified')",
"    row.gpuAdapters=gpu",
"    row.desktopFocusVerified = row.foregroundChecks.length === 6 && row.foregroundChecks.every(Boolean)",
"    row.phase = 'complete'"
].join('\n'));
const fn = (s,start,end) => s.slice(s.indexOf(start),s.indexOf(end,s.indexOf(start)));
for(const [start,end] of [['function metrics(', 'async function waitFor('],['async function verifyGesture(', 'async function runRow(']]) {
 assert.ok(raw.includes(start) && raw.includes(end)); assert.equal(fn(out,start,end),fn(raw,start,end)); }
new vm.Script(out);
assert(!out.includes("CANVAS_LICENSE_DEV_BYPASS: '1'"));
fs.writeFileSync(targetPath,out,{flag:'wx',mode:0o600});
console.log(JSON.stringify({sourceBlob:blob(raw),sourceSHA256:h(raw),driverSHA256:h(out),gatesUnmodified:true,licensingChangesToProduct:0}));
