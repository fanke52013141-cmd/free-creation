// The main diagnostic service requires a working DB, native dependencies, and
// Electron readiness. This bounded startup receipt is its pre-bootstrap supplement.
// It never records paths, messages, stacks, prompts, or provider/credential data.
import { writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'

export const LITE_STARTUP_STEPS = [
  'identity', 'module-load', 'app-ready', 'diagnostics-transport', 'owner-lock', 'database',
  'recovery', 'diagnostics-store', 'media-protocol', 'project-ipc', 'library-ipc', 'media-ipc',
  'diagnostics-ipc', 'workspace-ipc', 'chrome-ipc', 'provider-seed', 'model-host',
  'catalog-bootstrap', 'model-ipc', 'gateway-ipc', 'pi-ipc', 'gui-busy',
  'window-create', 'window-load', 'window-ready', 'window-shown'
] as const
export type LiteStartupStage = typeof LITE_STARTUP_STEPS[number]

const safeCodes = [
  'ERR_REQUIRE_ESM', 'ERR_REQUIRE_ASYNC_MODULE', 'SQLITE_CANTOPEN', 'SQLITE_BUSY',
  'SQLITE_READONLY', 'SQLITE_ERROR', 'EACCES', 'EPERM', 'ENOENT'
] as const
type StartupKind = typeof safeCodes[number] | 'MODULE_NOT_FOUND' | 'MODULE_CANVAS_MISSING' |
  'MODULE_SQLITE_MISSING' | 'MODULE_PI_MISSING' | 'NATIVE_MODULE_LOAD' | 'NATIVE_ABI_MISMATCH' |
  'DB_OWNER_ACTIVE' | 'DUPLICATE_IPC_HANDLER' | 'APP_STARTUP_ERROR' | 'RENDERER_LOAD_FAILED' |
  'RENDERER_PROCESS_GONE'

export function classifyLiteStartupFailure(error: unknown): StartupKind {
  if (!error || typeof error !== 'object') return 'APP_STARTUP_ERROR'
  const code = (error as { code?: unknown }).code
  const message = error instanceof Error ? error.message : ''
  if (/NODE_MODULE_VERSION|compiled against a different Node\.js version/i.test(message))
    return 'NATIVE_ABI_MISMATCH'
  if (/Attempted to register a second handler/i.test(message)) return 'DUPLICATE_IPC_HANDLER'
  if (/GraphWriteInProgressError/.test(error instanceof Error ? error.name : ''))
    return 'DB_OWNER_ACTIVE'
  if (code === 'ERR_DLOPEN_FAILED' || /Cannot load native binding/i.test(message))
    return 'NATIVE_MODULE_LOAD'
  if (code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND') {
    if (/@napi-rs[/\\]canvas/i.test(message)) return 'MODULE_CANVAS_MISSING'
    if (/better-sqlite3/.test(message)) return 'MODULE_SQLITE_MISSING'
    if (/@earendil-works[/\\]pi-/.test(message)) return 'MODULE_PI_MISSING'
    return 'MODULE_NOT_FOUND'
  }
  if (safeCodes.includes(code as typeof safeCodes[number])) return code as typeof safeCodes[number]
  return 'APP_STARTUP_ERROR'
}

interface Receipt {
  schema: 1
  steps: LiteStartupStage[]
  failure?: { stage: LiteStartupStage; kind: StartupKind }
}
let root: string | null = null
let receipt: Receipt = { schema: 1, steps: [] }

function persist(): void {
  if (!root) return
  try {
    const tmp = join(root, 'lite-startup.json.tmp')
    writeFileSync(tmp, JSON.stringify(receipt) + '\n', { mode: 0o600 })
    renameSync(tmp, join(root, 'lite-startup.json'))
  } catch {
    // A diagnostic write or rename must never stop startup.
  }
}
export function beginLiteStartup(directory: string): void {
  root = directory
  receipt = { schema: 1, steps: [] }
  markLiteStartup('identity')
}
export function markLiteStartup(stage: LiteStartupStage): void {
  if (!root || !LITE_STARTUP_STEPS.includes(stage) || receipt.steps.includes(stage)) return
  // The receipt describes the first startup, not every later window reopen.
  if (receipt.failure || receipt.steps.includes('window-shown')) return
  receipt.steps.push(stage)
  persist()
}
export function failLiteStartup(error: unknown, fixedKind?: StartupKind): void {
  if (receipt.failure || receipt.steps.includes('window-shown')) return
  receipt.failure = { stage: receipt.steps.at(-1) ?? 'identity', kind: fixedKind ?? classifyLiteStartupFailure(error) }
  persist()
  // Early failures can precede both structured diagnostics and logger initialization.
  // The fixed-value receipt is the only stderr payload, including when no file is writable.
  try { process.stderr.write('LITE_STARTUP_FAILED:' + receipt.failure.stage + ':' + receipt.failure.kind + '\n') } catch { /* detached GUI */ }
}
