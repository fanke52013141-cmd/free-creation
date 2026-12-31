// QA-only. Synthetic isolated source definition, blank target, feature-disabled control.
import assert from 'node:assert/strict'
import {readdirSync,readFileSync,writeFileSync,realpathSync} from 'node:fs'
import {basename,dirname,join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {getDb,closeDb} from '../../src/main/store/db'
import {createProject,openProject} from '../../src/main/store/projects.repo'
import {FlowDefinitionStore} from '../../src/main/agent-flow/definition-store'
import {SqliteModelHost} from '../../src/main/model-host/sqlite-model-host'
import {pelicanGraph} from '../../test/harness/agent-flow/stage-workspace/pelican-graph'
const dir=realpathSync(resolve(process.argv[2]??'.')), mode=process.argv[3]
assert.equal(dirname(dir),realpathSync(tmpdir()))
assert.match(basename(dir),/^fc-d7-native-[a-zA-Z0-9]+$/)
process.env.CANVAS_DATA_DIR=dir
const src='d7-source',dst='d7-target',off='d7-disabled',marker='SYNTHETIC_D7_SRC_784', def='d7-method'
const meta=join(dir,'d7-synthetic-selection.json')
function graph(source:boolean){
  const g=pelicanGraph({agent:source?marker:'target-agent',board:source?marker+'::old-board':'d7-connection::d7-model'})
  g.graphId=source?marker:'synthetic-target'
  g.name=g.goal=source?marker:'新题目：星图'
  for (const n of g.nodes){n.title=n.goal=n.completion=source?marker:'新项目文本';}
  return g
}
async function main(){
  if(mode==='seed'){
    assert.equal(readdirSync(dir).length,0)
    const origin=new URL(process.argv[4])
    assert.equal(origin.protocol,'http:');assert.equal(origin.hostname,'127.0.0.1');assert.match(origin.port,/^[0-9]+$/)
    const db=getDb()
    for(const [id,name] of [[src,'D7 来源'],[dst,'D7 目标'],[off,'D7 关闭']]){
      // Use the real new-project contract. Do not inject a malformed tldraw snapshot.
      // The actual GUI initializes its own legitimate blank document on the first open.
      assert.equal(createProject(name,undefined,id).graphVersion,0)
      const blank=openProject(id)!;assert.equal(blank.meta.id,id);assert.equal(blank.nodes.length,0);assert.equal(blank.tldrawSnapshot,undefined)
      if(id!==off)db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('stageWorkspaceV1:'+id,'true')
    }
    const cat=new SqliteModelHost(db)
    await cat.saveConnection({id:'d7-connection',name:'Controlled offline target',baseUrl:origin.origin+'/v1',protocol:'openai-compatible'})
    cat.saveModel({id:'target-agent',name:'目标模型',modelId:'d7-model',connectionId:'d7-connection',capabilities:[{operation:'text.generate',asynchronous:false,streaming:false,acceptedAssetKinds:[],producedAssetKinds:[],controls:{}}]})
    const rev=cat.getAgentToolCallingRevisions('d7-connection','target-agent')!
    cat.saveAgentToolCallingValidation({connectionId:'d7-connection',modelDefinitionId:'target-agent',expectedConnectionRevision:rev.connectionRevision,expectedModelRevision:rev.modelRevision,snapshot:{status:'verified',checkedAt:'synthetic'}})
    const now=new Date().toISOString();await cat.saveValidation({connectionId:'d7-connection',modelDefinitionId:'target-agent',operation:'text.generate',status:'verified',checkedAt:now,verifiedAt:now})
    cat.saveBinding({featureKey:'text.process',connectionId:'d7-connection',modelDefinitionId:'target-agent',operation:'text.generate'})
    const {definitionId,version,contentHash}=new FlowDefinitionStore(db,openProject).publishGraph({projectId:src,definitionId:def,name:marker,graph:graph(true)})
    writeFileSync(meta,JSON.stringify({selector:{projectId:src,definitionId,version,contentHash},target:graph(false)}))
  }else if(mode==='verify'){
    const db=getDb(), proof=JSON.parse(readFileSync(join(dir,'d7-native-expected.json'),'utf8')) as {ids:string[]}
    const rows=(db.prepare("SELECT body_json FROM flow_builds WHERE project_id=? AND source='graph'").all(dst) as {body_json:string}[]).map(x=>JSON.parse(x.body_json))
    assert.equal(rows.length,3); assert.deepEqual(rows.map(r=>r.buildId).sort(),[...proof.ids].sort())
    for(const r of rows){
      assert.equal(r.state,'discarded');assert.equal(r.methodPreview,true);assert.equal(r.graph.nodes.length,8);assert.equal(r.graph.edges.length,9)
      assert.equal(r.graph.name,'新题目：星图')
      assert.equal(JSON.stringify(r).includes(marker),false)
      const agents=r.graph.nodes.filter((n:{kind:string})=>n.kind==='agent')
      assert.equal(agents.length,3);assert.ok(agents.every((n:{modelDefinitionId:string})=>n.modelDefinitionId==='target-agent'))
      assert.equal(r.graph.nodes.find((n:{params?:{expectedModelKey?:string}})=>n.params?.expectedModelKey)?.params?.expectedModelKey,'d7-connection::d7-model')
    }
    assert.equal(new Set(rows.flatMap(r=>r.graph.nodes.map((n:{nodeId:string})=>n.nodeId))).size,24)
    assert.equal(openProject(dst)?.nodes.length,0);assert.equal(openProject(off)?.nodes.length,0)
    const count=(sql:string,...args:unknown[])=>(db.prepare(sql).get(...args) as {n:number}).n
    assert.equal(count('select count(*) n from flow_definitions'),1,'only source pre-seeded definition may exist')
    assert.equal(count('select count(*) n from flow_builds where project_id=?',off),0)
    for(const t of ['flow_commands','flow_agent_tasks','flow_coordination_runs'])assert.equal(count('select count(*) n from '+t),0)
    console.log('D7 disk: 3 independent discarded previews, 0 inserted target nodes, 0 target definitions, 0 tasks/runs/commands; off project unchanged.')
  }else throw Error('unknown QA phase')
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>closeDb())
