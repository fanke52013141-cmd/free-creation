import { expect, it, vi } from 'vitest'
import { requestOriginal } from '../src/renderer/src/canvas/image-upgrade'

it('shares a decode, limits concurrency to two, cancels stale work and releases failed slots', async () => {
  const started: string[] = []
  const finish: Array<(success: boolean) => void> = []
  vi.stubGlobal(
    'Image',
    class {
      src = ''
      decode(): Promise<void> {
        started.push(this.src)
        return new Promise((resolve, reject) =>
          finish.push((ok) => (ok ? resolve() : reject(new Error('bad image'))))
        )
      }
    }
  )
  try {
    const shown: string[] = []
    const queue = (url: string, name = url): (() => void) =>
      requestOriginal(url, () => shown.push(name))
    const remove = queue('a')
    queue('a', 'copy')
    queue('b')
    queue('c')()
    queue('d')
    remove()
    expect(started).toEqual(['a', 'b'])
    finish[1](false)
    await vi.waitFor(() => expect(started).toEqual(['a', 'b', 'd']))
    finish[0](true)
    finish[2](true)
    await vi.waitFor(() => expect(shown).toEqual(['copy', 'd']))
  } finally {
    vi.unstubAllGlobals()
  }
})
