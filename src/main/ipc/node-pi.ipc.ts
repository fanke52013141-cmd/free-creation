import type { BrowserWindow } from 'electron'
import { hasSavedProjectSnapshot } from '../store/projects.repo'
import { registerPiCapabilityIpc } from './pi-capabilities.ipc'
import { registerSkillLibraryIpc } from './skill-library.ipc'

/** Chat/process-node Pi broker, approvals and skill library without a Flow host. */
export function registerNodePiIpc(
  window: () => BrowserWindow | null,
  isActive: (projectId: string) => boolean
): void {
  registerSkillLibraryIpc(
    window,
    (projectId) => isActive(projectId) && hasSavedProjectSnapshot(projectId)
  )
  registerPiCapabilityIpc(window, isActive)
}
