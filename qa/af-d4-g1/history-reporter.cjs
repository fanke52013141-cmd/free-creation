'use strict'
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process')
const {createHash}=require('node:crypto')
const parent='83a183d2adcbb6792207e88ca625903247689274'
const prefix='D4 synthetic real SQLite/SDK role revision and '
const cases=['A','afterA','afterB','afterProjection','race','history','current_gate','json_contract']
const fields=['name','nameStr','code','message','stack','stackStr','stacks','cause','actual','expected','diff','operator','type','frame','showDiff','errno','syscall']
const classes=['Error','TypeError','AssertionError','ReferenceError','RangeError','ZodError','SqliteError','AccessFailure','AggregateError','SyntaxError','DOMException','VitestError','SystemError','TestError','AbortError','TimeoutError']
const fixedStates=['projected','cancelled','completed','failed','unknown','previewed','unchanged','published','decision_saved']
const fixedOps=['toBe','toEqual','toMatchObject','toHaveLength','toHaveProperty','strictEqual','deepStrictEqual','Object.is','deepEqual']
const bounded=x=>Math.min(50,Math.max(0,Number(x)||0))
const text=x=>typeof x==='string'?x.slice(0,150000):''
const clean=x=>x.replace(/\x1b\[[0-9;]*m/g,'').replaceAll('\\','/')
const uniq=a=>[...new Set(a)]
const knownTable=['flow_stage_send_grants','flow_stage_branches','flow_stage_revisions','local_agent_operations','flow_agent_responses','settings','projects']
let cached
function sourceMeta(){
 if(cached)return cached
 // Only tracked PUBLIC code in the pinned tree can supply a path or error enum to this reporter.
 const paths=cp.execFileSync('git',['ls-tree','-r','--name-only',parent,'--','src','test','packages'],{encoding:'utf8'}).trim().split('\n').filter(s=>/^(?:src|test|packages)\/[a-zA-Z0-9@_./-]+\.[cm]?[jt]sx?$/.test(s))
 const codes=new Set(['EACCES','EPERM','ENOENT','EINVAL','EBUSY','ENOTDIR','EISDIR','EEXIST','ETIMEDOUT','ECONNRESET','SQLITE_ERROR','SQLITE_BUSY','SQLITE_CONSTRAINT','SQLITE_READONLY','SQLITE_CANTOPEN','ENAMETOOLONG'])
 const enums=cp.execFileSync('git',['grep','-hoE',"[\x27\x22][A-Z]{2,}[A-Z0-9]*(_[A-Z0-9]+)+[\x27\x22]",parent,'--','src/main/agent-flow','src/main/agent-access','src/main/store','src/shared/agent-flow','src/shared/agent-access'],{encoding:'utf8',maxBuffer:4*1024*1024})
 for(const k of enums.split(/\r?\n/))if(k.length>2)codes.add(k.slice(1,-1))
 return cached={files:new Set(paths),codes}
}
function classify(e,meta=sourceMeta(),depth=0){
 if(!e||typeof e!=='object')return {kind:'non-object'}
 const values=fields.filter(k=>Object.hasOwn(e,k))
 const merge=clean(['stack','stackStr','message','frame','diff','actual','expected','code','name','nameStr'].map(k=>text(e[k])).join('\n'))
 const tokens=s=>uniq(clean(s).match(/\b[A-Z][A-Z0-9_]{2,95}\b/g)||[]).filter(x=>meta.codes.has(x)).slice(0,15)
 const status=s=>fixedStates.filter(x=>new RegExp('\\b'+x+'\\b').test(s))
 const errors=tokens(merge)
 const type=classes.find(c=>[e.name,e.nameStr,e.type].includes(c))??'other'
 const frames=[]
 const add=(raw,l,c)=>{
  const f=clean(text(raw)).replace(/^.*?\/(?=(?:src|test|packages)\/)/,'').replace(/\?.*$/,'')
  if(!meta.files.has(f)||!(Number.isInteger(l)&&l>0&&l<40000)||!(Number.isInteger(c)&&c>=0&&c<100000))return
  const ent={file:f,line:l,column:c};if(frames.length<20&&!frames.some(a=>a.file===f&&a.line===l&&a.column===c))frames.push(ent)
 }
 for(const f of Array.isArray(e.stacks)?e.stacks:[]){if(f&&typeof f==='object')add(f.file,Number(f.line),Number(f.column))}
 for (const h of merge.matchAll(/((?:src|test|packages)\/[A-Za-z0-9@_.\/-]+?\.[cm]?[jt]sx?)(?::|\?[^\s():]{0,120}:)(\d{1,5}):(\d{1,6})/g))add(h[1],Number(h[2]),Number(h[3]))
 const valuesOf=v=> typeof v==='string'?{valueType:'text',codes:tokens(v),states:status(v)}:v===null?{valueType:'null'}:typeof v==='object'?{valueType:Array.isArray(v)?'array':'object',codes:tokens([v.code,v.error?.code].filter(x=>typeof x==='string').join(' ')),states:fixedStates.filter(x=>x===v.state||x===v.status)}:{valueType:['number','boolean','undefined'].includes(typeof v)?typeof v:'other'}
 // Only fixed classifications, no content excerpt, arbitrary key or local path is exported.
 const categories=[['missing-module',/cannot find module|failed to resolve|ERR_MODULE_NOT_FOUND/i],['missing-export',/No .+ export is defined|is not a function/i],['mock',/\[vitest\]|vi\.mocked|mocked? module/i],['sql-table',/no such table/i],['sql-column',/no such column/i],['sql-constraint',/constraint failed/i],['filesystem',/no such file|operation not permitted|access is denied|not allowed|permission denied/i],['timeout',/timed out|timeout of/i],['assertion',/assertionerror|expected .* to /i],['serialization',/could not be cloned|cannot serialize|cyclic|circular structure/i],['sourcemap',/source.?map/i],['js-type',/cannot read properties|is not defined|not a constructor/i],['sealed-path',/PATH_NOT_ALLOWED/i]]
 const out={kind:type,fields:values,structuredStackLength:bounded(Array.isArray(e.stacks)?e.stacks.length:0),messagePresent:!!text(e.message),stackPresent:!!(text(e.stack)||text(e.stackStr)),codes:errors,classes:categories.filter(([,re])=>re.test(merge)).map(([n])=>n),frames,operator:fixedOps.includes(e.operator)?e.operator:null,actual:valuesOf(e.actual),expected:valuesOf(e.expected),table:/no such table|no such column/i.test(merge)?knownTable.filter(x=>merge.includes(x)):[]}
 if(depth===0&&e.cause)out.cause=classify(e.cause,meta,1)
 return out
}
class Reporter{
 onTestCaseResult(t){
  if(!process.env.AF_QA_STRUCTURED_OUT||!cases.some(k=>t.name===prefix+k))return
  const x=t.result(), k=t.name.slice(prefix.length),errors=Array.isArray(x.errors)?x.errors.slice(0,4):[]
  const record={case:k,state:['passed','failed'].includes(x.state)?x.state:'other',errors:errors.map(e=>classify(e))}
  fs.appendFileSync(process.env.AF_QA_STRUCTURED_OUT,JSON.stringify(record)+'\n')
 }
}
module.exports=Reporter
module.exports.classify=classify
module.exports.selfTest=()=>{
 const assert=require('node:assert/strict'), f='src/main/store/projects.ts',redact='sensitive-local-canary'
 const meta={files:new Set([f]),codes:new Set(['PATH_NOT_ALLOWED','WORKSPACE_FORBIDDEN','ENOENT'])}
 const a=classify({message:'PATH_NOT_ALLOWED '+redact,stack:'Error: ./'+f+':15:19',stacks:[{file:'D:\\private\\'+redact+'\\'+f.replaceAll('/','\\'),line:2,column:3}],name:'AccessFailure',actual:{status:'failed',error:{code:'WORKSPACE_FORBIDDEN',body:redact}},expected:'projected '+redact,diff:'',cause:{message:'ENOENT '+redact,custom:redact}},meta)
 assert.deepEqual(a.frames,[{file:f,line:2,column:3},{file:f,line:15,column:19}]);assert.equal(a.kind,'AccessFailure');assert.deepEqual(a.codes,['PATH_NOT_ALLOWED']);assert.deepEqual(a.actual.codes,['WORKSPACE_FORBIDDEN']);assert.deepEqual(a.expected.states,['projected']);assert.deepEqual(a.cause.codes,['ENOENT']);assert.ok(!JSON.stringify(a).includes(redact))
}
if(require.main===module){module.exports.selfTest();console.log('structured-controls: pass')}
