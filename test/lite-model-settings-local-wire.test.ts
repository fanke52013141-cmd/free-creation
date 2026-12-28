import { expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { ModelRuntime } from '@free-creation/model-runtime'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { SqliteModelHost } from '../src/main/model-host/sqlite-model-host'
import { HttpValidationAdapter } from '../src/main/model-host/http-validation-adapter'
import { listProviders, listVerifiedProviders, resolveLegacyValidationConnectionId } from '../src/main/gateway/providers.repo'

const state = vi.hoisted(() => ({db:null as unknown as Database.Database}))
vi.mock('../src/main/store/db', () => ({ getDb:() => state.db }))

it('uses one real loopback request per chosen chat capability, preserves independent proofs through database reopen, rejects another account', async () => {
  const dir=mkdtempSync(join(tmpdir(),'fc-lite-settings-')), path=join(dir,'fixture.sqlite')
  const observations:Array<{path?:string; streamed:boolean; image:boolean; max:number}>=[]
  const server=createServer(async (req,res)=>{
    const chunks:Buffer[]=[]
    for await(const chunk of req)chunks.push(Buffer.from(chunk))
    const body=JSON.parse(Buffer.concat(chunks).toString())
    const content=body.messages[0].content
    const image=Array.isArray(content)&&content.some(part=>part.type==='image_url')
    observations.push({path:req.url,streamed:body.stream===true,image,max:body.max_tokens})
    const chunk=(delta:object,finish_reason:string|null)=>'data: '+JSON.stringify({id:'local',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason}]})+'\n\n'
    res.writeHead(200,{'content-type':'text/event-stream'})
    res.end(chunk({role:'assistant',content:image?'red':'OK'},null)+chunk({},'stop')+'data: [DONE]\n\n')
  })
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
  try {
    const address=server.address(); if(!address||typeof address==='string')throw Error('no loopback address')
    const url='http://127.0.0.1:'+address.port+'/v1'
    state.db=new Database(path);migrateDatabase(state.db)
    const host=new SqliteModelHost(state.db)
    const provider='settings-local', conn='legacy-'+provider, model='fixture', def=conn+'-'+model
    await host.saveConnection({id:conn,name:'local fixture',protocol:'openai-compatible',baseUrl:url})
    host.saveModel({id:def,connectionId:conn,modelId:model,name:model,capabilities:[{operation:'text.generate',
      acceptedAssetKinds:['image'],producedAssetKinds:[],controls:{chat:{maxOutputTokens:128}},streaming:true,asynchronous:false}]})
    const key='fixture-local-only',ref='plain:'+Buffer.from(key).toString('base64')
    state.db.prepare('INSERT INTO providers VALUES (?,?,?,?,?,?,?)').run(provider,'local','relay',url,ref,JSON.stringify([{id:model,modality:'text'}]),1)
    state.db.prepare('UPDATE model_connections SET secret_ref=? WHERE id=?').run(ref,conn)
    expect(await resolveLegacyValidationConnectionId(provider,model)).toBe(conn)
    const service=new ModelRuntime({ports:{configuration:host,validations:host,tasks:host,voices:host,artifacts:host,secrets:{readSecret:async()=>null,readSecretForRequest:async()=>key}}})
    service.register(new HttpValidationAdapter())
    expect(await service.validateModel(conn,def,'text.generate',undefined,'text')).toMatchObject({status:'verified'})
    let item=(await listVerifiedProviders()).find(p=>p.id===conn)?.models[0]
    expect(item).toMatchObject({declaredImageInput:true,imageInput:false})
    expect(item?.verifiedImageInput).not.toBe(true)
    expect(await service.validateModel(conn,def,'text.generate',undefined,'image')).toMatchObject({status:'verified'})
    state.db.close();state.db=new Database(path);migrateDatabase(state.db)
    const reopened=new SqliteModelHost(state.db).listModels(conn)[0]
    expect(reopened.chatValidation).toMatchObject({text:{status:'verified'},image:{status:'verified'}})
    item=(await listVerifiedProviders()).find(p=>p.id===conn)?.models[0]
    expect(item).toMatchObject({declaredImageInput:true,imageInput:true,verifiedImageInput:true})
    expect(await resolveLegacyValidationConnectionId(provider,model)).toBe(conn)
    // The very same metadata response drives the node selector and explicit bindings,
    // not just the verified-only API read above.
    const canvasOptions=await listProviders({metadataOnly:true})
    expect(canvasOptions.find(p=>p.id===conn)).toMatchObject({legacyProviderId:provider,models:[{id:model,verifiedImageInput:true}]})
    // A single vision check must not invent plain-text verification, but still
    // supplies verified vision evidence on the original editable connection.
    state.db.prepare('DELETE FROM model_validations WHERE connection_id=? AND operation=?').run(conn,'chat:text')
    expect((await listProviders({metadataOnly:true})).find(p=>p.id===provider)?.models[0]).toMatchObject({id:model,verifiedImageInput:true})
    state.db.prepare('UPDATE model_connections SET headers_json=? WHERE id=?').run('{"x-deployment":"other"}',conn)
    expect(await resolveLegacyValidationConnectionId(provider,model)).toBeUndefined()
    expect((await listProviders({metadataOnly:true})).find(p=>p.id===provider)?.models[0].verifiedImageInput).not.toBe(true)
    expect(observations).toEqual([false,true].map(image=>({path:'/v1/chat/completions',streamed:true,image,max:128})))
  } finally {
    if(state.db?.open)state.db.close()
    await new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve())})
    rmSync(dir,{recursive:true,force:true})
  }
},20_000)
