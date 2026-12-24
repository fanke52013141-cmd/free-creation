import { describe, it, expect } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beginLiteStartup, classifyLiteStartupFailure, failLiteStartup, markLiteStartup } from '../src/main/lite/startup-diagnostics'

describe('Lite pre-bootstrap native failure receipts', () => {
  it('classifies module and ABI failures without exposing exception messages', () => {
    expect(classifyLiteStartupFailure(Object.assign(new Error('Cannot find module @napi-rs/canvas-windows; sk-test'), { code:'MODULE_NOT_FOUND' }))).toBe('MODULE_CANVAS_MISSING')
    expect(classifyLiteStartupFailure(Object.assign(new Error('NODE_MODULE_VERSION expected 140; secret'), { code:'ERR_DLOPEN_FAILED' }))).toBe('NATIVE_ABI_MISMATCH')
    expect(classifyLiteStartupFailure(new Error('Attempted to register a second handler "secret"'))).toBe('DUPLICATE_IPC_HANDLER')
    expect(classifyLiteStartupFailure({code:'sk-test-credential'})).toBe('APP_STARTUP_ERROR')
  })
  it('writes a bounded first-launch receipt and fails closed without carrying private inputs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lite-boot-receipt-'))
    try {
      beginLiteStartup(dir)
      markLiteStartup('module-load')
      markLiteStartup('app-ready')
      markLiteStartup('database')
      failLiteStartup(Object.assign(new Error('Bearer test-private; D:\\private\\customer'), {code:'SQLITE_CANTOPEN'}))
      markLiteStartup('window-shown')
      const persisted = readFileSync(join(dir,'lite-startup.json'),'utf8')
      expect(JSON.parse(persisted)).toEqual({schema:1,steps:['identity','module-load','app-ready','database'],failure:{stage:'database',kind:'SQLITE_CANTOPEN'}})
      expect(persisted).not.toMatch(/Bearer|private|customer/)
    } finally { rmSync(dir,{recursive:true,force:true}) }
  })
  it('does not let diagnostic filesystem errors alter the application path', () => {
    const dir = join(tmpdir(), 'not-created-lite-boot-' + process.pid)
    expect(() => beginLiteStartup(dir)).not.toThrow()
    expect(() => failLiteStartup(new Error('private'))).not.toThrow()
  })
})
