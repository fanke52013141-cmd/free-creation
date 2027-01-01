'use strict'
// Exact product script wrapper for the hosted SOURCE-only native fixture. Original script
// bytes and original path/argv/module resolution are retained. No user computer or package.
const fs=require('node:fs'),path=require('node:path'),Module=require('node:module'),{createHash}=require('node:crypto'),assert=require('node:assert/strict')
const {smokeInstrument,projectOpenInstrument}=require('./startup-probe.cjs')
const root=path.resolve(__dirname,'../..'),pin=require('./product-pin.json')
assert.equal(process.platform,'win32');assert.equal(process.env.GITHUB_ACTIONS,'true')
assert.equal(process.env.RUNNER_ENVIRONMENT,'github-hosted');assert.equal(process.env.CANVAS_V2_ISOLATED_RUNNING,'1')
assert.equal(process.env.CANVAS_OWNER,'1')
assert(!process.env.CANVAS_AGENT_USE_REAL_MODELS)
assert(!process.env.CANVAS_LICENSE_DEV_BYPASS)
assert.equal(process.env.GITHUB_REF,'refs/heads/qa/af-d6-native-layout-'+pin.commit)
function exactProduct(rel){
 const file=path.join(root,rel),b=fs.readFileSync(file)
 const blob=createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex')
 if(blob!==pin.blobs[rel])throw Error('D6_STARTUP_PRODUCT_BLOB_MISMATCH')
 return {file,source:b.toString('utf8')}
}
function execute({file,source},transform){
 const m=new Module(file,module);m.filename=file;m.paths=Module._nodeModulePaths(path.dirname(file))
 m._compile(transform(source),file)
}
if(process.argv[2]==='gui')execute(exactProduct('scripts/qa-d6-smoke.cjs'),smokeInstrument)
else execute(exactProduct('scripts/acceptance/agent-flow-plan-native.cjs'),projectOpenInstrument)
