import { afterEach, expect, it, vi } from 'vitest'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { drainDiagnosticsEvents } from '../src/renderer/src/engine/diagnosticsReporter'
import type { MediaAsset } from '../src/shared/types'
import { saveImageContactSheet } from '../src/renderer/src/assets/image-contact-sheet'
import { agentNodeConfigIssue } from '../src/shared/agent-access/node-config-fields'

vi.mock('../src/renderer/src/nodes/registry', () => ({ mediaUrl: (path: string) => path }))
afterEach(() => vi.unstubAllGlobals())

it('emits an actual 3840x2160 labelled PNG in selected order while leaving each PNG intact', async () => {
  const colors = ['#ff0000', '#00ff00', '#0000ff', '#ffff00']
  const src: MediaAsset[] = colors.map((color, i) => {
    const c = createCanvas(32, 18),
      ctx = c.getContext('2d')
    ctx.fillStyle = color
    ctx.fillRect(0, 0, 32, 18)
    const png = c.toBuffer('image/png')
    return {
      id: String(i),
      path: 'data:image/png;base64,' + png.toString('base64'),
      kind: 'image',
      mime: 'image/png',
      name: String(i),
      sizeBytes: png.length,
      createdAt: 1
    }
  })
  let output: Uint8Array | undefined
  const persisted = vi.fn(async (req) => {
    output = req.data
    return { ok: true, data: { id: 'new-sheet' } }
  })
  vi.stubGlobal('document', {
    createElement: () => {
      const c = createCanvas(1, 1)
      Object.defineProperty(c, 'toBlob', {
        value: (cb: (b: Blob) => void) =>
          cb(new Blob([new Uint8Array(c.toBuffer('image/png'))], { type: 'image/png' }))
      })
      return c
    }
  })
  vi.stubGlobal('createImageBitmap', async (b: Blob) =>
    Object.assign(await loadImage(Buffer.from(await b.arrayBuffer())), { close: () => undefined })
  )
  vi.stubGlobal('window', { api: { importMediaBuffer: persisted } })
  const before = JSON.stringify(src)
  await saveImageContactSheet('p1', [src[2], src[0], src[3], src[1]], () => true)
  expect(persisted).toHaveBeenCalledTimes(1)
  const im = await loadImage(Buffer.from(output!))
  expect([im.width, im.height]).toEqual([3840, 2160])
  const c = createCanvas(im.width, im.height),
    ctx = c.getContext('2d')
  ctx.drawImage(im, 0, 0)
  const samples = [
    [960, 540],
    [2880, 540],
    [960, 1620],
    [2880, 1620]
  ].map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3))
  expect(samples).toEqual([
    [0, 0, 255],
    [255, 0, 0],
    [255, 255, 0],
    [0, 255, 0]
  ])
  for (const [x, y] of [
    [1920, 1080],
    [3840, 1080],
    [1920, 2160],
    [3840, 2160]
  ]) {
    const d = ctx.getImageData(x - 250, y - 130, 250, 130).data
    let whiteInk = 0
    for (let i = 0; i < d.length; i += 4)
      if (d[i] > 240 && d[i + 1] > 240 && d[i + 2] > 240) whiteInk++
    expect(whiteInk).toBeGreaterThan(20)
  }
  expect(JSON.stringify(src)).toEqual(before)
  await expect(saveImageContactSheet('p1', src, () => false)).rejects.toThrow()
  expect(persisted).toHaveBeenCalledTimes(1)
}, 45000)

it('exposes valid custom split configuration to Agents, rejecting bad axes before execution', () => {
  const issue = (cfg: Record<string, unknown>) =>
    agentNodeConfigIssue('image-split', cfg, JSON.stringify(cfg))
  expect(issue({ rows: 2, columns: 3, xCuts: [0.4, 0.65], yCuts: [0.55] })).toBeUndefined()
  expect(issue({ rows: 2, columns: 3, xCuts: [0.65, 0.4] })).toContain('xCuts')
  expect(issue({ rows: 2, columns: 3, xCuts: [0.5] })).toContain('xCuts')
  expect(issue({ rows: 2, columns: 3, xCuts: [], yCuts: [] })).toBeUndefined()
})


it.each(['response', 'body', 'decode'] as const)('reports a sanitized %s failure, with no partial save', async (at) => {
  const privateName = 'private-source-name'
  const secret = 'private-source-bytes'
  const asset: MediaAsset = {
    id: 'src-1', path: `projects/p/media/${privateName}.png`, kind: 'image', mime: 'image/png',
    name: privateName, sizeBytes: 10, createdAt: 0
  }
  const persist = vi.fn()
  const report = vi.fn(async (_input: { events: unknown[] }) => ({ ok: true, data: { accepted: 1 } }))
  vi.stubGlobal('window', { api: { importMediaBuffer: persist, reportDiagnosticsEvents: report } })
  vi.stubGlobal('document', { createElement: () => createCanvas(1, 1) })
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: at !== 'response',
    blob: async () => {
      if (at === 'body') throw new Error(asset.path)
      return new Blob([secret])
    }
  })))
  vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw new Error(secret) }))
  const phase = at === 'decode' ? 'decode' : 'read'
  await expect(saveImageContactSheet('p1', [asset], () => true)).rejects.toThrow(
    phase === 'decode' ? '第 1 张图片解码失败' : '第 1 张图片读取失败'
  )
  await drainDiagnosticsEvents()
  expect(persist).not.toHaveBeenCalled()
  expect(report.mock.calls).toHaveLength(1)
  const events = report.mock.calls[0][0].events
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ event: 'media.contact_sheet.input_failed', attributes: { phase, slot: 1 } })
  expect(JSON.stringify(events)).not.toContain(privateName)
  expect(JSON.stringify(events)).not.toContain(secret)
})
