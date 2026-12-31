// 生图网关三驱动单测：全部外部依赖（fetch / AI SDK / media 仓库 / 供应商仓库）mock 掉，
// 只验证驱动分发的提交体、轮询、解析与落盘契约。
// ToAPIS 任务查询/上传端点的真实路径在验收阶段冒烟确认（docs/IMAGE_PROVIDER_GATEWAY_PLAN.md §10）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import type { ImageGenerateInput } from '../src/shared/contracts'
import type { ProviderConfig } from '../src/shared/types'

vi.mock('../src/main/store/media.repo', () => ({
  readMediaBuffer: vi.fn(),
  saveBufferAsset: vi.fn()
}))

vi.mock('../src/main/gateway/factory', () => ({
  GatewayError: class GatewayError extends Error {
    code: string
    constructor(code: string, message: string) {
      super(message)
      this.code = code
    }
  },
  requireProvider: vi.fn(),
  createImageModel: vi.fn()
}))

vi.mock('ai', () => ({
  generateImage: vi.fn()
}))

import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { generateImage } from 'ai'
import { generateImageEditToAsset, generateImageToAsset, setImageNetworkFetch } from '../src/main/gateway/image'
import { DEFAULT_IMAGE_EDIT_CONFIG } from '../src/shared/image-edit'
import { imageCapabilitiesFor } from '../src/shared/image-capabilities'
import { readMediaBuffer, saveBufferAsset } from '../src/main/store/media.repo'
import { createImageModel, requireProvider } from '../src/main/gateway/factory'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import type { DiagnosticsEventInput } from '../src/shared/observability'

const generateImageMock = vi.mocked(generateImage)
const readMediaBufferMock = vi.mocked(readMediaBuffer)
const saveBufferAssetMock = vi.mocked(saveBufferAsset)
const requireProviderMock = vi.mocked(requireProvider)

const OUT_URL = 'https://cdn.example.com/out-1.png'

function makeProvider(specId: ProviderConfig['specId']): ProviderConfig {
  return {
    id: 'p1',
    name: '测试供应商',
    specId,
    baseURL: 'https://gateway.example.com/v1',
    apiKey: 'test-key',
    models: [],
    createdAt: 0
  }
}

function makeInput(overrides: Partial<ImageGenerateInput> = {}): ImageGenerateInput {
  return {
    projectId: 'proj-1',
    providerId: 'p1',
    modelId: 'gpt-image-2',
    prompt: '未来城市夜景海报',
    size: '1:1',
    resolution: '2k',
    ...overrides
  }
}

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })

/** 推进假时钟触发轮询；轮数取富余值，多推无副作用。 */
async function advancePolling(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await vi.advanceTimersByTimeAsync(2_500)
  }
}

const validPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAAvSURBVFiF7c4xAQAwDIAwNv+eWxl9ggHypqbD/uUcAAAAAAAAAAAAAAAAAACgagEw4wI+0ujnJgAAAABJRU5ErkJggg==', 'base64')

