import { expect, vi } from 'vitest'
import type Database from 'better-sqlite3'
import type { ProjectFile } from '../../src/shared/types'
import type { FlowAgentDesktopHost } from '../../src/main/agent-flow/desktop-host'
import type { FlowAgentCollaboration } from '../../src/shared/agent-flow/desktop-tasks'
import * as dbAccess from '../../src/main/store/db'
import * as projects from '../../src/main/store/projects.repo'
import * as bridge from '../../src/main/agent-access/flow-bridge'
import { runFlowAgentOperation } from '../../src/main/agent-access/flow-agents-ops'

/** Uses the actual persisted collaborative parent, real LocalAccess business dispatcher and
 * real specialist. The dialog tripwire always refuses and never acts on behalf of a human. */
export async function assertRefreshExternalCollaboration(f:{
  db:Database.Database;file:()=>ProjectFile;host:FlowAgentDesktopHost
}, input:FlowAgentCollaboration, ordinaryNode:string, oldGate:string){
  const who={projectId:input.projectId,nodeId:input.nodeId}
  const history=vi.spyOn(dbAccess,'getDb').mockReturnValue(f.db)
  const file=vi.spyOn(projects,'openProject').mockImplementation((id)=>id===who.projectId?f.file():null)
  const forwarded=vi.fn(f.host.cooperate.bind(f.host))
  const projected=vi.fn(f.host.collaboration.bind(f.host))
  const model=vi.fn(async()=>{throw Error('unexpected model preflight')})
  const port=vi.spyOn(bridge,'flowAgentAccessPort').mockReturnValue({
    cooperate:forwarded,collaboration:projected,assertAgentScopeToolCalling:model
  } as unknown as bridge.FlowAgentAccessPort)
  const ask=vi.fn(async()=>({authorized:false}))
  try{
    const ctx={activeProjectId:()=>who.projectId,diagnostics:{requestId:'qa',traceId:'qa',spanId:'qa'},
      clientId:'cli',desktop:{run:async()=>{throw Error('unexpected renderer command')},ask}}
    const ordinary=await runFlowAgentOperation('flowAgent.collaboration',{...who,nodeId:ordinaryNode,discussionProtocol:'scoped-v2'},ctx)
    expect(ordinary).toMatchObject({nodeId:ordinaryNode,projectId:who.projectId})
    projected.mockClear();file.mockClear()
    const states:string[]=[]
    const verdict=async(p:Promise<unknown>)=>{try{await p;states.push('VISIBLE_OR_DISPATCHED')}catch(e){states.push(e instanceof Error?e.message:'unclassified')}}
    for(const clientId of ['cli','mcp-aabbccddeeff0011']){
      const context={...ctx,clientId}
      await verdict(runFlowAgentOperation('flowAgent.inspect',who,context))
      await verdict(runFlowAgentOperation('flowAgent.collaboration',{...who,discussionProtocol:'scoped-v2'},context))
      await verdict(runFlowAgentOperation('flowAgent.collaboration',who,context))
      await verdict(runFlowAgentOperation('flowAgent.cooperate',input,context))
      await verdict(runFlowAgentOperation('flowAgent.cooperate',{...input,gateId:oldGate},context))
      await verdict(runFlowAgentOperation('flowAgent.cooperate',{...who,action:'discuss',text:'继续',eventId:'qa-discuss',taskId:input.taskId,waitRevision:input.waitRevision,revision:input.revision},context))
    }
    const outputs={states,read:projected.mock.calls.length,docs:file.mock.calls.length,asks:ask.mock.calls.length,
      model:model.mock.calls.length,forwarded:forwarded.mock.calls.length}
    expect(outputs).toEqual({states:Array(12).fill('FLOW_REFRESH_SCOPE_CHANGED'),read:0,docs:0,asks:0,model:0,forwarded:0})
  }finally{port.mockRestore();file.mockRestore();history.mockRestore()}
}
