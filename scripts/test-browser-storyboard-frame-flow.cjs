// Real Chromium + real tldraw graph/editor, workflow library and renderer runner. No provider traffic.
// Native-like project media are tiny real PNG files backed by the CPU-only fixture below.
const { chromium } = require('playwright')
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path')
const assert = require('node:assert/strict')
const origin = process.env.CANVAS_QA_URL || 'http://127.0.0.1:5377'
async function main() {
 if (!['127.0.0.1','localhost','[::1]'].includes(new URL(origin).hostname)) throw Error('Use only the isolated loopback browser QA server')
 const dir = await fs.mkdtemp(path.join(os.tmpdir(),'fc-shot-qa-'))
 const browser = await chromium.launch({headless:true, ...(process.env.CANVAS_QA_CHROMIUM ? {executablePath:process.env.CANVAS_QA_CHROMIUM}:{}), args:['--no-sandbox','--disable-dev-shm-usage']})
 try {
 const page = await browser.newPage({viewport:{width:1600,height:1000}})
 page.setDefaultTimeout(90000)
 page.on('pageerror',e=>console.error('page error',e.message))
 await page.route('**/*',r=>new URL(r.request().url()).origin===origin || /^(data:|blob:)/.test(r.request().url()) ? r.continue():r.abort())
 await page.exposeFunction('writeFixture',async(p,id,b64)=>{
   if(!/^[\w-]+$/.test(p)||!/^[\w-]+$/.test(id)) throw Error('fixture id')
   const bytes=Buffer.from(b64,'base64')
   assert.ok(bytes.subarray(1,4).equals(Buffer.from('PNG')))
   const rel='projects/'+p+'/media/'+id+'.png', target=path.join(dir,rel)
   await fs.mkdir(path.dirname(target),{recursive:true}); await fs.writeFile(target,bytes); return rel
 })
 await page.exposeFunction('readFixture', async rel=> {
   assert.match(rel,/^projects\/[\w-]+\/media\/[\w-]+\.png$/)
   return (await fs.readFile(path.join(dir,rel))).toString('base64')
 })
 console.log('opening renderer',origin);await page.goto(origin);console.log('renderer loaded')
 async function open() {
   await page.waitForFunction(async()=>Boolean((await import('/src/stores/editor.ts')).useEditorStore.getState().editor))
   await page.evaluate(async()=>{
    const ed=(await import('/src/stores/editor.ts')).useEditorStore.getState().editor
    const project=(await import('/src/stores/app.ts')).useAppStore.getState().currentProject
    if(project?.id!=='demo'||project.name!=='浏览器演示项目') throw Error('Run only in the isolated browser demo project')
    const r=window.storyQA={ed,p:project.id,calls:[],catalog:JSON.parse(sessionStorage.getItem('shot-test-catalog')||'[]'),receipts:[],hold:false,provider:{id:'fixture',name:'fixture',specId:'openai',hasApiKey:true,models:[{id:'m-image',name:'fixture',modality:'image',operations:['image.edit','image.generate']}]}}
    const {useGatewayStore}=await import('/src/stores/gateway.ts')
    useGatewayStore.setState({providers:[r.provider],loaded:true})
    window.api.models.resolveBinding=async()=>({ok:true,data:{providerId:'fixture',modelId:'m-image',modelKey:'fixture::m-image'}})
    const {useConfirmStore}=await import('/src/stores/confirm.ts');useConfirmStore.setState({confirm:async()=>true})
    r.make=async(id,color)=>{
     const c=document.createElement('canvas'); c.width=8;c.height=8
     const ctx=c.getContext('2d');ctx.fillStyle=color;ctx.fillRect(0,0,8,8)
     const bits=c.toDataURL('image/png').split(',')[1]
     const p=await window.writeFixture(r.p,id,bits)
     const m={id,kind:'image',path:p,thumbPath:'data:image/png;base64,'+bits,mime:'image/png',name:id,sizeBytes:atob(bits).length,createdAt:Date.now(),width:8,height:8}
     r.catalog.push(m);sessionStorage.setItem('shot-test-catalog',JSON.stringify(r.catalog));return m
    }
    window.api.listMedia=async p=>({ok:true,data:p===r.p?r.catalog:[]})
    window.api.gateway.imageGenerate=async i=>{
     const shot='S'+i.prompt.match(/镜头(\d+)/)?.[1], ids=i.referenceMediaIds||[]
     const bits=await Promise.all(ids.map(async id=>window.readFixture(r.catalog.find(x=>x.id===id).path)))
     r.calls.push({shot,ids,distinctRealInputs:new Set(bits).size})
     if(r.hold) await new Promise(done=>(r.pending??=[]).push(done))
     const id='frame-'+shot+'-'+crypto.randomUUID()
     const m=await r.make(id,'rgb('+((Number(shot.slice(1))*19)%250)+',60,40)')
     return {ok:true,data:m}
    }
    const {runWorkflow}=await import('/src/engine/executor.ts')
    r.run=()=>runWorkflow(ed,r.p,[r.provider])
    r.result=()=>JSON.parse(ed.getShape(r.loop).meta.nodeResult||'null')
   })
 }
 await page.waitForSelector('.tl-canvas');console.log('canvas root ready')
 const demo=page.getByRole('button',{name:'打开项目 浏览器演示项目',exact:true}); if(await demo.count()) await demo.click()
 await open();console.log('active project ready')
 await page.evaluate(async()=>{
   const r=window.storyQA,{ed}=r
   ed.deleteShapes([...ed.getCurrentPageShapeIds()])
   const rows=Array.from({length:9},(_,i)=>({id:'S'+(i+1),scene:'镜头'+(i+1),...(i===2?{}:{assetIds:['role','scene']})}))
   const pins=Object.fromEntries(rows.map((s,i)=>[s.id,[{assetId:'role',mediaId:'hero',role:'角色'},{assetId:'scene',mediaId:i%2?'locB':'locA',role:'场景'}]]))
   for(const [id,col] of [['hero','red'],['locB','blue'],['locA','green']])await r.make(id,col)
   pins.S3=pins.S3.map(({mediaId,role})=>({mediaId,role}));r.rows=rows;r.pins=pins;r.board='shape:qa-board'
   ed.createShape({id:r.board,type:'node-card',x:200,y:180,props:{nodeType:'storyboard',title:'分镜验收',text:JSON.stringify({shots:rows,boards:[{id:'B1'},{id:'B2'},{id:'B3'}]})},meta:{storyboardFrameRefs:{...pins,S4:[pins.S4[0],{...pins.S4[1],mediaId:'missing'}]}}})
   const {createStoryboardBatchFlow}=await import('/src/canvas/storyboard-batch-flow.ts')
   createStoryboardBatchFlow(ed,ed.getShape(r.board),true)
   createStoryboardBatchFlow(ed,ed.getShape(r.board),true)
   const graph=(await import('/src/canvas/graph.ts')).deriveGraph(ed)
   if(graph.nodes.length!==3||graph.edges.length!==2)throw Error('wrong '+JSON.stringify(graph))
   r.loop=graph.nodes.find(n=>n.type==='iterate').id;r.gen=graph.nodes.find(n=>n.type==='image-gen').id
   sessionStorage.setItem('shot-qa-ids',JSON.stringify([r.board,r.loop,r.gen]))
 })
 async function run(label) {
   const v=await page.evaluate(async()=>{const r=window.storyQA;const outcome=await r.run();return {outcome,items:r.result()?.items?.map(i=>[i.source.itemId,i.status,i.error||'',i.outputs?.[r.gen]?.['out-image']?.mediaId]),calls:r.calls.slice()}})
   console.log(label,JSON.stringify({outcome:v.outcome,items:v.items?.map(x=>x.slice(0,2)),calls:v.calls.length}));return v
 }
 const first=await run('missing'); assert.equal(first.calls.length,8);assert.deepEqual(first.items.filter(i=>i[1]==='failed').map(i=>i[0]),['S4'])
 for(const a of first.calls){assert.deepEqual(a.ids,['hero',Number(a.shot.slice(1))%2?'locA':'locB']);assert.equal(a.distinctRealInputs,2)}
 await page.evaluate(()=>{const r=window.storyQA;r.ed.updateShape({id:r.board,type:'node-card',props:{text:JSON.stringify({shots:[...r.rows].reverse(),boards:[{id:'B1'},{id:'B2'},{id:'B3'}]})},meta:{storyboardFrameRefs:r.pins}})})
 const fixed=await run('repair/reorder');assert.equal(fixed.calls.length,9);assert.equal(fixed.items.filter(i=>i[1]==='reused').length,8);assert.equal(new Set(fixed.items.map(i=>i[3])).size,9)
 await page.evaluate(()=>{const r=window.storyQA;r.ed.updateShape({id:r.board,type:'node-card',meta:{storyboardFrameTakes:{S2:1}}})})
 const retake=await run('retake');assert.equal(retake.calls.length,10);assert.deepEqual(retake.items.filter(i=>i[1]==='done').map(i=>i[0]),['S2'])
 assert.equal((await run('unchanged')).calls.length,10)
 const beforeReopen=retake.items.map(i=>[i[0],i[3]])
 await page.evaluate(async()=>{
   const r=window.storyQA, ids=[r.board,r.loop,r.gen]
   const {deriveGraph}=await import('/src/canvas/graph.ts');const {useWorkflowStore,extractTemplateFromSelection,templateEdgesForNodes}=await import('/src/stores/workflow.ts')
   const g=deriveGraph(r.ed);const subset=ids.map(id=>r.ed.getShape(id))
   const tpl=await useWorkflowStore.getState().save('分镜-逐镜首帧验收',extractTemplateFromSelection(subset,templateEdgesForNodes(subset,g.edges)))
   sessionStorage.setItem('shot-qa-template',JSON.stringify(tpl))
   const save=(await import('/src/stores/save-coordinator.ts')).useSaveCoordinator
   await save.getState().flush()
   const current=await window.api.openProject(r.p)
   if(!current.ok||!JSON.stringify(current.data.tldrawSnapshot).includes('shape:qa-board')) throw Error('no saved project snapshot')
 })
 await page.reload();await page.waitForSelector('.tl-canvas');if(await demo.count())await demo.click();await open()
 await page.evaluate(()=>{const r=window.storyQA;[r.board,r.loop,r.gen]=JSON.parse(sessionStorage.getItem('shot-qa-ids'));if(!r.ed.getShape(r.board)?.meta.storyboardFrameRefs?.S4)throw Error('pins lost on reload')})
 const resumed=await run('reopen');assert.equal(resumed.calls.length,0);assert.deepEqual(resumed.items.map(i=>[i[0],i[3]]),beforeReopen)
 await page.evaluate(async()=>{
   const r=window.storyQA; r.ed.deleteShapes([...r.ed.getCurrentPageShapeIds()])
   const tpl=JSON.parse(sessionStorage.getItem('shot-qa-template'))
   const importedRows=JSON.parse(tpl.nodes[0].text).shots;const manualOnly=importedRows.find(s=>s.id==='S3');if(JSON.stringify(manualOnly.assetIds)!==JSON.stringify(['角色-1','场景-2']))throw Error('manual-only refs lost in saved flow')
   const {addNodeLibraryEntry}=await import('/src/canvas/node-library.ts')
   const result=addNodeLibraryEntry(r.ed,tpl); if(result.skippedEdges)throw Error('skipped edge')
   ;[r.board,r.loop,r.gen]=result.nodeIds
 })
 const imported=await run('imported-unbound');assert.equal(imported.calls.length,0);assert.equal(imported.items.filter(i=>i[1]==='failed').length,9)
 await page.evaluate(async()=>{
   const r=window.storyQA;const rows=JSON.parse(r.ed.getShape(r.board).props.text).shots
   r.ed.updateShape({id:r.board,type:'node-card',meta:{storyboardFrameRefs:Object.fromEntries(rows.map(s=>[s.id,[{assetId:s.assetIds[0],mediaId:'hero',role:'角色'},{assetId:s.assetIds[1],mediaId:Number(s.id.slice(1))%2?'locA':'locB',role:'场景'}]]))}})
   r.hold=true;r.active=r.run()
 })
 await page.waitForFunction(()=>window.storyQA.calls.length>=1)
 const sent=await page.evaluate(async()=>{const r=window.storyQA;(await import('/src/engine/store.ts')).useEngineStore.getState().stop();r.hold=false;(r.pending||[]).forEach(f=>f()); await r.active;return r.calls.length})
 assert.ok(sent>=1&&sent<9,'stop should prevent unsent requests; got '+sent);console.log('cancel: sent',sent,'of 9')
 const after=await run('resume-after-cancel');assert.ok(after.items.every(i=>['done','reused'].includes(i[1])));assert.equal(new Set(after.items.map(i=>i[3])).size,9)
 console.log('All storyboard acceptance checks passed. No remote providers.')
 } finally{await browser.close();await fs.rm(dir,{recursive:true,force:true})}
}
main().catch(e=>{console.error(e);process.exitCode=1})