describe('image gateway drivers', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    saveBufferAssetMock.mockReset()
    saveBufferAssetMock.mockImplementation(async (_projectId, buf, ext, name) => ({
      id: 'asset-1',
      kind: 'image',
      mime: 'image/png',
      path: `projects/proj-1/media/asset-1${ext}`,
      sizeBytes: buf.length,
      createdAt: 0,
      name
    }))
    readMediaBufferMock.mockReset()
    generateImageMock.mockReset()
  })

  afterEach(() => {
    setImageNetworkFetch(undefined)
    setGatewayEventSink(null)
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  describe('toapis-task 驱动', () => {
    it.each([['auto', '9:16', 32, 57], ['1:1', '1:1', 32, 32]] as const)(
      'P 图比例 %s 提交 %s，落盘针对自动画幅保留原图比例',
      async (aspectRatio, requestedRatio, outputWidth, outputHeight) => {
        const portrait = createCanvas(90, 160).toBuffer('image/png')
        const square = createCanvas(32, 32)
        square.getContext('2d').fillRect(0, 0, 32, 32)
        const result = square.toBuffer('image/png')
        const resultUrl = 'data:image/png;base64,' + result.toString('base64')
        const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
          const url = String(input)
          if (url.endsWith('/uploads/images')) return jsonResponse({ url: 'https://cdn.example.com/portrait.png' })
          return jsonResponse({ status: 'completed', data: [{ url: resultUrl }] })
        })
        vi.stubGlobal('fetch', fetchMock)
        requireProviderMock.mockReturnValue(makeProvider('toapis'))

        await generateImageEditToAsset({
          projectId: 'proj-1', providerId: 'p1', modelId: 'gpt-image-2', sourceMediaId: 'portrait',
          prompt: '把围巾换成蓝色', size: 'auto',
          config: { ...DEFAULT_IMAGE_EDIT_CONFIG, instruction: '把围巾换成蓝色', aspectRatio }
        }, [portrait], undefined, undefined, { width: 90, height: 160 })

        const submission = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/images/generations'))
        const wire = JSON.parse(String(submission?.[1]?.body))
        expect(wire.size).toBe(requestedRatio)
        expect(wire).not.toHaveProperty('aspectRatio')
        expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/images/generations'))).toHaveLength(1)
        const stored = saveBufferAssetMock.mock.calls[0][1]
        const image = await loadImage(stored)
        expect([image.width, image.height]).toEqual([outputWidth, outputHeight])
        if (aspectRatio === 'auto') {
          expect(wire.prompt).toContain('保留第一张原图的画幅比例、取景')
          const preview = createCanvas(image.width, image.height).getContext('2d')
          preview.drawImage(image, 0, 0)
          expect(preview.getImageData(16, 0, 1, 1).data[3]).toBe(0)
          expect(preview.getImageData(0, 14, 1, 1).data[3]).toBe(255)
        } else {
          expect(wire.prompt).toBe('把围巾换成蓝色')
          expect(stored.equals(result)).toBe(true)
        }
      }
    )

    it('文生图：提交体只带文档化字段（比例串 size、分辨率、透明背景），轮询完成后下载落盘', async () => {
      const pollResponses = [
        { id: 'task_1', status: 'in_progress', progress: 40 },
        {
          id: 'task_1',
          status: 'completed',
          progress: 100,
          data: [{ url: OUT_URL }]
        }
      ]
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/images/generations') && (init?.method ?? 'GET') === 'POST') {
          return jsonResponse({
            id: 'task_1',
            object: 'generation.task',
            status: 'queued',
            progress: 0
          })
        }
        if (url.includes('/images/generations/task_1')) {
          return jsonResponse(
            pollResponses.shift() ?? {
              id: 'task_1',
              status: 'completed',
              progress: 100,
              data: [{ url: OUT_URL }]
            }
          )
        }
        if (url === OUT_URL) {
          return new Response(new Uint8Array(validPng), {
            status: 200,
            headers: { 'content-type': 'image/png' }
          })
        }
        return new Response(`unexpected ${url}`, { status: 500 })
      })
      vi.stubGlobal('fetch', fetchMock)
      requireProviderMock.mockReturnValue(makeProvider('toapis'))

      const pending = generateImageToAsset(makeInput({ background: 'transparent' }))
      await advancePolling()
      await pending

      const submitCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url).endsWith('/images/generations') && init?.method === 'POST'
      )
      expect(submitCall).toBeDefined()
      const submitBody = JSON.parse(String((submitCall![1] as RequestInit).body))
      expect(submitBody).toMatchObject({
        model: 'gpt-image-2',
        prompt: '未来城市夜景海报',
        size: '1:1',
        resolution: '2k',
        background: 'transparent',
        n: 1,
        response_format: 'url'
      })
      // quality 不属于 gpt-image-2 的文档字段；能力表关闭后网关不得再注入。
      expect(submitBody.quality).toBeUndefined()
      expect(submitBody.reference_images).toBeUndefined()
      expect(saveBufferAssetMock).toHaveBeenCalledWith(
        'proj-1',
        expect.any(Buffer),
        '.png',
        '未来城市夜景海报'
      )
    })

    it('图生图全程使用桌面网络：本地图先上传换 URL；任务回显参考图不会被误当结果', async () => {
      const REF_URL = 'https://cdn.example.com/ref-1.png'
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/uploads/images') && (init?.method ?? 'GET') === 'POST') {
          return jsonResponse({ url: REF_URL })
        }
        if (url.endsWith('/images/generations') && (init?.method ?? 'GET') === 'POST') {
          return jsonResponse({ id: 'task_2', status: 'queued' })
        }
        if (url.includes('/images/generations/task_2')) {
          return jsonResponse({
            id: 'task_2',
            status: 'completed',
            progress: 100,
            input: { reference_images: [REF_URL] },
            data: [{ url: OUT_URL }]
          })
        }
        if (url === OUT_URL) {
          return new Response(new Uint8Array(validPng), {
            status: 200,
            headers: { 'content-type': 'image/png' }
          })
        }
        return new Response(`unexpected ${url}`, { status: 500 })
      })
      const directFetch = vi.fn(() => {
        throw new Error('不得绕过桌面代理走 Node 直连')
      })
      vi.stubGlobal('fetch', directFetch)
      setImageNetworkFetch(fetchMock)
      requireProviderMock.mockReturnValue(makeProvider('toapis'))
      readMediaBufferMock.mockResolvedValue({ buf: Buffer.from('local-ref'), mime: 'image/png' })

      const pending = generateImageToAsset(makeInput({ referenceMediaIds: ['media-1'] }))
      await advancePolling()
      await pending
      expect(directFetch).not.toHaveBeenCalled()

      const submitCall = fetchMock.mock.calls.find(
        ([url, init]) => String(url).endsWith('/images/generations') && init?.method === 'POST'
      )
      const submitBody = JSON.parse(String((submitCall![1] as RequestInit).body))
      expect(submitBody.reference_images).toEqual([REF_URL])
      // 结果必须落盘为 out-1 下载内容，而不是参考图
      expect(saveBufferAssetMock).toHaveBeenCalledWith(
        'proj-1',
        expect.toSatisfy((buf: Buffer) => buf.equals(validPng)),
        '.png',
        expect.any(String)
      )
    })

    it('任务失败时抛出带供应商原始信息的错误', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input)
          if (url.endsWith('/images/generations')) {
            return jsonResponse({ id: 'task_3', status: 'queued' })
          }
          if (url.includes('/images/generations/task_3')) {
            return jsonResponse({ id: 'task_3', status: 'failed', error: { message: '内容违规' } })
          }
          return new Response(`unexpected ${url} ${String(init?.method)}`, { status: 500 })
        })
      )
      requireProviderMock.mockReturnValue(makeProvider('toapis'))

      const pending = generateImageToAsset(makeInput())
      // 先挂上 catch 再推进时钟，避免 vitest 把异步拒绝记为 unhandled rejection。
      const guarded = pending.catch((e: Error) => e)
      await advancePolling()
      const error = await guarded
      expect((error as Error & { code?: string }).code).toBe('TOAPIS_TASK_FAILED')
      expect(error.message).toContain('内容违规')
    })

    it('ToAPIS 直接返回图片 URL 时免轮询直接落盘', async () => {
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/images/generations') && (init?.method ?? 'GET') === 'POST') {
          return jsonResponse({
            created: Date.now(),
            data: [{ url: OUT_URL }]
          })
        }
        if (url === OUT_URL) {
          return new Response(new Uint8Array(validPng), {
            status: 200,
            headers: { 'content-type': 'image/png' }
          })
        }
        return new Response(`unexpected ${url}`, { status: 500 })
      })
      vi.stubGlobal('fetch', fetchMock)
      requireProviderMock.mockReturnValue(makeProvider('toapis'))

      await generateImageToAsset(makeInput({ modelId: 'gpt-image-2' }))

      expect(saveBufferAssetMock).toHaveBeenCalledWith(
        'proj-1',
        expect.toSatisfy((buf: Buffer) => buf.equals(validPng)),
        '.png',
        '未来城市夜景海报'
      )
    })

    it('兼容 task_id 字段与 SUCCESS 大写状态', async () => {
      const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/images/generations') && (init?.method ?? 'GET') === 'POST') {
          return jsonResponse({ task_id: 'task_custom_1' })
        }
        if (url.includes('/images/generations/task_custom_1')) {
          return jsonResponse({
            id: 'task_custom_1',
            status: 'SUCCESS',
            output: [OUT_URL]
          })
        }
        if (url === OUT_URL) {
          return new Response(new Uint8Array(validPng), {
            status: 200,
            headers: { 'content-type': 'image/png' }
          })
        }
        return new Response(`unexpected ${url}`, { status: 500 })
      })
      vi.stubGlobal('fetch', fetchMock)
      requireProviderMock.mockReturnValue(makeProvider('toapis'))

      const pending = generateImageToAsset(makeInput())
      await advancePolling()
      await pending

      expect(saveBufferAssetMock).toHaveBeenCalledWith(
        'proj-1',
        expect.toSatisfy((buf: Buffer) => buf.equals(validPng)),
        '.png',
        '未来城市夜景海报'
      )
    })
  })

  describe('openrouter-chat 驱动', () => {
    it('chat 提交带 modalities 与内联参考图；data URL 结果解码落盘', async () => {
      const dataUrl = `data:image/png;base64,${validPng.toString('base64')}`
      const fetchMock = vi.fn(async () =>
        jsonResponse({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                images: [{ type: 'image_url', image_url: { url: dataUrl } }]
              }
            }
          ]
        })
      )
      vi.stubGlobal('fetch', fetchMock)
      requireProviderMock.mockReturnValue(makeProvider('openrouter'))
      readMediaBufferMock.mockResolvedValue({ buf: Buffer.from('local-ref'), mime: 'image/png' })

      await generateImageToAsset(
        makeInput({
          modelId: 'google/gemini-2.5-flash-image',
          size: 'auto',
          referenceMediaIds: ['media-1']
        })
      )

      const call = fetchMock.mock.calls[0]
      expect(String(call![0])).toContain('/chat/completions')
      const body = JSON.parse(String((call![1] as RequestInit).body))
      expect(body.modalities).toEqual(['image', 'text'])
      expect(body.model).toBe('google/gemini-2.5-flash-image')
      expect(body.messages[0].content[0]).toEqual({ type: 'text', text: '未来城市夜景海报' })
      expect(String(body.messages[0].content[1].image_url.url)).toMatch(/^data:image\/png;base64,/)
      expect(saveBufferAssetMock).toHaveBeenCalledWith(
        'proj-1',
        expect.toSatisfy((buf: Buffer) => buf.equals(validPng)),
        '.png',
        expect.any(String)
      )
    })
  })

  describe('openai-images 驱动（AI SDK 兼容路径）', () => {
    it.each([false, true])('兼容 URL 结果并下载入库，带参考图：%s', async (withReference) => {
      const provider = makeProvider('relay')
      requireProviderMock.mockReturnValue(provider)
      readMediaBufferMock.mockResolvedValue({ buf: validPng, mime: 'image/png' })
      const signedUrl = `${OUT_URL}?token=private-result-token`
      const submit = vi.fn(async () => jsonResponse({
        created: 1, data: [{ revised_prompt: 'private-revised-prompt', url: signedUrl }]
      }))
      vi.mocked(createImageModel).mockResolvedValueOnce(createOpenAICompatible({
        name: provider.id, baseURL: provider.baseURL, apiKey: provider.apiKey, fetch: submit
      }).imageModel('gpt-image-2.6'))
      generateImageMock.mockImplementationOnce((await vi.importActual<typeof import('ai')>('ai')).generateImage)
      const download = vi.fn(async () => new Response(new Uint8Array(validPng), {
        headers: { 'content-type': 'image/png' }
      }))
      setImageNetworkFetch(download)
      const events: DiagnosticsEventInput[] = []
      setGatewayEventSink({ emit: (event) => { if (event) events.push(event) } })

      await expect(generateImageToAsset(makeInput({
        modelId: 'gpt-image-2.6', ...(withReference ? { referenceMediaId: 'ref-1' } : {})
      }))).resolves.toMatchObject({ id: 'asset-1' })

      expect(submit).toHaveBeenCalledTimes(1)
      expect(download).toHaveBeenCalledWith(signedUrl, expect.not.objectContaining({ headers: expect.anything() }))
      expect(saveBufferAssetMock).toHaveBeenCalledWith('proj-1', validPng, '.png', expect.any(String))
      expect(events.filter((event) => event.event === 'model.request.completed')).toHaveLength(1)
      expect(events.some((event) => event.event === 'media.download_completed')).toBe(true)
      expect(JSON.stringify(events)).not.toContain('private-result-token')
      expect(JSON.stringify(events)).not.toContain('private-revised-prompt')
    })

    it('URL 结果下载失败时记录阶段，不重复发起生成或保存图片', async () => {
      const provider = makeProvider('relay')
      requireProviderMock.mockReturnValue(provider)
      const signedUrl = `${OUT_URL}?token=private-result-token`
      const submit = vi.fn(async () => jsonResponse({ data: [{ url: signedUrl }] }))
      vi.mocked(createImageModel).mockResolvedValueOnce(createOpenAICompatible({
        name: provider.id, baseURL: provider.baseURL, apiKey: provider.apiKey, fetch: submit
      }).imageModel('gpt-image-2.6'))
      generateImageMock.mockImplementationOnce((await vi.importActual<typeof import('ai')>('ai')).generateImage)
      const download = vi.fn(async () => { throw new Error(signedUrl) })
      setImageNetworkFetch(download)
      const events: DiagnosticsEventInput[] = []
      setGatewayEventSink({ emit: (event) => { if (event) events.push(event) } })

      await expect(generateImageToAsset(makeInput({ modelId: 'gpt-image-2.6' })))
        .rejects.toMatchObject({ code: 'DOWNLOAD_FAILED', message: '生成图片下载连接失败' })

      expect(submit).toHaveBeenCalledTimes(1)
      expect(download).toHaveBeenCalledTimes(1)
      expect(saveBufferAssetMock).not.toHaveBeenCalled()
      expect(events.filter((event) => event.event === 'media.download_failed')).toHaveLength(1)
      expect(events.filter((event) => event.event === 'model.request.failed')).toHaveLength(1)
      expect(JSON.stringify(events)).not.toContain('private-result-token')
    })

    it('兼容中转的 gpt-image-2.6 带参考图时直接提交 Images Edits', async () => {
      const provider = makeProvider('relay')
      requireProviderMock.mockReturnValue(provider)
      const reference = validPng
      readMediaBufferMock.mockResolvedValue({ buf: reference, mime: 'image/png' })
      const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
        jsonResponse({ data: [{ b64_json: reference.toString('base64') }] })
      )
      vi.mocked(createImageModel).mockResolvedValueOnce(createOpenAICompatible({
        name: provider.id,
        baseURL: provider.baseURL,
        apiKey: provider.apiKey,
        fetch: fetchMock
      }).imageModel('gpt-image-2.6'))
      const sdk = await vi.importActual<typeof import('ai')>('ai')
      generateImageMock.mockImplementationOnce(sdk.generateImage)
      const legacyFetch = vi.fn()
      setImageNetworkFetch(legacyFetch)

      await generateImageToAsset(makeInput({ modelId: 'gpt-image-2.6', referenceMediaId: 'ref-1' }))

      expect(legacyFetch).not.toHaveBeenCalled()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, request] = fetchMock.mock.calls[0]
      expect(String(url)).toBe(`${provider.baseURL}/images/edits`)
      expect(request?.method).toBe('POST')
      const form = request?.body as FormData
      expect(form.get('model')).toBe('gpt-image-2.6')
      expect([...form.keys()].some((key) => key === 'image' || key === 'image[]')).toBe(true)
      expect(saveBufferAssetMock).toHaveBeenCalledTimes(1)
    })


    // Actual gateway + actual installed SDK serialization, intercepted at the fetch transport.
    // No provider call or real asset store: the request fields and decoded output are observed independently.
    it.each([
      { name: 'explicit relay ratio overrides source', specId: 'relay', aspectRatio: '16:9', size: 'auto', source: true, wireRatio: '16:9', wireSize: null, framing: false },
      { name: 'auto relay ratio follows supported source', specId: 'relay', aspectRatio: 'auto', size: 'auto', source: true, wireRatio: '9:16', wireSize: null, framing: true },
      { name: 'auto with no source size omits both fields', specId: 'relay', aspectRatio: 'auto', size: 'auto', source: false, wireRatio: null, wireSize: null, framing: false },
      { name: 'explicit pixel size suppresses auto framing', specId: 'relay', aspectRatio: 'auto', size: '1024x1024', source: true, wireRatio: null, wireSize: '1024x1024', framing: false },
      { name: 'official auto framing uses supported pixels only', specId: 'openai', aspectRatio: 'auto', size: 'auto', source: true, wireRatio: null, wireSize: '1024x1536', framing: true }
    ] as const)('P 图真实 SDK multipart: $name', async (scenario) => {
      const provider = makeProvider(scenario.specId)
      requireProviderMock.mockReturnValue(provider)
      const source = createCanvas(90, 160).toBuffer('image/png')
      const square = createCanvas(32, 32)
      square.getContext('2d').fillRect(0, 0, 32, 32)
      const result = square.toBuffer('image/png')
      const submit = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
        jsonResponse({ data: [{ b64_json: result.toString('base64') }] })
      )
      vi.mocked(createImageModel).mockResolvedValueOnce(createOpenAICompatible({
        name: provider.id, baseURL: provider.baseURL, apiKey: provider.apiKey, fetch: submit
      }).imageModel('gpt-image-2'))
      generateImageMock.mockImplementationOnce((await vi.importActual<typeof import('ai')>('ai')).generateImage)
      const forbiddenNetwork = vi.fn(async () => { throw new Error('unexpected real network') })
      setImageNetworkFetch(forbiddenNetwork)
      vi.stubGlobal('fetch', forbiddenNetwork)
      const instruction = '把围巾换成蓝色'

      await generateImageEditToAsset({
        projectId: 'proj-1', providerId: 'p1', modelId: 'gpt-image-2', sourceMediaId: 'portrait',
        prompt: instruction, size: scenario.size,
        config: { ...DEFAULT_IMAGE_EDIT_CONFIG, instruction, size: scenario.size, aspectRatio: scenario.aspectRatio }
      }, [source], undefined, undefined, scenario.source ? { width: 90, height: 160 } : undefined)

      expect(forbiddenNetwork).not.toHaveBeenCalled()
      expect(submit).toHaveBeenCalledTimes(1)
      const [url, request] = submit.mock.calls[0]
      expect(String(url)).toBe(provider.baseURL + '/images/edits')
      expect(request?.method).toBe('POST')
      expect(request?.body).toBeInstanceOf(FormData)
      const form = request?.body as FormData
      expect(form.get('aspectRatio')).toBe(scenario.wireRatio)
      expect(form.get('size')).toBe(scenario.wireSize)
      expect([...form.keys()].some((key) => key === 'image' || key === 'image[]')).toBe(true)
      if (scenario.wireRatio) {
        expect(form.get('size')).toBeNull()
        expect(imageCapabilitiesFor(scenario.specId, 'gpt-image-2').ratios).toContain(scenario.wireRatio)
      }
      if (scenario.wireSize) {
        expect(String(form.get('size'))).toMatch(/^\d+x\d+$/)
        expect(imageCapabilitiesFor(scenario.specId, 'gpt-image-2').sizeOptions.some((option) => option.value === scenario.wireSize)).toBe(true)
      }
      expect(saveBufferAssetMock).toHaveBeenCalledTimes(1)
      const stored = saveBufferAssetMock.mock.calls[0][1]
      const image = await loadImage(stored)
      if (scenario.framing) {
        expect(String(form.get('prompt'))).toContain('保留第一张原图的画幅比例、取景')
        expect(String(form.get('prompt'))).toContain(instruction)
        expect([image.width, image.height]).toEqual([32, 57])
      } else {
        expect(form.get('prompt')).toBe(instruction)
        expect(stored.equals(result)).toBe(true)
        expect([image.width, image.height]).toEqual([32, 32])
      }
    })

    it('中转站兼容请求按能力表等待 10 分钟后中止，SDK 不重复提交', async () => {
      requireProviderMock.mockReturnValue(makeProvider('relay'))
      generateImageMock.mockImplementationOnce(({ abortSignal }) =>
        new Promise((_resolve, reject) => {
          abortSignal?.addEventListener('abort', () => reject(abortSignal.reason), { once: true })
        })
      )
      const request = generateImageToAsset(makeInput({ modelId: 'gpt-image-2.6' }))
      let rejection: unknown = null
      request.catch((error) => {
        rejection = error
      })
      // 4 分钟（旧硬顶）时不得中止：中转站慢模型（GPT Image 2.6）经常超 4 分钟仍在生成。
      await vi.advanceTimersByTimeAsync(240_000)
      expect(rejection).toBeNull()
      expect(generateImageMock).toHaveBeenCalledTimes(1)
      // 能力表放宽到 10 分钟，到点才中止。
      await vi.advanceTimersByTimeAsync(360_000)
      expect(rejection).toMatchObject({
        code: 'TIMEOUT',
        message: expect.stringContaining('10 分钟')
      })
      expect(generateImageMock).toHaveBeenCalledTimes(1)
      expect(generateImageMock).toHaveBeenCalledWith(expect.objectContaining({ maxRetries: 0 }))
      expect(saveBufferAssetMock).not.toHaveBeenCalled()
    })

    it('已收到 HTTP 200 后连接中断，返回明确的响应中断错误', async () => {
      requireProviderMock.mockReturnValue(makeProvider('relay'))
      const events: DiagnosticsEventInput[] = []
      setGatewayEventSink({ emit: (event) => { if (event) events.push(event) } })
      generateImageMock.mockRejectedValueOnce(Object.assign(new Error('private-response'), {
        statusCode: 200,
        cause: new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } })
      }))
      await expect(generateImageToAsset(makeInput({ modelId: 'gpt-image-2.6' }))).rejects
        .toMatchObject({
          code: 'IMAGE_RESPONSE_INTERRUPTED',
          status: 200,
          message: '生图连接中断，未收到完整图片响应。'
        })
      const failures = events.filter((event) => event.event === 'model.request.failed')
      expect(failures).toHaveLength(1)
      expect(failures[0].error).toMatchObject({
        code: 'NETWORK_FAILED',
        sourceCode: 'IMAGE_RESPONSE_INTERRUPTED',
        httpStatus: 200,
        causeCode: 'UND_ERR_SOCKET',
        retryable: false
      })
      expect(JSON.stringify(events)).not.toContain('private-response')
      expect(saveBufferAssetMock).not.toHaveBeenCalled()
    })

    it('OpenAI 官方：只固定带 quality=low，不发 aspectRatio 与 resolution', async () => {
      generateImageMock.mockResolvedValue({
        images: [{ uint8Array: new Uint8Array(validPng), mediaType: 'image/png' }]
      } as never)
      requireProviderMock.mockReturnValue(makeProvider('openai'))

      await generateImageToAsset(makeInput({ size: '1536x1024', aspectRatio: '16:9' }))

      expect(generateImageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          size: '1536x1024',
          providerOptions: { p1: { quality: 'low' } }
        })
      )
      expect(saveBufferAssetMock).toHaveBeenCalled()
    })

    it('relay 中转站：维持旧行为，仅透传 aspectRatio，不带新字段', async () => {
      generateImageMock.mockResolvedValue({
        images: [{ uint8Array: new Uint8Array(validPng), mediaType: 'image/png' }]
      } as never)
      requireProviderMock.mockReturnValue(makeProvider('relay'))

      await generateImageToAsset(
        makeInput({
          modelId: 'custom-image-model',
          size: 'auto',
          aspectRatio: '16:9',
          resolution: '2k'
        })
      )

      expect(generateImageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          providerOptions: { p1: { aspectRatio: '16:9' } }
        })
      )
    })
  })
})
