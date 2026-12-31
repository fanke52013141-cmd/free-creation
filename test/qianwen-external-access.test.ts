// 外部 Agent 入口（CLI/MCP 共用的 LocalAccessService.dispatch）千问语音链路服务级验证。
//
// 隔离边界：
// - 使用临时 CANVAS_DATA_DIR 与软件密钥库适配器，绝不触碰 %APPDATA% 真实库或真实密钥库；
// - 仅 stub globalThis.fetch（上游千问 HTTP 响应为**模拟响应**，不代表真实千问远端平台已验收）；
// - 本地执行的是真实的 model.connection.save → model.definition.save → model.validate → model.binding.save
//   → SqliteModelHost → createDesktopModelRuntime → HttpValidationAdapter → validateQianwenCapability 链路。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { closeDb, getDataDir, getDb } from '../src/main/store/db'
import { LocalAccessService } from '../src/main/agent-access/service'
import { setActiveVault, SecretVault, type VaultDatabase } from '../src/main/security/keystore/vault'
import { createInMemorySoftwareAdapter } from '../src/main/security/license/device/software'

let directory = ''
let service: LocalAccessService
const originalDirectory = process.env.CANVAS_DATA_DIR
const BASE = 'https://cn-beijing.maas.qianwenaiapi.com/api/v1'
const SECRET = 'sk-qianwen-service-test-fake-key'
const AUDIO_BYTES = Buffer.alloc(1024, 11)

function call(operationId: string, input: Record<string, unknown>) {
  return service.dispatch({
    apiVersion: 1,
    operationVersion: 1,
    operationId,
    input,
    requestId: randomUUID(),
    idempotencyKey: `${Date.now()}:${randomUUID()}`,
    expectedDataStoreId: service.dataStoreId
  } as never)
}

function caps(ops: string[]) {
  return ops.map((operation) => ({
    operation,
    asynchronous: operation !== 'speech.synthesize',
    streaming: false,
    acceptedAssetKinds: [],
    producedAssetKinds: ['audio'],
    controls: {}
  }))
}

