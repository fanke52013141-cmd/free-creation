import { EventEmitter } from 'node:events'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderConfig } from '@shared/types'
import type { VideoSubmitInput } from '@shared/contracts'
import { VIDU_BASE_URL } from '@shared/vidu-cli'
import { cliProjectMediaPath } from '../src/main/gateway/cli-project-media'
import {
  generateImageWithVidu,
  pollVidu,
  runViduJson,
  submitVideoWithVidu,
  submitViduWithPaths
} from '../src/main/gateway/vidu-cli'

const mock = vi.hoisted(() => ({
  root: '',
  rows: new Map<string, { path: string; kind: string }>(),
  spawn: vi.fn(),
  probe: vi.fn()
}))
vi.mock('node:child_process', () => ({ spawn: mock.spawn }))
vi.mock('../src/main/media/media-probe', () => ({ probeMedia: mock.probe }))
vi.mock('../src/main/store/db', () => ({
  getDataDir: () => mock.root,
  getDb: () => ({ prepare: () => ({ get: (id: string) => mock.rows.get(id) }) })
}))
vi.mock('../src/main/store/media.repo', () => ({
  getMediaAbsPath: (path: string) => join(mock.root, path)
}))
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

const provider = {
  specId: 'vidu',
  apiKey: 'no-live-secret',
  baseURL: VIDU_BASE_URL
} as ProviderConfig
const image = {
  modelId: 'vidu-image-3.2_image_2_6_fast',
  prompt: 'offline-only',
  referencePaths: []
}
const writes = (): string[][] =>
  mock.spawn.mock.calls.filter(([, args]) => args[1] === 'submit').map(([, args]) => args)
const queries = (): string[][] =>
  mock.spawn.mock.calls.filter(([, args]) => args[1] === 'get').map(([, args]) => args)
const id = 'task-123'
const success = {
  task_id: id,
  state: 'success',
  type: 'text2image',
  creations: [{ uri: 'https://cdn.invalid/output.png' }]
}
const calls: string[] = []
let version = '0.2.47'
let records: unknown[] = []

function put(leaf: string, kind = 'image', projectId = 'p'): string {
  const path = 'projects/' + projectId + '/media/' + leaf
  mock.rows.set(leaf, { path, kind })
  writeFileSync(join(mock.root, path), 'isolated-media')
  return join(mock.root, path)
}

beforeEach(() => {
  mock.root = mkdtempSync(join(tmpdir(), 'vidu-gateway-'))
  for (const key of ['p', 'q'])
    mkdirSync(join(mock.root, 'projects', key, 'media'), { recursive: true })
  mock.rows.clear()
  mock.probe.mockReset().mockImplementation(async (path: string) => ({
    ok: true,
    meta: { kind: path.endsWith('.wav') ? 'audio' : 'video', durationMs: 5000 }
  }))
  calls.length = 0
  version = '0.2.47'
  records = []
  vi.stubEnv('CANVAS_STUDIO_VIDU_PATH', process.execPath)
  mock.spawn.mockReset().mockImplementation((_file: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn()
    })
    queueMicrotask(() => {
      const checking = args[0] === '--version'
      if (!checking) calls.push(args[1])
      const record = checking ? 'vidu-cli v' + version : records.shift()
      const body = Buffer.from(typeof record === 'string' ? record : JSON.stringify(record ?? {}))
      // Split bytes, not strings; multibyte output must survive chunking.
      child.stdout.emit('data', body.subarray(0, 10))
      child.stdout.emit('data', body.subarray(10))
      child.stderr.emit('data', Buffer.from('secret-from-stderr'))
      child.emit('close', Object(record).error ? 1 : 0)
    })
    return child
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(mock.root, { recursive: true, force: true })
})

