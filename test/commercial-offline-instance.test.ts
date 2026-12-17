import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COMMERCIAL_OFFLINE_USER_DATA_DIR } from '../src/shared/edition'
import { claimCommercialInstance } from '../src/main/security/license/commercial-instance'

let sandbox: string
beforeEach(() => { sandbox = mkdtempSync(join(tmpdir(), 'fc-early-instance-unit-')) })
afterEach(() => { rmSync(sandbox, { force: true, recursive: true }) })

describe('commercial native single-instance admission (Electron double)', () => {
  it.each([true, false])('creates only the isolated profile before claiming, native answer %s', (allowed) => {
    const profile = join(sandbox, COMMERCIAL_OFFLINE_USER_DATA_DIR)
    const trace: string[] = []
    let assigned: string | undefined
    const app = {
      getPath(name: string): string {
        trace.push('get:' + name)
        return sandbox
      },
      setPath(name: string, value: string): void {
        expect(name).toBe('userData')
        expect(existsSync(value)).toBe(true)
        assigned = value
        trace.push('set:' + name)
      },
      requestSingleInstanceLock(): boolean {
        expect(assigned).toBe(profile)
        trace.push('native-lock')
        return allowed
      }
    }
    expect(claimCommercialInstance(app)).toEqual({ state: allowed ? 'owner' : 'occupied' })
    expect(trace).toEqual(['get:appData', 'set:userData', 'native-lock'])
    expect(existsSync(join(profile, 'data'))).toBe(false)
    expect(existsSync(join(profile, 'security'))).toBe(false)
  })

  it('does not compete on the legacy profile when isolated directory provisioning fails', () => {
    const profile = join(sandbox, COMMERCIAL_OFFLINE_USER_DATA_DIR)
    const untouched = 'test fixture blocking directory creation'
    writeFileSync(profile, untouched)
    const app = {
      getPath: vi.fn(() => sandbox),
      setPath: vi.fn(),
      requestSingleInstanceLock: vi.fn(() => true)
    }
    expect(claimCommercialInstance(app)).toEqual({ state: 'storage-unavailable' })
    expect(app.setPath).not.toHaveBeenCalled()
    expect(app.requestSingleInstanceLock).not.toHaveBeenCalled()
    expect(readFileSync(profile, 'utf8')).toBe(untouched)
  })

  it('fails closed if the native lock mechanism throws', () => {
    const app = {
      getPath: vi.fn(() => sandbox),
      setPath: vi.fn(),
      requestSingleInstanceLock: vi.fn(() => { throw new Error('synthetic native error') })
    }
    expect(claimCommercialInstance(app)).toEqual({ state: 'lock-unavailable' })
    expect(app.setPath).toHaveBeenCalledOnce()
    expect(app.requestSingleInstanceLock).toHaveBeenCalledOnce()
  })
})
