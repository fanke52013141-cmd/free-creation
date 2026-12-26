import type { DesktopRequest } from '@shared/agent-access/desktop'

// Every IPC action belongs to exactly one listener. Adding to the schema without
// assigning an owner is a type error, not an accidental success acknowledgement.
const owners: Record<DesktopRequest['action'], 'app' | 'canvas'> = {
  open: 'app',
  'execute-composite-headless': 'app',
  'resume-composite-canvas': 'app',
  flush: 'canvas',
  rename: 'canvas',
  'bind-skills': 'canvas',
  'graph-patch': 'canvas',
  'graph-layout': 'canvas',
  'state-machine-event': 'canvas',
  'human-task-submit': 'canvas',
  'read-graph': 'canvas',
  'read-canvas-selection': 'canvas',
  'request-snapshot-restore': 'canvas',
  'read-snapshot-restore-status': 'canvas',
  'workbench-ready': 'app',
  'plan-composite-selection': 'canvas',
  'workflow-run-plan': 'canvas',
  'canvas-run-plan': 'canvas',
  'execute-canvas': 'canvas',
  'execute-nodes': 'canvas',
  'cancel-run': 'app',
  'flow-build': 'canvas',
  'flow-graph': 'canvas',
  history: 'canvas',
  'close-project': 'canvas',
  'confirm-sensitive': 'canvas',
  'read-node-runs': 'canvas'
}

export const desktopOwner = (action: DesktopRequest['action']): 'app' | 'canvas' => owners[action]

interface DesktopTask {
  signal: AbortSignal
  /** Once output is committed, cancellation must not undo or relabel the result. */
  committing: () => void
  finish: () => void
}
type TaskEntry = { controller: AbortController; committing: boolean; canvasRun: boolean }
const projects = new Map<string, Map<string, TaskEntry>>()

export function hasDesktopTask(projectId: string, canLeave?: (signal: AbortSignal) => boolean): boolean {
  return [...(projects.get(projectId)?.values() ?? [])].some((task) => !canLeave?.(task.controller.signal))
}

export function registerDesktopTask(projectId: string, taskId: string, canvasRun = false): DesktopTask | null {
  if (!projectId || !taskId) return null
  const active = projects.get(projectId) ?? new Map<string, TaskEntry>()
  if (active.has(taskId)) return null
  projects.set(projectId, active)
  const task = { controller: new AbortController(), committing: false, canvasRun }
  active.set(taskId, task)
  return {
    signal: task.controller.signal,
    committing: () => {
      task.committing = true
    },
    finish: () => {
      if (active.get(taskId) !== task) return
      active.delete(taskId)
      if (!active.size) projects.delete(projectId)
    }
  }
}

export function cancelDesktopTask(projectId: string, taskId?: string): boolean {
  const task = taskId && projects.get(projectId)?.get(taskId)
  if (!task || task.committing) return false
  task.controller.abort()
  return true
}

/** A destroyed canvas cannot own an unanswered dialog or future dispatch. */
export function abortDesktopProjectTasks(projectId: string): void {
  for (const task of projects.get(projectId)?.values() ?? []) {
    if (task.canvasRun && !task.committing) task.controller.abort()
  }
}
