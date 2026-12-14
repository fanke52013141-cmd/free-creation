import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  safeViduArtifactUrl,
  validateViduVideoArtifact
} from '../src/main/gateway/vidu-video-artifact'

const h = vi.hoisted(() => ({ download: vi.fn(), probe: vi.fn() }))
vi.mock('../src/main/gateway/video', () => ({ downloadToTempFile: h.download }))
vi.mock('../src/main/media/media-probe', () => ({ probeMedia: h.probe }))
vi.mock('../src/main/gateway/factory', () => ({
  GatewayError: class extends Error {
    constructor(
      public code: string,
      message: string
    ) {
      super(message)
    }
  }
}))

afterEach(() => {
  vi.unstubAllGlobals()
})
const url = 'https://cdn.example.invalid/video.mp4?token=must-stay-private'
const mp4 = Buffer.from('000000186674797069736f6d', 'hex')
let target = ''
beforeEach(() => {
  target = ''
  h.download.mockReset().mockImplementation(async (_: string, path: string) => {
    target = path
    writeFileSync(path, mp4)
    return path
  })
  h.probe.mockReset().mockResolvedValue({
    ok: true,
    meta: { kind: 'video', width: 960, height: 540, durationMs: 3000 }
  })
})

describe('Vidu probe reads the accepted result, never a fresh generation', () => {
  it('sends no download to insecure, credentialled, local or direct-IP URLs', async () => {
    expect(safeViduArtifactUrl(url)).toBe(true)
    for (const value of [
      'file:///a.mp4',
      'http://cdn.example.invalid/a.mp4',
      'https://localhost./a',
      'https://x.localhost/a',
      'https://127.1/a',
      'https://[::1]/a',
      'https://192.168.0.10/a',
      'https://internal/a',
      'https://192.168.0.10./a',
      'https://cdn.local/a',
      'https://u:p@cdn.example.invalid/a',
      'https://cdn.example.invalid:9000/a',
      'https://%'
    ]) {
      await expect(validateViduVideoArtifact(value)).rejects.toMatchObject({
        code: 'VIDU_BAD_OUTPUT'
      })
    }
    expect(h.download).not.toHaveBeenCalled()
    expect(h.probe).not.toHaveBeenCalled()
  })
  it('probes the exact isolated bytes once and removes the entire directory', async () => {
    const { signal } = new AbortController()
    await expect(validateViduVideoArtifact(url, signal)).resolves.toBeUndefined()
    expect(h.download).toHaveBeenCalledExactlyOnceWith(
      url,
      target,
      signal,
      'error',
      2 * 1024 * 1024 * 1024
    )
    expect(target).toMatch(/result\.part$/)
    expect(h.probe).toHaveBeenCalledExactlyOnceWith(target)
    expect(existsSync(dirname(target))).toBe(false)
  })
  it('does not verify a maintenance page or leave a failed probe on disk', async () => {
    h.download.mockImplementationOnce(async (_: string, path: string) => {
      target = path
      writeFileSync(path, '<html>maintenance</html>')
      return path
    })
    await expect(validateViduVideoArtifact(url)).rejects.toMatchObject({ code: 'VIDU_BAD_OUTPUT' })
    expect(h.probe).not.toHaveBeenCalled()
    expect(existsSync(dirname(target))).toBe(false)
  })
  it('cannot substitute a timed sound track for a picture track', async () => {
    h.probe.mockResolvedValueOnce({ ok: true, meta: { kind: 'audio', durationMs: 8000 } })
    await expect(validateViduVideoArtifact(url)).rejects.toMatchObject({ code: 'VIDU_BAD_OUTPUT' })
    expect(h.download).toHaveBeenCalledTimes(1)
    expect(existsSync(dirname(target))).toBe(false)
  })
  it('redacts signed URLs and discards a partial download, without retry', async () => {
    h.download.mockImplementationOnce(async (_: string, path: string) => {
      target = path
      writeFileSync(path, 'partial')
      throw new Error(url)
    })
    const error = await validateViduVideoArtifact(url).catch((error) => error)
    expect(error).toMatchObject({ code: 'DOWNLOAD_FAILED' })
    expect(error.message).not.toContain('must-stay-private')
    expect(h.download).toHaveBeenCalledTimes(1)
    expect(existsSync(dirname(target))).toBe(false)
  })
  it('honors cancellation before transfer and during final checks', async () => {
    const control = new AbortController()
    control.abort()
    await expect(validateViduVideoArtifact(url, control.signal)).rejects.toMatchObject({
      code: 'CANCELLED'
    })
    expect(h.download).not.toHaveBeenCalled()
    const next = new AbortController()
    h.probe.mockImplementationOnce(() => {
      next.abort()
      return { ok: true, meta: { kind: 'video', width: 960, height: 540, durationMs: 3000 } }
    })
    await expect(validateViduVideoArtifact(url, next.signal)).rejects.toMatchObject({
      code: 'CANCELLED'
    })
    expect(existsSync(dirname(target))).toBe(false)
  })
})

