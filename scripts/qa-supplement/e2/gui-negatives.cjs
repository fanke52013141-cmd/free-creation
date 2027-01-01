'use strict'
// The only interactive test operations are normal renderer controls. CLI sets up
// synthetic in-project fixtures and reads receipts; it never publishes the bad
// manifest or starts the ASR run. No authorization dialog may be answered here.
const a=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path')
const labels=['E2/GUI/weakened-required-publication','E2/GUI/exclusive-ASR-before-first-step']
const weakFields=['validPositive','wasRequired','unchecked','inputDiagnostic','stillEditing','onlyOriginal','originalUnchanged','runsUnchanged']
const asrFields=['audioAsset','videoAsset','audioWired','videoWired','twoLocalNodes','onlySecondAmbiguous','singleNewRun','sameInstance','inputPhase','secondFailed','exclusive','noSteps','noOutputs']
const editActionName=name=>'编辑内部节点 '+name
const assetType=kind=>kind==='audio'?'audio':kind==='video'?'video-asset':null
function sourceOK(n,out,kind,mediaId){
 const type=assetType(kind)
 return Boolean(type&&n&&n.type===type&&n.contentKind==='media'&&n.mediaId===mediaId&&out?.nodeId===n.nodeId&&out.nodeType===type&&out.outputSource==='document'&&out.outputs?.some(v=>v.portId==='out-'+kind&&v.kind===kind&&v.mediaId===mediaId))
}
function hasNoOutputs(run){
 const empty=o=>o!==null&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).length===0
 return Boolean(run&&Object.hasOwn(run,'outputValues')&&(run.outputValues===null||empty(run.outputValues))&&Array.isArray(run.outputSummary)&&run.outputSummary.length===0&&(!Object.hasOwn(run,'partialOutputs')||empty(run.partialOutputs)))
}
function proofOK(kind,data){
 const fields=kind==='weak-publication'?weakFields:kind==='exclusive-before-first-step'?asrFields:null
 return Boolean(fields&&data&&Object.keys(data).length===fields.length&&fields.every(k=>Object.hasOwn(data,k)&&data[k]===true))
}
function safeProof(rows){
 return ['weak-publication','exclusive-before-first-step'].map(kind=>{
  const records=rows.filter(r=>r.event==='e2-gui-contract-observation'&&r.kind===kind)
  const f=records.length===1?records[0].facts:null, fields=kind==='weak-publication'?weakFields:asrFields
  // Project the measured facts individually; never release identities, strings or fixture contents.
  return {kind,observed:records.length===1&&proofOK(kind,f),facts:f?Object.fromEntries(fields.map(k=>[k,f[k]===true])):null}
 })
}
async function checkGUI({page,rid,setup,one,ok,bound,patch,guiRun,readGraph,project,source,dir,milestone,persist,reveal}){
 const record=(kind,facts)=>{a.equal(proofOK(kind,facts),true,'contract witness incomplete');persist({event:'e2-gui-contract-observation',kind,facts})}
 const runIds=async()=> (await ok('composite.run.list',{projectId:project(),limit:100})).map(r=>r.id).sort()
 async function weak(){
 await setup(rid('e2','weak-editor'))
 const old=one(rid('crop','required-ui'),'image-crop',await ok('node.type.get',{typeId:'image-crop',includeInputContracts:true}))
 a.equal(old.inputs[0].required,true);await ok('composite.publish',{manifest:old})
 const get=()=>ok('composite.get',{capabilityId:old.capabilityId,version:'1.0'})
 const vers=async()=> (await ok('composite.version.list',{capabilityId:old.capabilityId})).map(v=>v.version)
 const original=await get(), before=await runIds();a.deepEqual(await vers(),['1.0']);a.match(original.contentHash,/^(?:sha256:)?[0-9a-f]{64}$/)
 await milestone(labels[0],async()=>{
  const list=page.locator('.workflow-panel')
  if(!await list.isVisible())await page.getByRole('button',{name:'打开节点流',exact:true}).click()
  await list.getByRole('textbox',{name:'搜索节点流',exact:true}).fill(old.name)
  const row=list.getByRole('article').filter({has:page.getByRole('button',{name:'插入 '+old.name,exact:true})})
  await row.waitFor({state:'visible'});await row.hover()
  await row.getByRole('button',{name:editActionName(old.name),exact:true}).click()
  await page.getByTestId('nf-save-open').click()
  const dialog=page.getByRole('dialog',{name:'保存节点流',exact:true})
  const port=dialog.locator('.wf-save-port').filter({has:page.getByTestId('save-port-in-image')})
  const box=port.getByRole('checkbox',{name:'必填',exact:true});a.equal(await box.count(),1)
  const wasRequired=await box.isChecked();await box.uncheck();const unchecked=!(await box.isChecked())
  await dialog.getByRole('button',{name:'发布新版本',exact:true}).click()
  const diagnostic=dialog.getByRole('alert');await diagnostic.waitFor({state:'visible'})
  const msg=await diagnostic.innerText(),inputDiagnostic=/必填输入\s*in-image\s*没有(?:可消费)?来源/.test(msg)
  const end=await get()
  record('weak-publication',{validPositive:original.manifest.inputs[0].required===true,wasRequired,unchecked,inputDiagnostic,stillEditing:await dialog.isVisible(),onlyOriginal:JSON.stringify(await vers())==='["1.0"]',originalUnchanged:end.contentHash===original.contentHash&&end.manifest.inputs[0].required===true,runsUnchanged:JSON.stringify(await runIds())===JSON.stringify(before)})
  await dialog.getByRole('button',{name:'返回编辑',exact:true}).click()
  await page.getByRole('group',{name:'节点流编辑动作'}).getByRole('button',{name:'取消',exact:true}).click()
  await page.locator('.composite-canvas-overlay').waitFor({state:'detached'})
 })
 }
 async function exclusive(){
  // A previous assertion may have failed. Exit only via cancel/close controls,
  // never accept a dialog, before switching to the independent ASR project.
  const openSave=page.getByRole('dialog',{name:'保存节点流',exact:true})
  if(await openSave.isVisible())await openSave.getByRole('button',{name:'返回编辑',exact:true}).click()
  const editing=page.getByRole('group',{name:'节点流编辑动作'})
  if(await editing.isVisible())await editing.getByRole('button',{name:'取消',exact:true}).click()
  if(await page.locator('.workflow-panel').isVisible())await page.getByRole('button',{name:'关闭面板',exact:true}).click()
 await setup(rid('e2','exclusive-gui'))
 const m=one(rid('e2','exclusive-local-ui'),'asr-subtitle',await ok('node.type.get',{typeId:'asr-subtitle',includeInputContracts:true}))
 m.graph.nodes=['first','second'].map(id=>({...structuredClone(m.graph.nodes[0]),id,config:JSON.stringify({backend:'local'})}))
 m.inputs=['audio','video'].map(type=>({id:type,label:type,type,required:false,cardinality:'one',targets:type==='audio'?[{nodeId:'first',portId:'in-audio'},{nodeId:'second',portId:'in-audio'}]:[{nodeId:'second',portId:'in-video'}]}))
 m.outputs=[{id:'caption',label:'caption',type:'text',required:true,cardinality:'one',source:{nodeId:'first',portId:'out-text'}}]
 await ok('composite.publish',{manifest:m});const stored=(await ok('composite.get',{capabilityId:m.capabilityId,version:'1.0'})).manifest
 const node=await bound(m.capabilityId,false), mediaNodes={},mediaIds={}
 for (const [kind,file,y] of [['audio','A-SPEECH.wav',390],['video','V-AV.mp4',740]]){
  const dst=path.join(dir,'agent-exports',file);fs.mkdirSync(path.dirname(dst),{recursive:true});fs.copyFileSync(path.join(source,'qa-fixtures/media',kind,file),dst)
  const asset=await ok('media.import',{projectId:project(),filePath:dst,name:file});a.equal(asset.kind,kind);mediaIds[kind]=asset.mediaId
  const add=await patch([{action:'node.create',ref:kind,nodeType:assetType(kind),title:'测试素材 '+kind,x:40,y,media:{mediaId:asset.mediaId}}])
  const src=add.created.find(o=>o.ref===kind).nodeId;mediaNodes[kind]=src
  await patch([{action:'edge.create',from:{nodeId:src,portId:'out-'+kind},to:{nodeId:node,portId:'in-'+kind}}])
 }
 await milestone(labels[1],async()=>{
  const graph=await readGraph(),before=await runIds()
  const has=kind=>graph.edges.some(e=>e.from.nodeId===mediaNodes[kind]&&e.from.portId==='out-'+kind&&e.to.nodeId===node&&e.to.portId==='in-'+kind)
  const sourceFact=async kind=>sourceOK(graph.nodes.find(n=>n.nodeId===mediaNodes[kind]),await ok('output.get',{projectId:project(),nodeId:mediaNodes[kind]}),kind,mediaIds[kind])
  const audioAsset=await sourceFact('audio'),videoAsset=await sourceFact('video'),audioWired=has('audio'),videoWired=has('video')
  a.ok(audioAsset&&videoAsset&&audioWired&&videoWired)
  const canvasCard=page.locator('.node-card-wrap[data-node-id="'+node+'"]');await reveal(page,canvasCard,{samples:[]})
  const receipt=await guiRun(node,m),run=receipt.run
  const idsAfter=await runIds(),newIds=idsAfter.filter(k=>!before.includes(k))
  const targets=stored.inputs.map(p=>p.targets.map(t=>t.nodeId+':'+t.portId).sort().join(','))
  record('exclusive-before-first-step',{audioAsset,videoAsset,audioWired,videoWired,twoLocalNodes:stored.graph.nodes.length===2&&stored.graph.nodes.every(n=>n.nodeType==='asr-subtitle'&&JSON.parse(n.config).backend==='local'),onlySecondAmbiguous:targets.includes('first:in-audio,second:in-audio')&&targets.includes('second:in-video'),singleNewRun:newIds.length===1&&newIds[0]===run.id,sameInstance:run.instanceNodeId===node,inputPhase:run.failurePhase==='input',secondFailed:run.status==='failed'&&run.failureNodeId==='second',exclusive:run.errorCode==='INPUT_EXCLUSIVE_GROUP',noSteps:Array.isArray(receipt.steps)&&receipt.steps.length===0,noOutputs:hasNoOutputs(run)})
 })
 }
 const failures=[]
 for(const probe of [weak,exclusive])try{await probe()}catch(reason){failures.push(reason)}
 if(failures.length)throw new AggregateError(failures,'E2_GUI_CONTRACT_PROBE_FAILED')
}
module.exports={editActionName,assetType,sourceOK,hasNoOutputs,checkGUI,labels,weakFields,asrFields,proofOK,safeProof}
