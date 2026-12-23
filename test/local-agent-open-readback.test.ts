import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const { matchesCanvasOpenReadback } = createRequire(import.meta.url)('../scripts/local-agent-open-readback.cjs')

const meta = { id: 'project-a', name: 'UI renamed project', graphVersion: 4 }
const receipt = { status: 'completed', data: { opened: true, meta } }
const file = { meta, tldrawSnapshot: { store: { 'page:page': { typeName: 'page' } } } }
const opened = { ok: true, data: file }
const matches = (ack: unknown, read: unknown) =>
  matchesCanvasOpenReadback(meta.id, meta.name, meta.graphVersion, ack, read)

describe('native desktop open readback evidence', () => {
  it('requires the designated project, name, version and a persisted page', () => {
    expect(matches(receipt, opened)).toBe(true)
  })
  it.each([
    { ...meta, graphVersion: 3 }, { ...meta, graphVersion: 5 },
    { ...meta, id: 'project-b' }, { ...meta, name: 'stale title' }
  ])('rejects stale or incorrect metadata on either or both paths: %o', (bad) => {
    const ack = { ...receipt, data: { opened: true, meta: bad } }
    const read = { ok: true, data: { ...file, meta: bad } }
    expect(matches(ack, opened)).toBe(false)
    expect(matches(receipt, read)).toBe(false)
    expect(matches(ack, read)).toBe(false)
  })
  it('rejects missing initialization and failed responses even with matching metadata', () => {
    expect(matches(receipt, { ok: true, data: { meta } })).toBe(false)
    expect(matches(receipt, { ok: true, data: { meta, tldrawSnapshot: { store: {} } } })).toBe(false)
    expect(matches({ ...receipt, status: 'failed' }, opened)).toBe(false)
    expect(matches({ ...receipt, data: { ...receipt.data, opened: false } }, opened)).toBe(false)
    expect(matches(receipt, { ...opened, ok: false })).toBe(false)
  })
})
