'use strict'
// Pure receipt-verifier controls. These rows are not runtime or business evidence.
const test=require('node:test'),assert=require('node:assert/strict'),{project,safeProgress}=require('./run.cjs')
const scope=()=>({selectiveRefreshNodeIds:[],staleStageBindings:[],receipt:null,resumeAvailable:false})
const base=()=>['execute','reopen'].map((phase,i)=>({phase,surfaces:['desktop-preload','CLI','MCP'].map((surface,j)=>({surface,first:scope(),absent:null,foreignNode:'FLOW_REFRESH_PREVIEW_CHANGED',foreignRun:'WORKSPACE_FORBIDDEN',foreignProject:j?'ACTIVE_PROJECT_REQUIRED':'FLOW_PROJECT_INACTIVE',repeated:scope(),unchanged:[true,true],supplier:[39,39]})),perEntrance:['discover-empty','inspect-absent','foreign-node-preview-denied','foreign-run-denied','inactive-project-denied','repeat-discover-empty'],businessStateUnchanged:true,additionalProviderRequests:0,independentRestart:i===1,nativeEmptyStudioOpenClose:true,nativeWorkspaceFeatureReady:true,positiveStalePreview:false,humanApproval:false}))
test('complete schema projects only static vocabulary and numeric counts',()=>{const a=base();a[0].surfaces[0].unusedSensitive='do-not-export';assert.ok(!JSON.stringify(project(a)).includes('do-not-export'));assert.equal(project(a).length,2)})
for(const [label,change] of Object.entries({
  'missing restart':a=>a.pop(),'wrong restart flags':a=>a[1].independentRestart=false,'missing native GUI':a=>a[0].nativeEmptyStudioOpenClose=false,'unready feature control':a=>a[0].nativeWorkspaceFeatureReady=false,'not the same case':a=>a[0].phase='other',
  'repeated surface':a=>a[1].surfaces[2].surface='CLI','missing reobservation':a=>a[1].surfaces[1].repeated=null,'unknown source list':a=>a[0].surfaces[0].first.selectiveRefreshNodeIds=['unexpected'],
  'wrong denial for real foreign node':a=>a[0].surfaces[1].foreignNode='ANY_ERROR','wrong project guard':a=>a[0].surfaces[0].foreignProject='ACTIVE_PROJECT_REQUIRED','wrong run rejection':a=>a[1].surfaces[2].foreignRun='OK',
  'silent new receipt':a=>a[0].surfaces[1].absent={},'mutated foreign database':a=>a[1].surfaces[0].unchanged[1]=false,'supplier called':a=>a[0].surfaces[2].supplier[1]++,
  'restart reissued provider calls':a=>a[1].surfaces.forEach(x=>x.supplier=[40,40]),'unobserved counter':a=>a[0].surfaces[0].supplier=['39','39'],
  'invented positive stale preview':a=>a[0].positiveStalePreview=true,'invented human signature':a=>a[1].humanApproval=true,'false added calls':a=>a[0].additionalProviderRequests=1
}))test('must reject: '+label,()=>{const a=base();change(a);assert.throws(()=>project(a))})

test('diagnostics emit only fixed phase vocabulary',()=>{assert.equal(safeProgress('gui-feature-ready'),'gui-feature-ready');assert.equal(safeProgress('unexpected/payload'),null);assert.equal(safeProgress('gui-feature-ready\n'),null);assert.equal(safeProgress({secret:42}),null)})
