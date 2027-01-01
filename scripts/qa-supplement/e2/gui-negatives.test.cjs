'use strict'
// Pure checker negative controls only; these are not GUI evidence.
const {test}=require('node:test'),a=require('node:assert/strict')
const {weakFields,asrFields,proofOK,safeProof,labels}=require('./gui-negatives.cjs')
const good=fs=>Object.fromEntries(fs.map(k=>[k,true]))
const row=(kind,facts)=>({event:'e2-gui-contract-observation',kind,facts})
for(const [kind,fields] of [['weak-publication',weakFields],['exclusive-before-first-step',asrFields]]){
 test('exact checker positives: '+kind,()=>a.ok(proofOK(kind,good(fields))))
 for (const k of fields) test(kind+' needs observed '+k,()=>{const f=good(fields);f[k]=false;a.equal(proofOK(kind,f),false);delete f[k];a.equal(proofOK(kind,f),false)})
 test('forbid private additions to '+kind,()=>a.equal(proofOK(kind,{...good(fields),unrelated:123}),false))
}
test('name-only, duplicates, swapped facts, or wrong event cannot be receipts',()=>{
 let w=row('weak-publication',good(weakFields)),s=row('exclusive-before-first-step',good(asrFields))
 for(const invalid of [[w,w,s],[w,{...s,kind:w.kind}],[{...w,facts:s.facts},s],[w,{...s,event:'CHECK_PASS'}],labels.map(label=>({event:'CHECK_PASS',label})),[]])a.ok(!safeProof(invalid).every(v=>v.observed))
 a.equal(safeProof([w,s]).filter(x=>x.observed).length,2)
})

test('safe projection exposes individual booleans only, and never guesses a missing witness',()=>{
 const w=row('weak-publication',{...good(weakFields),unexpected:'MUST_NOT_ESCAPE'})
 const [a0,a1]=safeProof([w]);a.equal(a0.observed,false);a.deepEqual(a0.facts,good(weakFields));a.equal(a1.facts,null);a.ok(!JSON.stringify([a0,a1]).includes('MUST_NOT_ESCAPE'))
})

test('both isolated GUI probes resolve their scoped helpers, and a broken helper is caught',()=>{
 const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module')
 const {Linter}=createRequire(path.join(process.cwd(),'package.json'))('eslint')
 const driver=fs.readFileSync(path.join(__dirname,'gui-negatives.cjs'),'utf8')
 const verify=s=>new Linter().verify(s,{languageOptions:{ecmaVersion:'latest',sourceType:'commonjs',globals:{structuredClone:'readonly'}},rules:{'no-undef':'error'}})
 a.deepEqual(verify(driver),[])
 const mutated=driver.replace('before=await runIds()','before=await unboundLedgerForNegativeControl()')
 a.notEqual(mutated,driver);a.ok(verify(mutated).some(m=>m.ruleId==='no-undef'&&m.message.includes('unboundLedgerForNegativeControl')))
})

test('current product FlowRow renders the exact insertion and edit labels used by the GUI driver',()=>{
 const fs=require('node:fs'),path=require('node:path'),{createRequire}=require('node:module')
 const root=process.cwd(),dep=createRequire(path.join(root,'package.json')),esbuild=createRequire(dep.resolve('vite/package.json'))('esbuild')
 const base=path.join(root,'node_modules','.cache');fs.mkdirSync(base,{recursive:true})
 const temp=fs.mkdtempSync(path.join(base,'qa-flow-row-')),output=path.join(temp,'flow-row.cjs')
 try{
  esbuild.buildSync({absWorkingDir:root,entryPoints:['src/renderer/src/canvas/FlowRow.tsx'],outfile:output,bundle:true,packages:'external',platform:'node',format:'cjs',loader:{'.css':'empty'},jsx:'automatic',logLevel:'silent'})
  const name='test-row',react=dep('react'),html=dep('react-dom/server').renderToStaticMarkup(react.createElement(require(output).FlowRow,{name}))
  const {JSDOM}=dep('jsdom'),doc=new JSDOM(html).window.document,article=doc.querySelector('article')
  a.ok(article);const names=[...article.querySelectorAll('button')].map(b=>b.getAttribute('aria-label'))
  a.equal(names.filter(v=>v==='插入 '+name).length,1);a.equal(names.filter(v=>v===require('./gui-negatives.cjs').editActionName(name)).length,1)
 }finally{fs.rmSync(temp,{recursive:true,force:true})}
})
test('asset witnesses require the document-source asset type, matching node/ID and its projected output',()=>{
 const {assetType,sourceOK}=require('./gui-negatives.cjs')
 for (const kind of ['audio','video']){
  const type=assetType(kind), n={nodeId:'n',type,contentKind:'media',mediaId:'a'}, o={nodeId:'n',nodeType:type,outputSource:'document',outputs:[{portId:'out-'+kind,kind,mediaId:'a'}]}
  a.equal(type,kind==='audio'?'audio':'video-asset');a.ok(sourceOK(n,o,kind,'a'))
  for(const [badN,badO,id] of [[{...n,type:'video'},o,'a'],[n,{...o,outputSource:'run'},'a'],[n,{...o,outputs:[]},'a'],[n,{...o,nodeId:'x'},'a'],[n,o,'b']])a.equal(sourceOK(badN,badO,kind,id),false)
 }
})
test('absent or malformed output fields and partial outputs never count as zero outputs',()=>{
 const {hasNoOutputs}=require('./gui-negatives.cjs'),base={outputValues:null,outputSummary:[]}
 for(const ok of [base,{...base,outputValues:{}},{...base,partialOutputs:{}}])a.ok(hasNoOutputs(ok))
 for(const bad of [{outputSummary:[]},{outputValues:{}},{...base,outputValues:'bad'},{...base,partialOutputs:{x:1}},{...base,outputSummary:[{}]}])a.equal(hasNoOutputs(bad),false)
})
