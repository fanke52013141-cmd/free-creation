import type { FlowAgentView } from '../../shared/agent-flow/desktop-tasks'
import type { CoordinationRun } from './coordination-store'

/** 桌面与外部只读投影共用。仅排队的兄弟无法推进，不能掩盖可操作的人工等待。 */
export function isDispatchOnlyWait(run: CoordinationRun, lastEvent: string): boolean {
  // A saved hold can also coexist with pending approvals, external results, or a
  // newer task. Only a genuine dispatch checkpoint may resume by this shortcut.
  return run.state === 'waiting' && run.paused && run.waitRevision >= 1 &&
    lastEvent === 'flow.paused' && !run.code &&
    !run.children.some((child) => ['running', 'waiting', 'blocked', 'failed'].includes(child.state)) &&
    coordinationWaitReason({ ...run, paused: false }) !== 'human' &&
    coordinationWaitReason({ ...run, paused: false }) !== 'pending-review' &&
    run.stateConfig.transitions.some((edge) => edge.from === run.phase && edge.event === 'human.continue')
}
export function coordinationWaitReason(run: CoordinationRun): FlowAgentView['waitReason'] {
  if (run.state !== 'waiting') return undefined
  if (run.paused) return 'paused'
  if (run.code === 'FLOW_CONTEXT_OVER_BUDGET') return 'human'
  if (run.children.some((child) => child.state === 'running')) return 'active-child'
  if (run.children.some((child) => child.state === 'waiting')) return 'human'
  if (run.reviews?.some((review) => ['human-wait', 'manual-wait'].includes(review.state)))
    return 'human'
  if (run.reviews?.some((review) => review.state === 'pending')) return 'pending-review'
  const undecided = (run.config.stages ?? []).some((stage) => {
    if (!stage.requireHumanDecision) return false
    const delivery = run.stageDeliveries?.find((item) => item.stageKey === stage.stageKey)
    return Boolean(delivery && !delivery.humanDecided)
  })
  if (undecided) return 'human'
  if (run.children.some((child) => ['ready', 'queued'].includes(child.state))) return 'active-child'
  return 'blocked'
}
