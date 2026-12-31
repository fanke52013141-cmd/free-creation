// Isolated fixture only. No credentials, remote provider or user confirmation.
import assert from 'node:assert/strict'
import {readdirSync,realpathSync} from 'node:fs'
import {basename,dirname,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {getDb,closeDb} from '../../src/main/store/db'
import {createProject,openProject} from '../../src/main/store/projects.repo'
import {SqliteModelHost} from '../../src/main/model-host/sqlite-model-host'
const dir=realpathSync(resolve(process.argv[2] ?? '')), phase=process.argv[3]
assert.equal(dirname(dir),realpathSync(tmpdir()))
assert.ok(basename(dir).startsWith('fc-d6-native-'),'isolated temporary directory required')
process.env.CANVAS_DATA_DIR=dir
const id='d6-project'
try {
  if(phase==='seed'){
    assert.equal(readdirSync(dir).length,0,'must not reuse a database')
    const db=getDb()
    createProject('D6 隔离验收',undefined,id)
    db.prepare('INSERT INTO settings(key,value)VALUES(?,?)').run('stageWorkspaceV1:'+id,'true')
    db.prepare('INSERT INTO model_connections(id,name,protocol,base_url,created_at,updated_at) VALUES (?,?,?,?,0,0)').run('qa-local','offline','openai-compatible','http://127.0.0.1:1')
    db.prepare('INSERT INTO model_definitions(id,connection_id,model_id,name,capabilities_json,created_at,updated_at) VALUES (?,?,?,?,?,0,0)').run('qa-def','qa-local','qa-simulated','D6 隔离模型','[{"operation":"text.generate"}]')
    db.prepare("INSERT INTO model_validations(connection_id,model_definition_id,operation,status,checked_at) VALUES (?,?,'text.generate','verified','synthetic')").run('qa-local','qa-def')
    db.prepare("INSERT INTO model_feature_bindings(feature_key,connection_id,model_definition_id,operation,updated_at) VALUES (?,?,?,'text.generate','synthetic')").run('text.process','qa-local','qa-def')
    const cat=new SqliteModelHost(db),rev=cat.getAgentToolCallingRevisions('qa-local','qa-def')!
    cat.saveAgentToolCallingValidation({connectionId:'qa-local',modelDefinitionId:'qa-def',expectedConnectionRevision:rev.connectionRevision,expectedModelRevision:rev.modelRevision,snapshot:{status:'verified',checkedAt:'synthetic'}})
    console.log('PASS: isolated target and verified synthetic metadata; no credentials')
  }else if(phase==='verify'){
    const db=getDb(), rows=db.prepare("SELECT body_json FROM flow_builds WHERE project_id=? AND source='graph' ORDER BY rowid").all(id) as {body_json:string}[]
    const receipts=rows.map(r=>JSON.parse(r.body_json))
    assert.deepEqual(receipts.map(p=>[p.planRevision.revision,p.state]),[[1,'discarded'],[2,'discarded']])
    assert.deepEqual(receipts.map(p=>p.graph.nodes.find((n:{nodeId:string})=>n.nodeId==='role').kind),['agent','human-task'])
    assert.equal(openProject(id)?.nodes.length,0,'cancel must not materialize nodes')
    assert.equal((db.prepare('SELECT count(*) AS n FROM flow_commands').get() as {n:number}).n,0)
    assert.equal((db.prepare('SELECT count(*) AS n FROM flow_agent_tasks').get() as {n:number}).n,0)
    console.log('PASS: two revisions actually persisted and cancelled, no new nodes, model tasks or execution commands')
  }else throw Error('unknown phase')
}finally{closeDb()}
