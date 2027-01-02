'use strict';
// Deliberate simulated launch failure, only to exercise generated row initialization.
// No product/electron start, no real services, no user files.
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict'),path=require('node:path'),cp=require('node:child_process'),os=require('node:os');
const original=process.argv[2];assert.ok(original);
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'driver-init-test-'));
(async ()=>{
 const generated=path.join(tmp,'test-driver.cjs');
 cp.execFileSync(process.execPath,[path.join(__dirname,'prepare-owner-b0-preflight.cjs'),original,generated]);
 let attempts=0,creates=0,cleanups=0,childEnv;
 const fakeProcess={platform:'win32',env:{GITHUB_ACTIONS:'true',RUNNER_ENVIRONMENT:'github-hosted',CANVAS_V2_ISOLATED_RUNNING:'1'}};
 const fakeModule={exports:{}};
 const fakeRequire=id=>{
  if(id==='playwright')return {_electron:{launch:async ({env})=>{attempts++;childEnv=env;throw new Error('SIMULATED_LAUNCH_FAILURE')}}};
  if(id==='electron')return 'synthetic-electron.exe';
  if(id==='node:fs/promises')return {...require(id),mkdtemp:async ()=>{creates++;return tmp;},rm:async ()=>{cleanups++;}};
  if(id.endsWith('canvas-perf-fixtures.cjs')||id.endsWith('qa-output.cjs'))return {};
  if(id.startsWith('node:'))return require(id);
  throw Error('UNEXPECTED_TEST_IMPORT');
 };
 const ctx={module:fakeModule,require:fakeRequire,process:fakeProcess,console};
 vm.runInNewContext(fs.readFileSync(generated,'utf8')+'\nmodule.exports.runRow=runRow;',ctx);
 const valid={build:'qa',software:false,sizes:[1000],scenarios:['sparse'],repeat:1,inputs:600,hz:60,seed:571926,appRoot:'synthetic',trace:null,screenshots:false};
 // Arrays constructed in caller realm still satisfy strict comparison through Node assert.
 await assert.rejects(fakeModule.exports.runRow({...valid,inputs:599},'sparse',1000,1,{}));
 assert.equal(attempts,0);assert.equal(creates,0);
 fakeProcess.env.CANVAS_LICENSE_DEV_BYPASS='1';
 await assert.rejects(fakeModule.exports.runRow(valid,'sparse',1000,1,{}));
 assert.equal(attempts,0);assert.equal(creates,0);
 delete fakeProcess.env.CANVAS_LICENSE_DEV_BYPASS;
 const row=await fakeModule.exports.runRow(valid,'sparse',1000,1,{hash:'fixture',bytes:1,edgeCount:333,recordCount:1});
 assert.equal(attempts,1);assert.equal(creates,1);assert.equal(cleanups,1);
 assert.equal(row.status,'failed');assert.equal(row.phase,'launch');assert.match(row.error,/SIMULATED_LAUNCH_FAILURE/);
 assert.equal(row.foregroundChecks.length,0);assert.ok(!('CANVAS_LICENSE_DEV_BYPASS' in childEnv));assert.ok(!('CANVAS_OWNER' in childEnv));
 console.log(JSON.stringify({driverInitializationControls:3,simulatedLaunches:1,realElectronRuns:0,cleanup:1}));
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>fs.rmSync(tmp,{force:true,recursive:true}));

