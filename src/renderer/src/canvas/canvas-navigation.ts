import { useAppStore } from '../stores/app'
import { useSaveCoordinator, waitForCanvasCommit } from '../stores/save-coordinator'
import { useEditorStore } from '../stores/editor'
import { useEngineStore } from '../engine/store'
import { useResourceQueue } from '../engine/resource-queue'
import { hasDesktopTask } from './desktop-routing'
import { toast } from '../stores/toast'
import { reportCanvasFailure } from './canvas-diagnostics'
import { canLeaveDesktopGeneration, canLeaveGenerationTask, detachBackgroundGenerations, waitForBackgroundGenerationWrite } from '../engine/background-image-runs'

let leaving = false

export function assertCanvasIdle(projectId: string): void {
  if (
    hasDesktopTask(projectId, (signal) => canLeaveDesktopGeneration(projectId, signal)) ||
    useEngineStore.getState().phase !== 'idle' ||
    useResourceQueue
      .getState()
      .tasks.some(
        (task) => task.projectId === projectId && !task.resource.startsWith('video-recovery:') &&
          !canLeaveGenerationTask(projectId, task.ownerNodeId)
      )
  )
    throw new Error('当前画布仍有任务运行，请先停止或等待完成')
}

export function handOffCanvasRuns(projectId: string): void {
  const editor = useEditorStore.getState().editor
  const { deps } = useSaveCoordinator.getState()
  if (!editor || deps?.projectId !== projectId || deps.hasUncommittedDocument?.())
    throw new Error('画布还有尚未保存的修改，请重试')
  assertCanvasIdle(projectId)
  detachBackgroundGenerations(projectId, editor, deps.getGraphVersion?.() ?? 0)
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
    // A reopened project may still be merging progress or a result from its detached run.
    await waitForBackgroundGenerationWrite(projectId)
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
  next: () => Promise<() => void>,
  validateBeforeHandoff?: () => void
): Promise<void> {
  if (leaving) throw new Error('正在切换项目，请稍候')
  leaving = true
  let changingOwner = false
  try {
    const flush = await prepareCanvasDeparture(projectId)
    changingOwner = true
    const commit = await next()
    await flush()
    validateBeforeHandoff?.()
    handOffCanvasRuns(projectId)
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

export async function switchCanvasProject(projectId: string, targetId: string): Promise<void> {
  if (targetId === projectId) return
  try {
    await leaveCanvas(projectId, async () => {
      await waitForBackgroundGenerationWrite(targetId)
      const result = await window.api.openProject(targetId)
      if (!result.ok) throw new Error(result.error.message)
      const target = result.data?.meta
      if (!target || target.id !== targetId) throw new Error('项目无法打开，请检查项目文件')
      return () => useAppStore.getState().openProject(target)
    })
  } catch (error) {
    reportCanvasFailure(projectId, 'switch-blocked')
    throw error
  }
}
