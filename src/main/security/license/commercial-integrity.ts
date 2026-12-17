import type { App } from 'electron'
import { basename, dirname, join, relative } from 'node:path'
import { COMMERCIAL_EXECUTABLE, verifyInventory } from '../../../../build/commercial-integrity.ts'

/** Called once per paid launch, before log, authorization, projects or business gateways. */
export async function verifyCommercialInstallation(
  app: Pick<App, 'getVersion' | 'getPath' | 'getAppPath'>,
  licenseRootKid: string
): Promise<boolean> {
  if (process.platform !== 'win32' || process.arch !== 'x64') return false
  const executable = app.getPath('exe')
  const root = dirname(executable)
  // No command-line path, environment override, userData selection or fallback to old editions.
  if (
    basename(executable) !== COMMERCIAL_EXECUTABLE ||
    relative(join(root, 'resources', 'app'), app.getAppPath()) !== ''
  )
    return false
  await verifyInventory(root, {
    version: app.getVersion(),
    electronVersion: process.versions.electron,
    licenseRootKid
  })
  return true
}
