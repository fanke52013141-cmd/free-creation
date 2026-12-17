import { mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { App } from 'electron'
import { COMMERCIAL_OFFLINE_USER_DATA_DIR } from '../../../shared/edition'

export interface CommercialInstanceAdmission {
  state: 'owner' | 'occupied' | 'storage-unavailable' | 'lock-unavailable'
}

type ElectronInstanceHost = Pick<App, 'getPath' | 'setPath' | 'requestSingleInstanceLock'>

/**
 * Called only by the commercial main process, synchronously before app.ready.
 * Electron's native lock is scoped to userData (and the executable name on Windows).
 * Do not release it before shutdown drains outstanding saves or manually remove lock files.
 */
export function claimCommercialInstance(app: ElectronInstanceHost): CommercialInstanceAdmission {
  try {
    const appData = app.getPath('appData')
    if (!isAbsolute(appData)) return { state: 'storage-unavailable' }
    // Electron requires the path to exist. Do not initialize data/, licensing, or logging.
    const userData = join(appData, COMMERCIAL_OFFLINE_USER_DATA_DIR)
    mkdirSync(userData, { recursive: true })
    app.setPath('userData', userData)
  } catch {
    return { state: 'storage-unavailable' }
  }

  try {
    return { state: app.requestSingleInstanceLock() === true ? 'owner' : 'occupied' }
  } catch {
    return { state: 'lock-unavailable' }
  }
}
