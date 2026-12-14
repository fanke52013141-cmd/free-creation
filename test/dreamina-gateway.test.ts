// 离线网关回归：只替换外部进程、数据库和探针；走实际适配器、文件系统与图片解码。
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createCanvas } from '@napi-rs/canvas'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  assertDreaminaAccount,
  dreaminaMediaPath,
  generateImageWithDreamina,
  pollVideoWithDreamina,
  probeDreamina,
  submitVideoWithDreamina,
  withDreaminaSlot
} from '../src/main/gateway/dreamina-cli'

const doubles = vi.hoisted(() => ({
  spawn: vi.fn(),
  probeMedia: vi.fn(),
  root: '',
  rows: new Map<string, { path: string; kind: string }>()
}))
vi.mock('node:child_process', () => ({ spawn: doubles.spawn }))
vi.mock('electron', () => ({ app: { isPackaged: false } }))
vi.mock('../src/main/media/media-probe', () => ({ probeMedia: doubles.probeMedia }))
vi.mock('../src/main/store/db', () => ({
  getDataDir: () => doubles.root,
  getDb: () => ({ prepare: () => ({ get: (id: string) => doubles.rows.get(id) }) })
}))
vi.mock('../src/main/store/media.repo', () => ({
  getMediaAbsPath: (path: string) => join(doubles.root, path)
}))
vi.mock('../src/main/gateway/factory', () => ({
  GatewayError: class GatewayError extends Error {
    constructor(
      public code: string,
      message: string
    ) {
      super(message)
    }
  }
}))

interface Response {
  stdout?: string
  stderr?: string
  code?: number
}
const image = { modelId: '4.7', resolution: '2k', prompt: 'x', referencePaths: [] }
const video = {
  modelId: 'seedance2.0',
  mode: 'reference' as const,
  prompt: 'x',
  projectId: 'p',
  nodeId: 'n',
  providerId: 'provider',
  params: { resolution: '720p', duration: 5 },
  referenceImageMediaIds: ['a']
}
const png = createCanvas(8, 8).toBuffer('image/png')
// 轨道、时长由可控探针提供；此容器头只检测有没有错误接收其它类型字节。
const mp4 = Buffer.from('000000186674797069736f6d00000200', 'hex')
const receipt = { submit_id: 'task-123', gen_status: 'success' }
const json = (value: unknown): Response => ({ stdout: JSON.stringify(value) })
const command = (name: string): string[][] =>
  doubles.spawn.mock.calls.map((call) => call[1] as string[]).filter((args) => args[0] === name)
const directory = (args: string[]): string | undefined =>
  args.find((item) => item.startsWith('--download_dir='))?.slice('--download_dir='.length)
let reply: (args: string[]) => Response
let version: string
let credit: Response

function asset(id: string, ext: string, kind: string, bytes: Buffer): void {
  const path = 'projects/p/media/' + id + ext
  doubles.rows.set(id, { path, kind })
  writeFileSync(join(doubles.root, path), bytes)
}

beforeEach(async () => {
  doubles.root = mkdtempSync(join(tmpdir(), 'fc-dreamina-test-'))
  mkdirSync(join(doubles.root, 'projects/p/media'), { recursive: true })
  asset('a', '.png', 'image', png)
  asset('b', '.png', 'image', png)
  asset('v', '.mp4', 'video', mp4)
  asset('s', '.wav', 'audio', Buffer.from('wav'))
  doubles.probeMedia.mockReset().mockImplementation(async (path: string) => ({
    ok: true,
    meta: {
      kind: path.endsWith('.wav') ? 'audio' : 'video',
      durationMs: 8000,
      width: 1280,
      height: 720
    }
  }))
  version = '1.4.22'
  credit = json({ user_id: 'user-1', total_credit: 1 })
  reply = () => json(receipt)
  doubles.spawn.mockReset().mockImplementation((_file: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn()
    })
    queueMicrotask(() => {
      const output =
        args[0] === '--version'
          ? json({ version })
          : args[0] === 'user_credit'
            ? credit
            : reply(args)
      child.stdout.end(output.stdout ?? '')
      child.stderr.end(output.stderr ?? '')
      child.emit('close', output.code ?? 0)
    })
    return child
  })
  await probeDreamina()
  doubles.spawn.mockClear()
})

afterEach(() => {
  doubles.rows.clear()
  rmSync(doubles.root, { recursive: true, force: true })
})

