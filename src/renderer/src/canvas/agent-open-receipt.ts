import { useAppStore } from '../stores/app'
import { useEditorStore } from '../stores/editor'
import { useSaveCoordinator, waitForCanvasCommit } from '../stores/save-coordinator'

/** A mounted blank document still needs its initial save. A "saved" phase by
 * itself can refer to revision zero before the desktop has committed a snapshot. */
export async function committedCanvasOpenVersion(
  projectId: string,
  expiresAt: number
): Promise<number> {
  const editor = useEditorStore.getState().editor
  const { deps, generation } = useSaveCoordinator.getState()
  const assertOwner = (): void => {
    const state = useSaveCoordinator.getState()
    if (Date.now() >= expiresAt) throw new Error('REQUEST_EXPIRED')
    if (
      !editor ||
      useEditorStore.getState().editor !== editor ||
      useAppStore.getState().currentProject?.id !== projectId ||
      deps?.projectId !== projectId ||
      state.deps !== deps ||
      state.generation !== generation
    )
      throw new Error('CANVAS_CHANGED')
  }
  assertOwner()
  await waitForCanvasCommit(projectId)
  assertOwner()
  const version = deps?.getGraphVersion?.()
  if (version === undefined || !Number.isSafeInteger(version) || version < 0)
    throw new Error('INVALID_SAVE_RECEIPT')
  return version
}
