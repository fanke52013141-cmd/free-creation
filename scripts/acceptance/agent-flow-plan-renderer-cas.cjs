/* D6/R06 renderer function boundary regression.
 * Executes the actual production TS commitFlowGraph after transpile; IPC, clock,
 * node registry and canvas are isolated controlled ports. No model/human actual
 * approval or native GUI claims. A deferred IPC reaches the exact race window. */
const assert=require('node:assert/strict')
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),{randomUUID}=require('node:crypto')
const {execFileSync}=require('node:child_process')
const root=path.resolve(__dirname,'../..'), sourceFile='src/renderer/src/canvas/flow-build-actions.ts'
const esbuild=require(require.resolve('esbuild',{paths:[path.dirname(require.resolve('vite/package.json'))]}))
const pin=process.argv[2]
if(pin&&!/^[a-f0-9]{40}$/.test(pin))throw Error('expected full historical product commit')
const source=pin?execFileSync('git',['show',pin+':'+sourceFile],{cwd:root,encoding:'utf8'}):fs.readFileSync(path.join(root,sourceFile),'utf8')
const compiled=esbuild.transformSync(source,{loader:'ts',format:'cjs',target:'node22',sourcemap:false}).code
const yes=data=>({ok:true,data})
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r});return{promise,resolve}}
function mount({legacy=false,hold=false,deny=false}={}){
 const meta={projectId:'p',revision:'sha256:original'},counts={authorize:0,claim:0,release:0,undo:0,write:0,saves:0,confirm:0},wait=deferred(),reached=deferred()
 const preview={projectId:'p',nodeId:'shape:coordinator',buildId:'isolated-plan',state:'preview',semanticRevision:meta.revision,
   ...(legacy?{}:{planRevision:{revision:1}}),nodes:[{id:'shape:proposed',type:'text',title:'isolated',text:'',config:'{}',contractVersion:3,x:0,y:0}],edges:[]}
 const editor={
  getShape:()=>null,
  getCurrentPageShapeIds:()=>new Set(),
  run:fn=>fn(),
  createShape:()=>{counts.write++},
  deleteShapes:()=>{throw Error('unexpected rollback')},
  select:()=>{}
 }
 const api={
  openProject:async()=>yes({meta:{id:'p'}}),
  graphFlowAgent:async r=>{
    switch(r.action){
    case'authorize':
     counts.authorize++
     if(counts.authorize===2&&deny)return {ok:false,error:{code:'WORKSPACE_DISABLED',message:'WORKSPACE_DISABLED'}}
     if(counts.authorize===2&&hold){reached.resolve();await wait.promise}
     return yes(preview)
    case'plan-claim':assert.equal(typeof r.lease,'string');counts.claim++;return yes(preview)
    case'plan-release':counts.release++;return yes(null)
    case'confirm':counts.confirm++;return yes({...preview,state:'committed'})
    default:throw Error('unexpected IPC '+r.action)
    }
  }
 }
 const deps={
   '@shared/composite/outputs':{readCompositeInstanceRef:()=>null},
   '@shared/agent-flow/semantic-revision':{canonicalFlowJson:JSON.stringify},
   '../engine/flow-command-bridge':{canvasSemanticRevision:async()=>meta.revision},
   '../stores/app':{useAppStore:{getState:()=>({currentProject:{id:meta.projectId}})}},
   '../nodes/registry':{getNodeType:()=>({contractVersion:3,defaultSize:{w:340,h:300}})},
   './graph':{createEdge:()=>true,deriveGraph:()=>({nodes:[],edges:[],groups:[]})},
   './history':{markUndoPoint:()=>{counts.undo++}},
   './flow-asset-actions':{ensureCanvasSaved:async()=>{counts.saves++}}
 }
 const mod={exports:{}},context={
  module:mod,exports:mod.exports,
  require:id=>{if(!Object.hasOwn(deps,id))throw Error('unexpected renderer import '+id);return deps[id]},
  crypto:{randomUUID},window:{api},console
 }
 vm.runInNewContext(compiled,context,{filename:sourceFile})
 const pending=mod.exports.commitFlowGraph(editor,preview)
 return {meta,counts,reached,wait,pending}
}
async function raced(kind){
 const t=mount({hold:true})
 await Promise.race([t.reached.promise,new Promise((_,reject)=>setTimeout(()=>reject(Error('second auth not reached')),1000))])
 if(kind==='active-project')t.meta.projectId='project-switched'
 else t.meta.revision='sha256:changed'
 t.wait.resolve()
 let result,error;try{result=await t.pending}catch(e){error=String(e.message)}
 const proof={case:kind,result:result?.state??null,error:error??null,...t.counts}
 console.log(JSON.stringify(proof))
 assert.match(error??'',/画布已修改/)
 assert.equal(t.counts.write,0);assert.equal(t.counts.undo,0);assert.equal(t.counts.confirm,0)
 assert.equal(t.counts.release,1);assert.equal(t.counts.saves,1)
}
async function run(){
 let fails=0,count=0
 const check=async(name,fn)=>{count++;try{await fn();console.log('PASS '+name)}catch(e){fails++;console.error('FAIL '+name+': '+String(e.message))}}
 await check('semantic edit during pending final authorize',()=>raced('semantic'))
 await check('active project switch during pending final authorize',()=>raced('active-project'))
 await check('unchanged authorized plan still commits once',async()=>{const t=mount();assert.equal((await t.pending).state,'committed');assert.deepEqual(t.counts,{authorize:2,claim:1,release:1,undo:1,write:1,saves:2,confirm:1})})
 await check('old ordinary graph uses original one-authorize path',async()=>{const t=mount({legacy:true});assert.equal((await t.pending).state,'committed');assert.deepEqual(t.counts,{authorize:1,claim:0,release:0,undo:1,write:1,saves:2,confirm:1})})
 await check('flag turns off before final authorization; release claim, never mutate',async()=>{const t=mount({deny:true});await assert.rejects(t.pending,/WORKSPACE_DISABLED/);assert.deepEqual(t.counts,{authorize:2,claim:1,release:1,undo:0,write:0,saves:1,confirm:0})})
 console.log(JSON.stringify({layer:'real-renderer-function-with-controlled-ports',source:pin??'working-source',checks:count,pass:count-fails,fail:fails,nativeGUI:false,humanApproval:false}))
 if(fails)process.exitCode=1
}
run().catch(e=>{console.error(e);process.exitCode=2})