describe('账号与版本门槛', () => {
  it('超长数字用户 ID 精确绑定，余额变化不影响身份，切换账号不再发单或取回', async () => {
    credit = { stdout: '{"user_id":9007199254740993,"total_credit":1}' }
    const bound = await assertDreaminaAccount()
    expect(bound).toBe(createHash('sha256').update('dreamina:9007199254740993').digest('hex'))
    credit = { stdout: '{"user_id":"9007199254740993","total_credit":0}' }
    await expect(assertDreaminaAccount(bound)).resolves.toBe(bound)
    credit = { stdout: '{"user_id":9007199254740992,"total_credit":0}' }
    const before = vi.fn()
    await expect(submitVideoWithDreamina(video, before, bound)).rejects.toMatchObject({
      code: 'PROVIDER_DRIFTED'
    })
    await expect(pollVideoWithDreamina('task-123', bound)).rejects.toMatchObject({
      code: 'TASK_OUTCOME_UNKNOWN'
    })
    expect(before).not.toHaveBeenCalled()
    expect(command('multimodal2video')).toHaveLength(0)
    expect(command('query_result')).toHaveLength(0)
    credit = json({ total_credit: 0 })
    await expect(assertDreaminaAccount()).rejects.toMatchObject({ code: 'DREAMINA_BAD_OUTPUT' })
  })

  it('发单前无法验证账号与已发单后回执缺失采用不同错误分类', async () => {
    const account = await assertDreaminaAccount()
    credit = { stdout: 'not json' }
    const before = vi.fn()
    await expect(submitVideoWithDreamina(video, before, account)).rejects.toMatchObject({
      code: 'DREAMINA_ACCOUNT_UNVERIFIED'
    })
    expect(before).not.toHaveBeenCalled()
    expect(command('multimodal2video')).toHaveLength(0)
    credit = json({ user_id: 'user-1' })
    reply = () => json({ gen_status: 'querying' })
    await expect(submitVideoWithDreamina(video, before, account)).rejects.toMatchObject({
      code: 'DREAMINA_BAD_OUTPUT'
    })
    expect(before).toHaveBeenCalledTimes(1)
    expect(command('multimodal2video')).toHaveLength(1)
  })

  it('旧版仍可用旧模型、续查原单；新型号必须先升级，且不提前记账', async () => {
    version = '1.4.21'
    await probeDreamina()
    const before = vi.fn()
    await expect(submitVideoWithDreamina(video, before)).rejects.toMatchObject({
      code: 'DREAMINA_CLI_VERSION'
    })
    expect(before).not.toHaveBeenCalled()
    await expect(submitVideoWithDreamina({ ...video, modelId: 'seedance2.5' })).resolves.toBe(
      'task-123'
    )
    await expect(pollVideoWithDreamina('task-123')).resolves.toMatchObject({ status: 'succeeded' })
    version = 'untrusted'
    await probeDreamina()
    await expect(generateImageWithDreamina(image)).rejects.toMatchObject({
      code: 'DREAMINA_CLI_VERSION'
    })
    expect(command('text2image')).toHaveLength(0)
  })
})

