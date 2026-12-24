// Tiny native entry: keep the diagnostic boundary ahead of native add-on and
// business imports. A missing native DLL is otherwise an Electron error modal
// before our original main process has ever installed a startup catch.
import { app, dialog, protocol } from 'electron'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { LITE_IDENTITY } from '../../shared/edition'
import { beginLiteStartup, failLiteStartup, markLiteStartup } from './startup-diagnostics'

function fail(error: unknown): void {
  failLiteStartup(error)
  dialog.showErrorBox('Free Creation Lite', '启动失败，请检查应用文件是否完整、用户目录是否可写。')
  app.exit(1)
}
try {
  if (!LITE_IDENTITY) throw new Error('LITE_PROFILE_REQUIRED')
  app.setName(LITE_IDENTITY.productName)
  const root = join(app.getPath('appData'), LITE_IDENTITY.dataDirectory)
  mkdirSync(root, { recursive: true })
  app.setPath('userData', root)
  app.setPath('sessionData', root)
  if (process.platform === 'win32') app.setAppUserModelId(LITE_IDENTITY.appId)
  // Scheme declaration must happen synchronously before app.ready, not after
  // the business module is loaded. Actual media requests still share the same handler.
  protocol.registerSchemesAsPrivileged([{
    scheme: 'media',
    privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true }
  }])
  if (!app.requestSingleInstanceLock()) app.exit(0)
  else {
    beginLiteStartup(root)
    markLiteStartup('module-load')
    void import('./index').catch(fail)
  }
} catch (error) { fail(error) }
