import { useAppStore } from '../stores/app'
import { useSaveCoordinator, waitForCanvasCommit } from '../stores/save-coordinator'
import { useEditorStore } from '../stores/editor'
import { useEngineStore } from '../engine/store'
import { useResourceQueue } from '../engine/resource-queue'
import { hasDesktopTask } from './desktop-routing'
import { toast } from '../stores/toast'
import { reportCanvasFailure } from './canvas-diagnostics'

let leaving = false

/** Background gateway records are durable. Editor-dependent work is not transferable. */
export function assertCanvasIdle(projectId: string): void {
  if (
    hasDesktopTask(projectId) ||
    useEngineStore.getState().phase !== 'idle' ||
    useResourceQueue
      .getState()
      .tasks.some(
        (task) => task.projectId === projectId && !task.resource.startsWith('video-recovery:')
      )
  )
    throw new Error('当前画布仍有任务运行，请先停止或等待完成')
}

export async function prepareCanvasDeparture(projectId: string): Promise<() => Promise<void>> {
  const editor = useEditorStore.getState().editor
  const { deps, generation } = useSaveCoordinator.getState()
  const validate = (): void => {
    const state = useSaveCoordinator.getState()
    if (
      !editor ||
      useEditorStore.getState().editor !== editor ||
      useAppStore.getState().currentProject?.id !== projectId ||
      state.deps !== deps ||
      state.generation !== generation
    )
      throw new Error('画布已切换，请重试')
    assertCanvasIdle(projectId)
  }
  const flush = async (): Promise<void> => {
    validate()
    await waitForCanvasCommit(projectId)
    validate()
  }
  await flush()
  return flush
}

/** One navigation at a time; finish writes after the last asynchronous step, too. */
export async function leaveCanvas(
  projectId: string,
  next: () => Promise<() => void>
): Promise<void> {
  if (leaving) throw new Error('正在切换项目，请稍候')
  leaving = true
  let changingOwner = false
  try {
    const flush = await prepareCanvasDeparture(projectId)
    changingOwner = true
    const commit = await next()
    await flush()
    commit()
  } catch (error) {
    if (changingOwner && useAppStore.getState().currentProject?.id === projectId) {
      // Opening a different file transfers the main-process watch before React remounts.
      await window.api.openProject(projectId).catch(() => undefined)
    }
    throw error
  } finally {
    leaving = false
  }
}

export async function returnToProjectList(projectId: string): Promise<void> {
  try {
    await leaveCanvas(projectId, async () => {
      const result = await window.api.closeProject()
      if (!result.ok || !result.data) throw new Error('关闭项目失败，请重试')
      return () => useAppStore.getState().setHome()
    })
  } catch (error) {
    reportCanvasFailure(projectId, 'leave-blocked')
    toast(error instanceof Error ? error.message : '画布尚未保存，请重试')
  }
}
