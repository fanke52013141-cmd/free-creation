// H x O. One public saved-output path and one real in-memory immutable-asset boundary.
import { it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { migrateDatabase } from '../src/main/store/db-migrations'
import type { ProjectFile } from '../src/shared/types'
import { savedNodeOutputs } from '../src/shared/agent-access/saved-output'
it.each(['bare','conflicting-alias','wrong-type','failed','foreign-pin'] as const)('O/H saved-card %s: preview is read-only, commit cannot resolve the wrong formal output',mode=>{
  const db=new Database(':memory:')
  try {
    migrateDatabase(db);db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run('fixture-a','fixture')
    const value={kind:'text',text:'expected'} as const
    const card={id:'n',typeName:'shape',type:'node-card',props:{nodeType:mode==='wrong-type'?'text':'ai-process',title:'test',config:'{"mode":"text"}',text:'',mediaId:'',mediaPath:'',mediaMime:'',exec:'idle',w:340,h:260},
      meta:{nodeRun:{runId:'r',status:mode==='failed'?'failed':'success',inputs:{},startedAt:1},nodeResult:JSON.stringify(value),...(mode==='foreign-pin'?{pinnedOutput:JSON.stringify({version:1,outputs:{'out-text':value}}),flowAssetProjectId:'fixture-b',flowAssetRef:JSON.stringify({assetId:'foreign-asset',sourceNodeId:'n',sourcePortId:'out-text',versionId:'foreign-version'})}:{})}}
    const records:Record<string,unknown>={n:card}
    if(mode==='conflicting-alias')records['shape:n']={...card,id:'shape:n',meta:{...card.meta,nodeResult:JSON.stringify({kind:'text',text:'conflicting'})}}
    const file={version:1,meta:{id:'fixture-a',name:'fixture',createdAt:0,updatedAt:0,graphVersion:1},nodes:[{id:'n',type:'ai-process',title:'test',contractVersion:1,x:0,y:0,w:340,h:260,ports:[],params:{config:'{"mode":"text"}'},content:{kind:'none'},exec:'idle',meta:{source:'derive',createdAt:0}}],edges:[],groups:[],tldrawSnapshot:{store:records}} as unknown as ProjectFile
    const store=new FlowAssetStore(db,id=>id===file.meta.id?file:null)
    const request={projectId:'fixture-a',nodeId:'n',portId:'out-text',submissionId:'id-1',expectedGraphVersion:1,traceId:'t',spanId:'s'}
    const counts=()=>['flow_asset_versions','flow_asset_submissions'].map(table=>(db.prepare('select count(*) as n from '+table).get() as {n:number}).n)
    expect(counts()).toEqual([0,0])
    const outputs=savedNodeOutputs(file,'n',()=>undefined)
    if(mode==='bare'){
      expect(outputs).toEqual({'out-text':value});expect(store.previewSubmission(request)).toEqual(value);expect(counts()).toEqual([0,0]);expect(store.submit(request).value).toEqual(value);expect(counts()).toEqual([1,1])
    }else{
      expect(outputs).toEqual({});expect(()=>store.previewSubmission(request)).toThrow();expect(()=>store.submit(request)).toThrow();expect(counts()).toEqual([0,0])
    }
  } finally { db.close() }
})
