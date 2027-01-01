import type {Editor,TLShapeId} from 'tldraw'
import type { FlowGraphSource } from '@shared/agent-flow/flow-definition'
import {useGatewayStore} from '../stores/gateway'
import {runNodeManually} from '../engine/executor'
import {ensureCanvasSaved} from './flow-asset-actions'

/** Flush the active canvas, then use the one ordinary executor (cost, queue, result publication).
 * The version is a mandatory constraint, not an execution grant or a continuation. */
export async function startSavedMethod(editor:Editor, projectId:string, nodeId:TLShapeId,
    pin:FlowGraphSource, current:()=>boolean): Promise<Awaited<ReturnType<typeof runNodeManually>> | undefined> {
  if(!current())return
  await ensureCanvasSaved(projectId)
  if(!current())return
  return runNodeManually(editor,projectId,useGatewayStore.getState().providers,nodeId,
    undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,
    {...pin,coordinatorNodeId:nodeId})
}
