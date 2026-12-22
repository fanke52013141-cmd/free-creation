import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DiagnosticsEventInput } from '../src/shared/observability'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { readArkResult } from '../src/main/gateway/seed-audio-ark'

const url = 'https://ark-acg-cn-beijing.tos-cn-beijing.volces.com/private-file.wav?token=signed-secret'
const diagnostics = { projectId: 'p-1', nodeId: 'n-1', nodeType: 'speech' }
const events: DiagnosticsEventInput[] = []
beforeEach(() => {
  events.length = 0
  setGatewayEventSink({ emit: event => { if (event) events.push(event) } })
})
afterEach(() => { setGatewayEventSink(null); vi.unstubAllGlobals() })

it('correlates download and completion without logging the signed URL or contents', async () => {
  vi.stubGlobal('fetch', async () => new Response('private-subtitle', { status: 200 }))
  const result = await readArkResult(url, 255, undefined, true, diagnostics)
  expect(result.toString()).toBe('private-subtitle')
  expect(events.map(e => e.event)).toEqual(['media.download_started', 'media.download_completed'])
  expect(events[1]).toMatchObject({ phase: 'subtitle-download', projectId: 'p-1', nodeId: 'n-1',
    status: 'success', attributes: { byteSize: result.length } })
  expect(JSON.stringify(events)).not.toMatch(/private-subtitle|signed-secret|private-file|volces/)
})

it('records failures without leaking arbitrary fetch error text; sink failures do not block media', async () => {
  vi.stubGlobal('fetch', async () => { throw new Error('signed-secret private-file private-prompt') })
  await expect(readArkResult(url, 255, undefined, false, diagnostics)).rejects.toThrow()
  expect(events.map(e => e.event)).toEqual(['media.download_started', 'media.download_failed'])
  expect(events[1]).toMatchObject({ phase: 'audio-download', status: 'failed' })
  expect(JSON.stringify(events)).not.toMatch(/signed-secret|private-file|private-prompt|volces/)
  setGatewayEventSink({ emit: () => { throw new Error('sink unavailable') } })
  vi.stubGlobal('fetch', async () => new Response('ok'))
  expect((await readArkResult(url, 255)).toString()).toBe('ok')
})
