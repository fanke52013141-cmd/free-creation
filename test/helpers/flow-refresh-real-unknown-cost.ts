import { EventEmitter } from 'node:events'
import {expect} from 'vitest'
import type Database from 'better-sqlite3'
import type {BrowserWindow} from 'electron'
import type {FlowCoordinatorHost} from '../../src/main/agent-flow/coordinator-host'
import type {ProjectFile} from '../../src/shared/types'
import type {RefreshPreviewInput} from '../../src/shared/agent-flow/selective-refresh-transport'
import {createSelectiveRefreshServices} from '../../src/main/agent-flow/selective-refresh-services'

/** Called on the real D4-adopted AI Processing fixture, before synthetic bounded
 * quote tests. Unknown actual pricing must not open a dialog or create any work. */
export async function verifyRealUnknownModelCost(o:{
 db:Database.Database
 coordinator:FlowCoordinatorHost
 readProject:(id:string)=>ProjectFile|null
 request:RefreshPreviewInput
}):Promise<void>{
 const url='file:///qa/refresh-unknown/index.html'
 const wc=Object.assign(new EventEmitter(),{mainFrame:{url,detached:false,isDestroyed:()=>false},getURL:()=>url,isDestroyed:()=>false})
 const w=Object.assign(new EventEmitter(),{webContents:wc,isDestroyed:()=>false,isVisible:()=>true}) as unknown as BrowserWindow
 const before=structuredClone(o.coordinator.store.byTask(o.request.projectId,o.request.runId))
 const count=(t:'flow_commands'|'flow_asset_versions'|'flow_selective_refresh_authorities'):number=>Number(o.db.prepare('SELECT count(*) FROM '+t).pluck().get())
 const commands=count('flow_commands'),versions=count('flow_asset_versions'),grants=count('flow_selective_refresh_authorities')
 let prompts=0
 const service=createSelectiveRefreshServices(o.db,{
  coordinator:o.coordinator,readProject:o.readProject,attachmentEpoch:()=>1,active:id=>id===o.request.projectId,getWindow:()=>w,
  trustedPages:()=>[url],trustedEntry:s=>s===url,show:async()=>{prompts++;return {response:0}}
 })
 const q=o.request
 await expect(service.dispatch('refreshPreview',q,{source:'desktop',id:'local-owner'},false)).rejects.toThrow('FLOW_REFRESH_COST_UNVERIFIED')
 expect(prompts).toBe(0)
 expect(count('flow_commands')).toBe(commands)
 expect(count('flow_asset_versions')).toBe(versions)
 expect(count('flow_selective_refresh_authorities')).toBe(grants)
 expect(o.coordinator.store.byTask(q.projectId,q.runId)).toEqual(before)
}
