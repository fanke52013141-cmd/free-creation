import type { HumanTaskBinding } from './node-contracts'

interface Card {
  id: string
  props: { nodeType?: unknown; config?: unknown }
}

/** This map is for routing only. Declaring a card in a graph never authorizes a submission. */
export function humanTaskOwners(shapes: readonly Card[]): Map<string, string> {
  const owners = new Map<string, string>()
  for (const shape of shapes) {
    if (shape.props.nodeType !== 'agent' || typeof shape.props.config !== 'string') continue
    try {
      const config = JSON.parse(shape.props.config)
      if (config?.role !== 'coordinator' || !Array.isArray(config.graph?.nodes)) continue
      for (const node of config.graph.nodes) {
        if (node?.kind === 'human-task' && typeof node.nodeId === 'string')
          owners.set(node.nodeId, shape.id)
      }
    } catch {
      // Invalid drafts do not grant an assignment.
    }
  }
  return owners
}

export function isCurrentHumanWait(
  run: {
    taskId: string
    state: string
    paused?: boolean
    /** Main-only projection of the current exact C4 refresh wait; never a run permission. */
    selectiveRefreshHumanWait?: {nodeId:string;taskId:string;waitRevision:number;inputPlanHash:string}
    children: ReadonlyArray<{ nodeId: string; taskId: string; state: string; waitKind?: string }>
  } | null,
  nodeId: string,
  binding: HumanTaskBinding
): boolean {
  if (
    !run ||
    run.taskId !== binding.runId ||
    !['running', 'waiting'].includes(run.state)
  )
    return false
  if(run.paused){
    const w=run.selectiveRefreshHumanWait
    if(run.state!=='waiting'||!w||w.nodeId!==nodeId||w.taskId!==binding.taskId||
      w.waitRevision!==binding.waitRevision||w.inputPlanHash!==binding.inputPlanHash)return false
  }
  const child = run.children.findLast((item) => item.nodeId === nodeId)
  return (
    child?.taskId === binding.taskId &&
    child.state === 'waiting' &&
    (!child.waitKind || child.waitKind === 'human')
  )
}
