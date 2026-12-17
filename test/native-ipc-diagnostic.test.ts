import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { rethrowNativeListenFailure } from './helpers/native-ipc-diagnostic'

const directory = join('/tmp', 'private-directory')
const denied = (address = join(directory, 'app.sock')) =>
  Object.assign(new Error('sensitive endpoint'), {
    code: 'EPERM',
    syscall: 'listen',
    port: -1,
    address
  })

describe('native IPC diagnostics (classification only)', () => {
  it('fails with a bounded diagnosis only on a matching, independent denial', async () => {
    const probe = vi.fn(async (path: string) => {
      throw denied(path)
    })
    const original = denied()
    const result = rethrowNativeListenFailure(original, directory, probe, 'linux')
    await expect(result).rejects.toThrow(/^\[NATIVE_IPC_ENV_BLOCKED\] AF_UNIX listen EPERM/)
    const failure = await result.catch((error: Error) => error)
    expect(failure.cause).toBe(original)
    expect(failure.message + JSON.stringify(failure)).not.toMatch(
      /private-directory|sensitive endpoint/
    )
    expect(probe).toHaveBeenCalledExactlyOnceWith(join(directory, 'control.sock'))
  })

  it('keeps the original failure when the control succeeds or is inconclusive', async () => {
    const error = denied()
    for (const control of [undefined, denied(), new Error('unknown'), { code: 'EACCES' }]) {
      const probe = async () => {
        if (control) throw control
      }
      await expect(rethrowNativeListenFailure(error, directory, probe, 'linux')).rejects.toBe(error)
    }
  })

  it('never probes Windows, other failures, TCP, or an unsafe control path', async () => {
    const probe = vi.fn(async () => undefined)
    for (const [error, platform, root] of [
      [denied(), 'win32', directory],
      [denied(), 'linux', 'relative'],
      [denied(), 'linux', join(directory, 'x'.repeat(110))],
      [{ ...denied(), code: 'EACCES' }, 'linux', directory],
      [{ ...denied(), syscall: 'chmod' }, 'linux', directory],
      [{ ...denied(), port: 8000 }, 'linux', directory],
      [new Error('EPERM'), 'linux', directory]
    ] as const) {
      await expect(rethrowNativeListenFailure(error, root, probe, platform)).rejects.toBe(error)
    }
    expect(probe).not.toHaveBeenCalled()
  })
})