describe('CLI materialization uses the current project only', () => {
  it('accepts ordinary image/GIF, video and audio files, not a missing/foreign/wrong-kind file', () => {
    for (const [leaf, kind] of [
      ['图.gif', 'image'],
      ['a.mp4', 'video'],
      ['a.wav', 'audio']
    ] as const) {
      const actual = put(leaf, kind)
      expect(cliProjectMediaPath(leaf, kind, 'p')).toEqual(actual)
      expect(() => cliProjectMediaPath(leaf, kind, 'q')).toThrow('不属于')
      expect(() => cliProjectMediaPath(leaf, kind, '../p')).toThrow('项目标识')
    }
    expect(() => cliProjectMediaPath('a.wav', 'image', 'p')).toThrow('类型')
    expect(() => cliProjectMediaPath('missing', 'image', 'p')).toThrow()
    mock.rows.set('bad', { path: 'projects/p/media/../../q/media/x.jpg', kind: 'image' })
    expect(() => cliProjectMediaPath('bad', 'image', 'p')).toThrow('不属于')
  })

  it('refuses an external hard link, directory symlink or Windows junction', () => {
    const foreign = put('from-q.jpg', 'image', 'q')
    linkSync(foreign, join(mock.root, 'projects/p/media/hard.jpg'))
    mock.rows.set('hard', { path: 'projects/p/media/hard.jpg', kind: 'image' })
    expect(() => cliProjectMediaPath('hard', 'image', 'p')).toThrow('文件不可用')
    const link = join(mock.root, 'projects/p-link')
    symlinkSync(
      join(mock.root, 'projects/q'),
      link,
      process.platform === 'win32' ? 'junction' : 'dir'
    )
    put('other.jpg', 'image', 'q')
    mock.rows.set('link', { path: 'projects/p-link/media/other.jpg', kind: 'image' })
    expect(() => cliProjectMediaPath('link', 'image', 'p-link')).toThrow('文件不可用')
    expect(mock.spawn).not.toHaveBeenCalled()
  })
})