// Exercise the actual bounded transport and the same disk reader as production.
// Only replace the network response; use tiny test limits instead of writing GiBs.
async function transfer(body: Uint8Array, responseHeaders?: HeadersInit, limit?: number) {
  const network = vi.fn(
    async () => new Response(Uint8Array.from(body), { headers: responseHeaders })
  )
  vi.stubGlobal('fetch', network)
  const { downloadToTempFile } = await vi.importActual<typeof import('../src/main/gateway/video')>(
    '../src/main/gateway/video'
  )
  h.download.mockImplementationOnce(async (source, path, signal, redirect, maxBytes) => {
    target = path
    return downloadToTempFile(source, path, signal, redirect, limit ?? maxBytes)
  })
  return network
}

describe('Vidu validation transfer, offline bytes only', () => {
  it.each(['declared', 'actual'])('rejects oversized %s payload before probing', async (kind) => {
    const fetch = await transfer(
      mp4,
      kind === 'declared' ? { 'content-length': String(2 ** 31 + 1) } : undefined,
      kind === 'actual' ? 11 : undefined
    )
    await expect(validateViduVideoArtifact(url)).rejects.toMatchObject({ code: 'DOWNLOAD_FAILED' })
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      url,
      expect.objectContaining({ redirect: 'error' })
    )
    expect(h.probe).not.toHaveBeenCalled()
    expect(existsSync(dirname(target))).toBe(false)
  })
  const mediaAvailable = ['ffmpeg', 'ffprobe'].every(
    (tool) => spawnSync(tool, ['-version']).status === 0
  )
  it.skipIf(!mediaAvailable)(
    'accepts a real timed MP4 and rejects a truncated copy with the same header',
    async () => {
      const clip = spawnSync('ffmpeg', [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=blue:s=320x240:r=10:d=1',
        '-threads',
        '1',
        '-c:v',
        'mpeg4',
        '-movflags',
        'frag_keyframe+empty_moov',
        '-f',
        'mp4',
        'pipe:1'
      ])
      expect(clip.status, clip.stderr?.toString()).toBe(0)
      const { probeMedia } = await vi.importActual<typeof import('../src/main/media/media-probe')>(
        '../src/main/media/media-probe'
      )
      h.probe.mockImplementation(probeMedia)
      for (const intact of [true, false]) {
        const fetch = await transfer(intact ? clip.stdout : clip.stdout.subarray(0, 24), {
          'content-type': 'video/mp4'
        })
        const result = validateViduVideoArtifact(url)
        if (intact) await expect(result).resolves.toBeUndefined()
        else await expect(result).rejects.toMatchObject({ code: 'VIDU_BAD_OUTPUT' })
        expect(fetch).toHaveBeenCalledTimes(1)
        expect(existsSync(dirname(target))).toBe(false)
      }
      expect(h.probe).toHaveBeenCalledTimes(2)
    }
  )
})
