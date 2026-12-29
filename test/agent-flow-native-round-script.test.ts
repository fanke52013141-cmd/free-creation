// @vitest-environment jsdom
// The actual renderer, ledger, fixed-file verification and SQLite coordinator run.
// Model binding / image IPC and editor are isolated fixtures, NOT a desktop gate.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { ProviderSummary } from '../src/shared/types'
import { mount, projectId, shapeId } from './helpers/agent-flow-minimum-input-fixture'

const fixture = vi.hoisted(() => ({ root: '' }))
vi.mock('../src/main/store/db', async original => ({
  ...await original<typeof import('../src/main/store/db')>(), getDataDir: () => fixture.root
}))
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYawAAAAASUVORK5CYII=', 'base64')
const provider = {
  id:'qa-local', name:'local fixture', protocol:'openai-compatible',
  models:[{id:'gpt-image-1',name:'fixture image',modality:'image',operations:['image.generate']}]
} as unknown as ProviderSummary

it.each(['owned', 'foreign'])('E6 genuine first-round skip, second-round distinct command and on-disk image provenance: %s', async placement => {
  const key='round-fixture', image=key+'-image', seed=key+'-seed', target=shapeId(image)
  const graph={schemaVersion:1,graphId:key,name:key,goal:'two rounds',entry:seed,exits:[image],
    nodes:[
      {nodeId:seed,title:'seed',kind:'capability',participation:'autonomous',capability:'text-pass@1',goal:'seed',completion:'one result'},
      {nodeId:image,title:'fixture',kind:'capability',participation:'autonomous',capability:'image-gen@3',goal:'create isolated fixture',completion:'one result',
        loop:{body:[image],maxIterations:2,exitCondition:[{kind:'output-count',stageKey:image,op:'gte',count:1}]}}],edges:[
      {kind:'data',from:{nodeId:seed,portId:'out-value'},to:{nodeId:image,portId:'in-text'}}]}
  const f=await mount(graph,{providers:[provider]})
  fixture.root=f.directory
  f.card(shapeId(seed)).props.config=JSON.stringify({operation:'pass',valueType:'string',fallback:'test seed'})
  f.card(target).props.text='Synthetic fixture.'
  type Command={task_id:string; command_id:string; state:string; receipt_json:string}
  const readCommands=() => f.db.prepare('SELECT task_id,command_id,state,receipt_json FROM flow_commands WHERE project_id=? AND target_node_id=? ORDER BY rowid')
    .all(projectId,target) as Command[]
  // The first call really has no binding. The test service becomes ready only
  // after the real renderer skip was persisted, never by a counter or task rewrite.
  const modelId=provider.models[0].id
  const seen:string[]=[]
  let generated=0
  const path='projects/'+(placement==='owned'?projectId:'other-fixture')+'/media/round-two.png'
  Object.assign(window.api,{models:{resolveBinding:async()=>{
    const skipped=readCommands().filter(c=>c.state==='skipped' && JSON.parse(c.receipt_json).code==='FLOW_EXECUTION_SKIPPED')
    seen.push(skipped.length?'bound':'absent')
    return skipped.length?{ok:true,data:{providerId:provider.id,modelId,modelKey:provider.id+'::'+modelId}}:
      {ok:false,error:{code:'NO_BINDING',message:'fixture not ready'}}
  }},gateway:{imageGenerate:async()=>{
    expect(++generated).toBe(1)
    const id='round-two-image'
    mkdirSync(dirname(join(f.directory,path)),{recursive:true})
    writeFileSync(join(f.directory,path),png,{flag:'wx'})
    f.db.prepare('INSERT INTO media(id,kind,mime,path,size_bytes,created_at) VALUES (?,?,?,?,?,0)').run(id,'image','image/png',path,png.length)
    return {ok:true,data:{id,path,mime:'image/png',name:'local-pixel'}}
  }}})
  if(placement==='foreign') {
    await expect(f.start()).rejects.toMatchObject({code:'FLOW_RESULT_UNCONFIRMED'})
    expect(readCommands().map(x=>x.state)).toEqual(['skipped','unknown'])
    expect(f.coordinator.store.latest(projectId,f.root)!.outputs).toEqual([])
  } else {
    const done=await f.start()
    expect(done.task.state).toBe('completed')
    const commands=readCommands()
    const rounds=f.coordinator.store.latest(projectId,f.root)!.children.filter(c=>c.nodeId===target)
    expect(rounds.map(c=>[c.round,c.state])).toEqual([[1,'skipped'],[2,'completed']])
    expect(rounds.map(c=>c.taskId)).toEqual(commands.map(c=>c.task_id))
    expect(new Set(commands.map(c=>c.command_id)).size).toBe(2)
    expect(commands.map(c=>c.state)).toEqual(['skipped','committed'])
    expect(JSON.parse(commands[0].receipt_json)).toMatchObject({code:'FLOW_EXECUTION_SKIPPED',outputRefs:[]})
    expect(done.refs).toEqual(rounds[1].outputs)
    expect(done.refs).toHaveLength(1)
    expect(f.assets.read(projectId,done.refs[0].versionId).value).toMatchObject({
      kind:'image',contentSha256:createHash('sha256').update(readFileSync(join(f.directory,path))).digest('hex')
    })
    const dir=f.closeForRestart()
    const reopened=await mount(graph,{resumeDirectory:dir})
    const replay=await reopened.start()
    expect(replay.task.taskId).toBe(done.task.taskId)
    expect(replay.refs).toEqual(done.refs)
    expect(reopened.observed).toHaveLength(0)
    expect(reopened.requests).toHaveLength(0)
    const saved=reopened.db.prepare('SELECT command_id FROM flow_commands WHERE project_id=? AND target_node_id=? ORDER BY rowid').all(projectId,target)
    expect(saved).toEqual(commands.map(c=>({command_id:c.command_id})))
  }
  expect(seen).toEqual(['absent','bound'])
  expect(generated).toBe(1)
},20000)