describe('即梦图片原单与正式产物', () => {
  it('先异步记账再发单，仅接受正式目录内的解码图片，签名预览不会输出', async () => {
    const order: string[] = []
    const before = async (): Promise<void> => {
      await Promise.resolve()
      order.push('before')
    }
    let dir = ''
    reply = (args) => {
      order.push(args[0])
      if (directory(args)) {
        dir = directory(args)!
        writeFileSync(join(dir, 'result.png'), png)
      }
      return json({
        ...receipt,
        result_json: { images: [{ image_url: 'https://preview.invalid/signature' }] }
      })
    }
    const result = await generateImageWithDreamina(
      image,
      undefined,
      (id) => order.push(id),
      undefined,
      before
    )
    expect(result).toBe('data:image/png;base64,' + png.toString('base64'))
    expect(order).toEqual(['before', 'text2image', 'task-123', 'query_result'])
    expect(command('text2image')[0]).toContain('--generate_num=1')
    expect(existsSync(dir)).toBe(false)
  })

  it('受理后即使 CLI 退出非零也保留任务号，下载失败后只续查原单，不读取失效原料', async () => {
    const accepted = vi.fn()
    const before = vi.fn()
    const rejected = vi.fn()
    const dirs: string[] = []
    reply = (args) => {
      const dir = directory(args)
      if (dir) {
        dirs.push(dir)
        writeFileSync(join(dir, 'result.png'), dirs.length === 1 ? Buffer.from('html') : png)
      }
      return { ...json(receipt), code: args[0] === 'text2image' ? 1 : 0 }
    }
    await expect(
      generateImageWithDreamina(image, undefined, accepted, undefined, before, rejected)
    ).rejects.toMatchObject({ code: 'DOWNLOAD_FAILED' })
    const old = { ...image, referencePaths: ['/stale/removed.png'] }
    await expect(
      generateImageWithDreamina(old, undefined, accepted, 'task-123', before, rejected)
    ).resolves.toContain('data:image/png;base64,')
    expect(accepted).toHaveBeenCalledExactlyOnceWith('task-123')
    expect(before).toHaveBeenCalledTimes(1)
    expect(rejected).not.toHaveBeenCalled()
    expect(command('text2image')).toHaveLength(1)
    expect(command('query_result')).toHaveLength(3)
    expect(dirs.every((dir) => !existsSync(dir))).toBe(true)
  })

  it('排队期间取消不发单；提交后取消仍保存任务号且不重发', async () => {
    const controller = new AbortController()
    const before = vi.fn()
    const accepted = vi.fn()
    let release!: () => void
    const busy = withDreaminaSlot(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        })
    )
    const queued = generateImageWithDreamina(image, controller.signal, accepted, undefined, before)
    await new Promise<void>((resolve) => setImmediate(resolve))
    controller.abort()
    release()
    await busy
    await expect(queued).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(before).not.toHaveBeenCalled()
    const sent = new AbortController()
    reply = () => {
      sent.abort()
      return json(receipt)
    }
    await expect(
      generateImageWithDreamina(image, sent.signal, accepted, undefined, before)
    ).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(accepted).toHaveBeenCalledExactlyOnceWith('task-123')
    expect(command('text2image')).toHaveLength(1)
    expect(command('query_result')).toHaveLength(0)
  })

  it('排队估计不影响取消与其他节点，已受理图片仍可按同一原单恢复', async () => {
    const controller = new AbortController()
    let accepted!: () => void
    const barrier = new Promise<void>((resolve) => {
      accepted = resolve
    })
    reply = (args) =>
      args[0] === 'text2image'
        ? json({ submit_id: 'task-123', gen_status: 'querying', estimated_remaining_seconds: 120 })
        : json(receipt)
    const pending = generateImageWithDreamina(image, controller.signal, accepted)
    await barrier
    await expect(pollVideoWithDreamina('task-123')).resolves.toMatchObject({ status: 'succeeded' })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(command('text2image')).toHaveLength(1)
    expect(command('query_result')).toHaveLength(1)
  })

  it('明确拒绝与未知结果分开，不回显 CLI 原文，不用 VIP 替换或重发', async () => {
    const rejected = vi.fn()
    const secret = 'https://signed.invalid/image?key=secret'
    reply = () => ({ code: 1, stderr: 'ExceedConcurrencyLimit ret=1310 ' + secret })
    await expect(
      generateImageWithDreamina(image, undefined, undefined, undefined, undefined, rejected)
    ).rejects.toMatchObject({ code: 'DREAMINA_CONCURRENCY_LIMIT' })
    expect(rejected).toHaveBeenCalledTimes(1)
    reply = () => ({ code: 0, stdout: 'invalid ' + secret })
    const error = await generateImageWithDreamina(
      image,
      undefined,
      undefined,
      undefined,
      undefined,
      rejected
    ).catch((value) => value)
    expect(error.code).toBe('DREAMINA_BAD_OUTPUT')
    expect(error.message).not.toContain(secret)
    expect(rejected).toHaveBeenCalledTimes(1)
    expect(command('text2image')).toHaveLength(2)
    reply = () => ({ ...json({ gen_status: 'fail', fail_reason: '额度不足' }), code: 1 })
    await expect(
      generateImageWithDreamina(image, undefined, undefined, undefined, undefined, rejected)
    ).rejects.toMatchObject({ code: 'DREAMINA_TASK_FAILED' })
    expect(rejected).toHaveBeenCalledTimes(2)
    expect(command('text2image')).toHaveLength(3)
  })
})

