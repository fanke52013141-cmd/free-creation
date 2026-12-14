import type { Editor, TLShapeId } from 'tldraw'
import { GUI_LOCAL_RUN_TASK_PREFIX } from '@shared/agent-access/desktop'
import { useEngineStore } from '../engine/store'
import { useResourceQueue } from '../engine/resource-queue'
import { invalidateNode, invalidateNodeLifetimes } from '../engine/node-lifetime'

/** A detached editor is not evidence that its running jobs have completed. */
export function watchCanvasActivity(projectId: string): () => void {
  useEngineStore.getState().attachProject(projectId)
  let busy: boolean | undefined
  let detached = false
  const update = (): void => {
    const state = useEngineStore.getState()
    const next =
      (state.projectId === projectId && state.phase !== 'idle') ||
      useResourceQueue.getState().tasks.some((task) => task.projectId === projectId)
    if (busy !== next) {
      busy = next
      window.api.reportLocalAgentTask?.({
        taskId: GUI_LOCAL_RUN_TASK_PREFIX + projectId,
        projectId,
        status: busy ? 'running' : 'completed'
      })
    }
    if (detached && !busy) {
      offEngine()
      offQueue()
    }
  }
  const offEngine = useEngineStore.subscribe(update)
  const offQueue = useResourceQueue.subscribe(update)
  update()
  return () => {
    detached = true
    update()
  }
}

/** Direct binding indexes avoid a page pass per deleted card (or per streaming token). */
export function installNodeRemoval(
  editor: Editor,
  projectId: string,
  heal: (editor: Editor, deleted: TLShapeId) => void
): () => void {
  const affected = new Map<TLShapeId, Set<TLShapeId>>()
  const removed = new Set<TLShapeId>()
  const remember = (node: TLShapeId, arrow: TLShapeId): void => {
    const arrows = affected.get(node) ?? new Set<TLShapeId>()
    arrows.add(arrow)
    affected.set(node, arrows)
  }
  const dispose = [
    // Different deletion paths remove either bindings or endpoint shapes first.
    editor.sideEffects.registerBeforeDeleteHandler('binding', (binding) => {
      if (binding.type === 'arrow') remember(binding.toId, binding.fromId)
    }),
    editor.sideEffects.registerBeforeDeleteHandler('shape', (shape) => {
      if (shape.type === 'node-card')
        for (const binding of editor.getBindingsToShape(shape.id, 'arrow'))
          remember(shape.id, binding.fromId)
    }),
    editor.sideEffects.registerAfterDeleteHandler('shape', (shape) => {
      if (shape.type !== 'node-card') return
      invalidateNode(editor, projectId, shape.id)
      removed.add(shape.id)
      if (typeof shape.meta?.iterationTemplateCard === 'string') heal(editor, shape.id)
    }),
    editor.sideEffects.registerOperationCompleteHandler(() => {
      const orphaned = new Set<TLShapeId>()
      for (const id of removed) {
        if (editor.getShape(id)) continue
        for (const arrow of affected.get(id) ?? []) {
          if (editor.getShape(arrow)?.type !== 'arrow') continue
          const bindings = editor.getBindingsFromShape(arrow, 'arrow')
          if (bindings.length < 2 || bindings.some((binding) => !editor.getShape(binding.toId)))
            orphaned.add(arrow)
        }
      }
      removed.clear()
      affected.clear()
      if (orphaned.size) editor.deleteShapes([...orphaned])
    })
  ]
  return () => {
    invalidateNodeLifetimes(editor)
    dispose.forEach((off) => off())
  }
}