describe('Vidu submit, version gate and receipt lifetime (no live provider)', () => {
  it('retains old GET support but never permits a stale version to submit', async () => {
    version = '0.2.33'
    records = [success]
    expect((await pollVidu(provider, id)).status).toBe('succeeded')
    const reserve = vi.fn()
    await expect(
      generateImageWithVidu(provider, image, undefined, undefined, undefined, reserve)
    ).rejects.toMatchObject({ code: 'VIDU_CLI_VERSION' })
    expect(reserve).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
  })

  it('isolates credentials in env, persists acceptance before GET and never uses a shell', async () => {
    records = [{ task_id: id }, success]
    const result = await generateImageWithVidu(
      provider,
      image,
      undefined,
      async (received) => {
        expect(received).toBe(id)
        calls.push('accepted')
      },
      undefined,
      async () => {
        calls.push('reserve')
      }
    )
    expect(result).toBe('https://cdn.invalid/output.png')
    expect(calls).toEqual(['reserve', 'submit', 'accepted', 'get'])
    expect(queries()).toEqual([['task', 'get', id, '--details']])
    for (const [, args, options] of mock.spawn.mock.calls) {
      expect(options.shell).toBe(false)
      expect(args.join(' ')).not.toContain(provider.apiKey)
      if (args[0] === 'task') expect(options.env.VIDU_TOKEN).toBe(provider.apiKey)
    }
  })

  it('resumption does not reserve, upload or submit, even if local source files were removed', async () => {
    const reserve = vi.fn()
    const accepted = vi.fn()
    records = [success]
    await generateImageWithVidu(
      provider,
      { ...image, referencePaths: ['absent.png'] },
      undefined,
      accepted,
      id,
      reserve
    )
    expect(calls).toEqual(['get'])
    expect(accepted).not.toHaveBeenCalled()
    expect(reserve).not.toHaveBeenCalled()
  })

  it.each([400, 401, 403, 429, 502, 504, 408, 409])(
    'submission HTTP %i never replays on its own',
    async (http_status) => {
      const rejected = vi.fn()
      records = [
        { ok: false, error: { type: 'http_error', http_status, message: 'no-live-secret' } }
      ]
      await expect(
        generateImageWithVidu(provider, image, undefined, undefined, undefined, vi.fn(), rejected)
      ).rejects.not.toThrow(/no-live-secret|secret-from-stderr/)
      expect(writes()).toHaveLength(1)
      expect(rejected).toHaveBeenCalledTimes([400, 401, 403, 429].includes(http_status) ? 1 : 0)
    }
  )

  it.each([
    { task_id: 'invalid/id' },
    {},
    'non-JSON private payload',
    { task_id: Number.MAX_SAFE_INTEGER + 1 }
  ])('never clears a reservation for a missing or malformed receipt %#', async (response) => {
    const rejected = vi.fn()
    records = [response]
    await expect(
      generateImageWithVidu(provider, image, undefined, undefined, undefined, vi.fn(), rejected)
    ).rejects.toMatchObject({ code: 'VIDU_BAD_OUTPUT' })
    expect(rejected).not.toHaveBeenCalled()
    expect(writes()).toHaveLength(1)
    expect(queries()).toEqual([])
  })

  it('local validation rejects without leaking prompt, path or signed URL; invalid input never reserves', async () => {
    const rejected = vi.fn()
    const reserve = vi.fn()
    await expect(
      generateImageWithVidu(
        provider,
        { ...image, prompt: ' ' },
        undefined,
        undefined,
        undefined,
        reserve,
        rejected
      )
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(reserve).not.toHaveBeenCalled()
    expect(rejected).not.toHaveBeenCalled()
    records = [
      {
        error: {
          type: 'client_error',
          message: '/private/file.jpg https://cdn.invalid?token=no-live-secret duration=4'
        }
      }
    ]
    await expect(
      generateImageWithVidu(provider, image, undefined, undefined, undefined, reserve, rejected)
    ).rejects.not.toThrow(/private|token|no-live|secret-from-stderr/)
    expect(rejected).toHaveBeenCalledTimes(1)
  })

  it.each([
    [{ task_id: 'wrong', state: 'success' }, false],
    [{ ...success, type: 'character2video' }, false],
    [{ task_id: id, state: 'failed' }, true],
    [{ task_id: id, state: 'cancelled' }, false],
    [{ ok: false, error: { http_status: 401 } }, false],
    [{ task_id: id, state: 'success', creations: [] }, false]
  ])('clears an accepted image only for explicit failure %#', async (state, release) => {
    const rejected = vi.fn()
    records = [state]
    await expect(
      generateImageWithVidu(provider, image, undefined, undefined, id, undefined, rejected)
    ).rejects.toThrow()
    expect(rejected).toHaveBeenCalledTimes(release ? 1 : 0)
    expect(calls).toEqual(['get'])
  })

  it('cancellation after receipt never reaches a second write and cannot clear that receipt', async () => {
    const controller = new AbortController()
    const rejected = vi.fn()
    records = [{ task_id: id }]
    await expect(
      generateImageWithVidu(
        provider,
        image,
        controller.signal,
        () => controller.abort(),
        undefined,
        vi.fn(),
        rejected
      )
    ).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(calls).toEqual(['submit'])
    expect(rejected).not.toHaveBeenCalled()
  })

  it('blocks credentialless and off-domain calls before starting a binary', async () => {
    await expect(
      runViduJson({ ...provider, apiKey: '' }, ['quota', 'credit'])
    ).rejects.toMatchObject({ code: 'PROVIDER_NO_KEY' })
    await expect(
      runViduJson({ ...provider, baseURL: 'https://service.vidu.cn.evil.invalid' }, [
        'quota',
        'credit'
      ])
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(mock.spawn).not.toHaveBeenCalled()
  })

  it('resolves ordered images, old+new video IDs once, and audio without changing media kinds', async () => {
    const paths = [put('b.png'), put('a.png'), put('s.wav', 'audio'), put('v.mp4', 'video')]
    records = [{ task_id: id }]
    const input = {
      modelId: 'happywan',
      projectId: 'p',
      mode: 'reference',
      prompt: 'test',
      referenceImageMediaIds: ['b.png', 'a.png'],
      referenceVideoMediaIds: ['v.mp4'],
      referenceVideoMediaId: 'v.mp4',
      referenceAudioMediaIds: ['s.wav']
    } as VideoSubmitInput
    expect(await submitVideoWithVidu(provider, input)).toBe(id)
    expect(writes()[0].slice(-4)).toEqual([
      '--image=' + paths[0],
      '--image=' + paths[1],
      '--audio=' + paths[2],
      '--video=' + paths[3]
    ])
    await expect(submitVideoWithVidu(provider, { ...input, projectId: 'q' })).rejects.toThrow(
      '不属于'
    )
    expect(writes()).toHaveLength(1)
  })

  it('checks Q2 Pro frame budget and Wan input + output duration before any CLI call', async () => {
    const a = {
      mode: 'reference' as const,
      prompt: 'test',
      resolution: '1080p',
      imagePaths: ['i'],
      videoPaths: ['a.mp4', 'b.mp4']
    }
    await expect(
      submitViduWithPaths(provider, {
        ...a,
        modelId: '3.1_pro',
        duration: 5,
        imagePaths: ['i', 'j', 'k']
      })
    ).rejects.toThrow('12')
    await expect(
      submitViduWithPaths(provider, { ...a, modelId: 'viduq2-drama-std', duration: 21 })
    ).rejects.toThrow('30')
    expect(mock.spawn).not.toHaveBeenCalled()
  })
})