describe('外部 Agent（CLI/MCP）千问连接、能力验证与绑定同源链路', () => {
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'canvas-qw-access-'))
    process.env.CANVAS_DATA_DIR = directory
    service = new LocalAccessService({
      instanceId: randomUUID(),
      appVersion: 'test',
      exportDirectory: join(getDataDir(), 'agent-exports'),
      activeProjectId: () => null
    })
    const adapter = createInMemorySoftwareAdapter()
    await adapter.createDeviceKeys()
    setActiveVault(new SecretVault({ adapter, database: () => getDb() as unknown as VaultDatabase }))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    setActiveVault(null)
    closeDb()
    if (originalDirectory === undefined) delete process.env.CANVAS_DATA_DIR
    else process.env.CANVAS_DATA_DIR = originalDirectory
    rmSync(directory, { recursive: true, force: true })
  })

  it('model.connection.save / model.definition.save 支持 qianwen，密钥不回传；validate 强制双确认与已验证绑定门禁', async () => {
    const savedConn = await call('model.connection.save', {
      id: 'conn-qw-svc',
      name: '千问北京测试',
      protocol: 'qianwen',
      baseUrl: BASE,
      apiKey: SECRET
    })
    expect(savedConn.error, JSON.stringify(savedConn.error)).toBeUndefined()
    expect((savedConn.data as { protocol: string }).protocol).toBe('qianwen')
    expect(JSON.stringify(savedConn.data)).not.toContain(SECRET)

    const savedModel = await call('model.definition.save', {
      id: 'def-qw-speech',
      connectionId: 'conn-qw-svc',
      name: 'qwen-audio-3.0-tts-flash',
      modelId: 'qwen-audio-3.0-tts-flash',
      capabilities: caps(['speech.synthesize', 'voice.clone'])
    })
    expect(savedModel.error).toBeUndefined()

    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    // 未满足网络与费用前置确认时必须拒绝，且零 HTTP 请求
    expect((await call('model.validate', {
      connectionId: 'conn-qw-svc', modelDefinitionId: 'def-qw-speech', operation: 'speech.synthesize', confirmCost: true
    })).error?.code).toBe('NETWORK_CONFIRM_REQUIRED')
    expect((await call('model.validate', {
      connectionId: 'conn-qw-svc', modelDefinitionId: 'def-qw-speech', operation: 'voice.clone', confirmNetwork: true, confirmCost: false
    })).error?.code).toBe('COST_CONFIRM_REQUIRED')
    expect(fetchMock).not.toHaveBeenCalled()

    // 未验证前不能保存功能绑定
    expect((await call('model.binding.save', {
      featureKey: 'speech.synthesize', connectionId: 'conn-qw-svc', modelDefinitionId: 'def-qw-speech', operation: 'speech.synthesize'
    })).error?.code).toBe('MODEL_NOT_VERIFIED')
  })

  it('外部 model.validate 复用 GUI 同一验证适配器：真实跑验证→写入 model_validations→绑定成功/失败双向门禁', async () => {
    await call('model.connection.save', {
      id: 'conn-qw-svc',
      name: '千问北京测试',
      protocol: 'qianwen',
      baseUrl: BASE,
      apiKey: SECRET
    })
    await call('model.definition.save', {
      id: 'def-qw-ok',
      connectionId: 'conn-qw-svc',
      name: 'qwen-audio-3.0-tts-flash',
      modelId: 'qwen-audio-3.0-tts-flash',
      capabilities: caps(['speech.synthesize'])
    })
    await call('model.definition.save', {
      id: 'def-qw-design',
      connectionId: 'conn-qw-svc',
      name: 'cosyvoice-v3.5-flash',
      modelId: 'cosyvoice-v3.5-flash',
      capabilities: caps(['voice.design'])
    })

    let designShouldFail = false
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      const urlStr = String(url)
      if (urlStr.endsWith('/services/audio/tts/SpeechSynthesizer')) {
        expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${SECRET}`)
        return new Response(JSON.stringify({ output: { audio: { data: AUDIO_BYTES.toString('base64') } } }), { status: 200 })
      }
      if (urlStr.endsWith('/services/audio/tts/customization')) {
        const body = JSON.parse(String(init.body)) as { input: { action: string } }
        if (body.input.action === 'create_voice') {
          if (designShouldFail) {
            return new Response(JSON.stringify({ code: 'InvalidParameter', message: `bad request with key ${SECRET}` }), { status: 400 })
          }
          return new Response(JSON.stringify({
            output: { voice_id: 'temp-voice-ext', target_model: 'cosyvoice-v3.5-flash', preview_audio: { data: AUDIO_BYTES.toString('base64') } }
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ output: {} }), { status: 200 })
      }
      throw new Error(`Unexpected URL in simulated upstream: ${urlStr}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const okValidate = await call('model.validate', {
      connectionId: 'conn-qw-svc', modelDefinitionId: 'def-qw-ok', operation: 'speech.synthesize', confirmNetwork: true, confirmCost: true
    })
    expect(okValidate.error, JSON.stringify(okValidate.error)).toBeUndefined()
    expect((okValidate.data as { status: string }).status).toBe('verified')

    const bindOk = await call('model.binding.save', {
      featureKey: 'speech.synthesize', connectionId: 'conn-qw-svc', modelDefinitionId: 'def-qw-ok', operation: 'speech.synthesize'
    })
    expect(bindOk.error).toBeUndefined()
    expect((bindOk.data as { enabled: boolean }).enabled).toBe(true)

    // 音色设计验证失败：错误消息脱敏且绑定仍被拒绝
    designShouldFail = true
    const failValidate = await call('model.validate', {
      connectionId: 'conn-qw-svc', modelDefinitionId: 'def-qw-design', operation: 'voice.design', confirmNetwork: true, confirmCost: true
    })
    expect(failValidate.error).toBeUndefined()
    expect((failValidate.data as { status: string }).status).toBe('failed')
    expect((failValidate.data as { message: string }).message).not.toContain(SECRET)

    const bindBlocked = await call('model.binding.save', {
      featureKey: 'voice.design', connectionId: 'conn-qw-svc', modelDefinitionId: 'def-qw-design', operation: 'voice.design'
    })
    expect(bindBlocked.error?.code).toBe('MODEL_NOT_VERIFIED')
  })
})