describe('视频素材与双入口', () => {
  it('首帧尾帧次序稳定；先验拒绝跨项目、伪装媒体和不可读图片', async () => {
    const input = {
      ...video,
      mode: 'first-last-frame' as const,
      referenceImageMediaIds: [],
      firstFrameMediaId: 'b',
      lastFrameMediaId: 'a'
    }
    await submitVideoWithDreamina(input)
    const args = command('frames2video')[0]
    expect(args).toContain('--first=' + dreaminaMediaPath('b', '首帧', 'p', 'image'))
    expect(args).toContain('--last=' + dreaminaMediaPath('a', '尾帧', 'p', 'image'))
    for (const invalid of [{ projectId: 'other' }, { firstFrameMediaId: 's' }])
      await expect(submitVideoWithDreamina({ ...input, ...invalid })).rejects.toMatchObject({
        code: 'INVALID_INPUT'
      })
    asset('a', '.png', 'image', Buffer.from('not an image'))
    await expect(submitVideoWithDreamina(input)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(command('frames2video')).toHaveLength(1)
  })

  it('分开核对音视频各自的逐段及累计时长，2.5 可纯音频，2.0 不可', async () => {
    const both = { ...video, referenceAudioMediaIds: ['s'], referenceVideoMediaIds: ['v'] }
    await expect(submitVideoWithDreamina(both)).resolves.toBe('task-123')
    const audio = { ...video, referenceImageMediaIds: [], referenceAudioMediaIds: ['s'] }
    await expect(submitVideoWithDreamina(audio)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(submitVideoWithDreamina({ ...audio, modelId: 'seedance2.5' })).resolves.toBe(
      'task-123'
    )
    asset('s2', '.wav', 'audio', Buffer.from('wav'))
    await expect(
      submitVideoWithDreamina({ ...video, referenceAudioMediaIds: ['s', 's2'] })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    doubles.probeMedia.mockResolvedValueOnce({
      ok: true,
      meta: { kind: 'video', durationMs: 1999 }
    })
    await expect(
      submitVideoWithDreamina({ ...video, referenceVideoMediaIds: ['v'] })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(command('multimodal2video')).toHaveLength(2)
  })

  it('1015 只表示尚不可查，回执错配与失效需保留原单；失败内容脱敏', async () => {
    reply = () => ({ code: 1, stderr: 'get_history_by_ids failed: ret=1015' })
    await expect(pollVideoWithDreamina('task-123')).resolves.toEqual({ status: 'running' })
    reply = () => json(receipt)
    await expect(pollVideoWithDreamina('other')).rejects.toMatchObject({
      code: 'TASK_OUTCOME_UNKNOWN'
    })
    reply = () => json({ ...receipt, gen_status: 'fail', fail_reason: 'private /local/file' })
    const state = await pollVideoWithDreamina('task-123')
    expect(state.status).toBe('failed')
    expect(state.error).not.toContain('private')
    expect(command('multimodal2video')).toHaveLength(0)
  })

  it('仅在拿到受控暂存位置后写入已核验的 MP4，错任务、错误类型、硬链接不入库', async () => {
    const target = join(doubles.root, 'video.part')
    const source = join(doubles.root, 'outside.mp4')
    writeFileSync(source, mp4)
    let variant = 'ok'
    const dirs: string[] = []
    reply = (args) => {
      const dir = directory(args)
      if (dir) {
        dirs.push(dir)
        const path = join(dir, 'download.mp4')
        if (variant === 'link') linkSync(source, path)
        else writeFileSync(path, variant === 'wrong-type' ? png : mp4)
      }
      return json({
        ...receipt,
        ...(variant === 'other' ? { submit_id: 'different' } : {}),
        result_json: { videos: [{ video_url: 'https://preview.invalid/secret' }] }
      })
    }
    const ready = await pollVideoWithDreamina('task-123')
    expect(ready).not.toHaveProperty('url')
    expect(dirs).toHaveLength(0)
    for (variant of ['other', 'wrong-type', 'link']) {
      await expect(ready.downloadTo!(target)).rejects.toThrow()
      expect(existsSync(target)).toBe(false)
    }
    variant = 'ok'
    await ready.downloadTo!(target)
    expect(readFileSync(target)).toEqual(mp4)
    expect(readFileSync(source)).toEqual(mp4)
    expect(dirs.every((dir) => !existsSync(dir))).toBe(true)
    expect(readdirSync(doubles.root)).not.toContain('download.mp4')
  })
})
