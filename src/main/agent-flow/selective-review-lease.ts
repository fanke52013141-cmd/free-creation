import type Database from 'better-sqlite3'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import type { CoordinationRun } from './coordination-store'

const active=new WeakMap<Database.Database,Map<string,()=>void>>()
const key=(run:CoordinationRun,id:string,request:string): string=>JSON.stringify([run.projectId,run.taskId,run.stageRefresh?.operationId,id,request])

/** Only the currently executing main-process wave can admit one model review. No stored
 * task/request ID recreates this lease on restart. Checking evidence needs no lease. */
export async function withSelectiveReviewLease<T>(db:Database.Database,run:CoordinationRun,id:string,request:string,
  check:()=>void,action:()=>Promise<T>):Promise<T>{
  let leases=active.get(db);if(!leases){leases=new Map();active.set(db,leases)}
  const k=key(run,id,request)
  if(leases.has(k))throw new AgentRuntimeError('AGENT_TASK_BUSY','selective-refresh')
  check();leases.set(k,check)
  try{return await action()}finally{leases.delete(k)}
}
export function assertSelectiveReviewLease(db:Database.Database,run:CoordinationRun,id:string,request:string):void {
  if(!run.stageRefresh)return
  const check=active.get(db)?.get(key(run,id,request))
  if(!check||run.state!=='running'||run.stageRefresh.state!=='admitted'||run.stageRefresh.taskIds[id]!==request||
    !run.stageRefresh.selectedNodeIds.includes(id))throw new AgentRuntimeError('FLOW_REFRESH_RECOVERY_REQUIRED','selective-refresh')
  check()
}
