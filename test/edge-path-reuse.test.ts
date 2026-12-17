import { describe, expect, it } from 'vitest'
import { reuseDirtyEdgePaths } from '../src/renderer/src/canvas/edge-path-reuse'

const same = (a: { path: string }, b: { path: string }): boolean => a.path === b.path
const path = (id: string, d = id) => ({ id, path: d })

describe('dirty edge path reuse', () => {
  it('keeps thousands of unchanged path objects in exact original paint/hit order', () => {
    const old = Array.from({ length: 5000 }, (_, i) => path('edge-' + i))
    const a = path('edge-82', 'moved-82')
    const b = path('edge-17', 'moved-17')
    const next = reuseDirtyEdgePaths(old, new Set([b.id, a.id]), [a, b], same)
    expect(next?.map((e) => e.id)).toEqual(old.map((e) => e.id))
    expect(next?.[82]).toBe(a)
    expect(next?.[17]).toBe(b)
    expect(next?.filter((e, i) => e !== old[i])).toHaveLength(2)
    expect(old[17]?.path).toBe('edge-17')
  })

  it('returns the exact list and objects when nothing visual changed', () => {
    const old = [path('a'), path('b')]
    expect(reuseDirtyEdgePaths(old, new Set(), [], same)).toBe(old)
    expect(reuseDirtyEdgePaths(old, new Set(['b']), [path('b')], same)).toBe(old)
  })

  it('requires a full ordered rebuild for added/removed/duplicate/unexpected IDs', () => {
    const old = [path('a'), path('b')]
    expect(reuseDirtyEdgePaths([old[0], old[0]], new Set(['a']), [path('a')], same)).toBeNull()
    expect(
      reuseDirtyEdgePaths(
        old,
        new Set(['a']),
        [path('a')],
        same,
        new Map([
          ['a', 1],
          ['b', 0]
        ])
      )
    ).toBeNull()
    expect(reuseDirtyEdgePaths(old, new Set(['a']), [], same)).toBeNull()
    expect(reuseDirtyEdgePaths(old, new Set(['c']), [path('c')], same)).toBeNull()
    expect(reuseDirtyEdgePaths(old, new Set(['a']), [path('b')], same)).toBeNull()
    expect(reuseDirtyEdgePaths(old, new Set(['a', 'b']), [path('a'), path('a')], same)).toBeNull()
    expect(reuseDirtyEdgePaths(old, new Set(['b']), [path('b'), path('a')], same)).toBeNull()
  })
})
