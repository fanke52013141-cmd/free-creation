import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import type { ProviderConfig } from '../src/shared/types'

const h = vi.hoisted(() => {
  class MockGatewayError extends Error {
    code: string
    constructor(code: string, message: string) {
      super(message)
      this.name = 'GatewayError'
      this.code = code
    }
  }
  class MockUpstreamStatusError extends MockGatewayError {
    status: number
    constructor(code: string, message: string, status: number) {
      super(code, message)
      this.status = status
    }
  }
  return {
    GatewayError: MockGatewayError,
    UpstreamStatusError: MockUpstreamStatusError,
    db: null as Database.Database | null,
    fetchUpstream: vi.fn(),
    saveBufferAsset: vi.fn(),
    getMediaAsset: vi.fn(),
    emitGatewayEvent: vi.fn()
  }
})

vi.mock('../src/main/gateway/factory', () => ({ GatewayError: h.GatewayError }))
vi.mock('../src/main/gateway/upstream-fetch', () => ({
  fetchUpstream: h.fetchUpstream,
  UpstreamStatusError: h.UpstreamStatusError,
  CONTROL_TIMEOUT_MS: 15_000,
  SYNTHESIS_TIMEOUT_MS: 120_000
}))
vi.mock('../src/main/store/db', () => ({
  getDb: () => {
    if (!h.db) throw new Error('test db not initialized')
    return h.db
  }
}))
vi.mock('../src/main/store/media.repo', () => ({
  saveBufferAsset: h.saveBufferAsset,
  getMediaAsset: h.getMediaAsset
}))
vi.mock('../src/main/diagnostics/gateway-events', () => ({
  emitGatewayEvent: h.emitGatewayEvent
}))
vi.mock('../src/main/store/projects.repo', () => ({
  hasRecoveryCopy: () => false
}))

import { generateQianwenSpeechToAsset } from '../src/main/gateway/qianwen-voice'
import { isProjectTaskOccupied } from '../src/main/agent-access/project-delete-ops'
import { isGenerationReceiptTaskActive } from '../src/main/gateway/generation-receipts'

const provider: ProviderConfig = {
  id: 'conn-qw',
  name: '千问北京',
  specId: 'qianwen',
  baseURL: 'https://cn-beijing.maas.qianwenaiapi.com/api/v1',
  apiKey: 'sk-receipt-test-secret',
  enabled: true
} as ProviderConfig

const AUDIO = Buffer.alloc(1024, 5)

function baseInput(withGeneration = true): Parameters<typeof generateQianwenSpeechToAsset>[1] {
  return {
    projectId: 'p-test',
    providerId: 'conn-qw',
    modelId: 'qwen-audio-3.0-tts-flash',
    text: '防重放验收测试文本',
    voiceId: 'longanfengyue',
    ...(withGeneration ? { generation: { nodeId: 'node-qw-1' } } : {}),
    config: {
      version: 1,
      backend: 'qianwen',
      providerId: 'conn-qw',
      modelId: 'qwen-audio-3.0-tts-flash',
      voiceId: 'longanfengyue',
      format: 'mp3',
      qianwenSampleRate: 24000,
      qianwenVolume: 50,
      qianwenPitch: 1
    } as never
  }
}

function taskRows(): Array<{ id: string; status: string }> {
  return h.db!.prepare('SELECT id, status FROM tasks').all() as Array<{ id: string; status: string }>
}

function synthCount(): number {
  return h.fetchUpstream.mock.calls.filter((call) => (call[1] as { method?: string })?.method === 'POST').length
}

function mockHttpOk(): void {
  h.fetchUpstream.mockImplementation(async (url: string) => {
    if (url.includes('aliyuncs.com')) {
      return new Response(new Uint8Array(AUDIO), { status: 200 })
    }
    return new Response(JSON.stringify({ output: { audio: { url: 'https://oss-test.aliyuncs.com/a.mp3' } } }), { status: 200 })
  })
}

describe('千问语音合成防重放台账（真实 better-sqlite3 + 真实 withGenerationReceipt）', () => {
  beforeEach(() => {
    h.db = new Database(':memory:')
    h.db.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        provider_id TEXT,
        model_id TEXT,
        node_id TEXT,
        project_id TEXT,
        kind TEXT,
        status TEXT,
        input TEXT,
        output TEXT,
        attempts INTEGER DEFAULT 0,
        created_at INTEGER,
        updated_at INTEGER
      )
    `)
    h.fetchUpstream.mockReset()
    h.saveBufferAsset.mockReset()
    h.getMediaAsset.mockReset()
    h.emitGatewayEvent.mockReset()
    h.saveBufferAsset.mockImplementation(async (_projectId: string, _buf: Buffer, ext: string) => ({
      id: 'media-qw-1',
      name: 'qw.mp3',
      path: 'projects/p-test/media/qw' + ext,
      mime: 'audio/mpeg'
    }))
    h.getMediaAsset.mockImplementation((id: string) => ({
      id,
      name: 'qw.mp3',
      path: 'projects/p-test/media/qw.mp3',
      mime: 'audio/mpeg'
    }))
  })

  afterEach(() => {
    h.db?.close()
    h.db = null
  })

  it('确定性 4xx：journal.rejected 释放占位，绝不遗留 submitted 行，后续重试可正常发起', async () => {
    h.fetchUpstream.mockResolvedValue(new Response(JSON.stringify({ message: 'Invalid voice' }), { status: 400 }))

    await expect(generateQianwenSpeechToAsset(provider, baseInput())).rejects.toMatchObject({ code: 'GENERATION_REJECTED' })
    expect(taskRows()).toHaveLength(0)
    expect(synthCount()).toBe(1)

    await expect(generateQianwenSpeechToAsset(provider, baseInput())).rejects.toMatchObject({ code: 'GENERATION_REJECTED' })
    expect(taskRows()).toHaveLength(0)
    expect(synthCount()).toBe(2)
  })

  it('HTTP 5xx：无 taskId 可恢复，不调用 journal.accepted，保留占位并抛 TASK_OUTCOME_UNKNOWN（绝不 TASK_RECOVERABLE）', async () => {
    h.fetchUpstream.mockResolvedValue(new Response(JSON.stringify({ message: 'internal error' }), { status: 502 }))

    await expect(generateQianwenSpeechToAsset(provider, baseInput())).rejects.toMatchObject({ code: 'TASK_OUTCOME_UNKNOWN' })
    expect(taskRows()).toHaveLength(1)
    expect(taskRows()[0]?.status).toBe('submitted')
    expect(h.emitGatewayEvent.mock.calls.some((c) => c[0] === 'model.request.accepted')).toBe(false)

    // 未获人工确认直接重试：绝不重复 POST
    await expect(generateQianwenSpeechToAsset(provider, baseInput())).rejects.toMatchObject({ code: 'TASK_OUTCOME_UNKNOWN' })
    expect(synthCount()).toBe(1)

    // 人工核对后选择「未确认未扣费/取消」：占位继续保留，仍不重提
    await expect(
      generateQianwenSpeechToAsset(provider, baseInput(), undefined, async () => false)
    ).rejects.toMatchObject({ code: 'TASK_OUTCOME_UNKNOWN' })
    expect(taskRows()).toHaveLength(1)
    expect(synthCount()).toBe(1)

    // 人工确认解除原占位：删除占位但本次不自动重发（返回 GENERATION_REJECTED 提示再点一次）
    await expect(
      generateQianwenSpeechToAsset(provider, baseInput(), undefined, async () => true)
    ).rejects.toMatchObject({ code: 'GENERATION_REJECTED' })
    expect(taskRows()).toHaveLength(0)
    expect(synthCount()).toBe(1)
    expect(h.emitGatewayEvent.mock.calls.some((c) => c[0] === 'task.control.completed')).toBe(true)
  })

  it('网络中断/超时：远端可能已扣费，保留占位并抛 TASK_OUTCOME_UNKNOWN', async () => {
    h.fetchUpstream.mockRejectedValue(new Error('socket hang up'))
    await expect(generateQianwenSpeechToAsset(provider, baseInput())).rejects.toMatchObject({ code: 'TASK_OUTCOME_UNKNOWN' })
    expect(taskRows()).toHaveLength(1)
    expect(synthCount()).toBe(1)
  })

  it('本地参数预检失败发生在 reserve() 之前：不占占位、不发 POST、原样抛 INVALID_INPUT', async () => {
    const input = baseInput()
    input.voiceId = ''
    input.config = { ...input.config, modelId: 'cosyvoice-v3.5-plus', voiceId: '' }
    input.modelId = 'cosyvoice-v3.5-plus'
    await expect(generateQianwenSpeechToAsset(provider, input)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(h.fetchUpstream).not.toHaveBeenCalled()
    expect(taskRows()).toHaveLength(0)
  })

  it('人工解除占位后再次点击成功落盘，且同批次未完成其余项时重复项命中已完成记录不重提', async () => {
    const batchInput = () => {
      const input = baseInput()
      input.generation = { nodeId: 'node-qw', index: 0, count: 2 }
      return input
    }
    h.fetchUpstream.mockResolvedValueOnce(new Response('{}', { status: 500 }))
    await expect(generateQianwenSpeechToAsset(provider, batchInput())).rejects.toMatchObject({ code: 'TASK_OUTCOME_UNKNOWN' })
    await expect(generateQianwenSpeechToAsset(provider, batchInput(), undefined, async () => true)).rejects.toMatchObject({ code: 'GENERATION_REJECTED' })

    mockHttpOk()
    const ok = await generateQianwenSpeechToAsset(provider, batchInput())
    expect(ok.asset.id).toBe('media-qw-1')
    expect(ok.voiceId).toBe('longanfengyue')
    expect(taskRows()).toHaveLength(1)
    expect(taskRows()[0]?.status).toBe('success')

    // 批次（count=2）尚未全部完成：同批次 index=0 再次执行命中 success 行直接返回缓存，不重复 POST
    const repeat = await generateQianwenSpeechToAsset(provider, batchInput())
    expect(repeat.asset.id).toBe('media-qw-1')
    expect(synthCount()).toBe(2)

    // 整批（index=1 也完成）后公共台账清理本批 tasks 行，后续全新批次才重新提交
    const secondItem = batchInput()
    secondItem.generation = { nodeId: 'node-qw', index: 1, count: 2 }
    await generateQianwenSpeechToAsset(provider, secondItem)
    expect(taskRows()).toHaveLength(0)
  })

  it('无 generation 批次的底层调用（冒烟路径）直接执行且不写 tasks 台账', async () => {
    mockHttpOk()
    const ok = await generateQianwenSpeechToAsset(provider, baseInput(false))
    expect(ok.asset.id).toBe('media-qw-1')
    expect(taskRows()).toHaveLength(0)
  })

  function ensureOccupancyTables(): void {
    h.db!.exec(`
      CREATE TABLE IF NOT EXISTS flow_commands (project_id TEXT, state TEXT);
      CREATE TABLE IF NOT EXISTS flow_agent_tasks (project_id TEXT, state TEXT);
      CREATE TABLE IF NOT EXISTS flow_coordination_scope (project_id TEXT);
      CREATE TABLE IF NOT EXISTS external_runs (project_id TEXT, status TEXT, mode TEXT);
    `)
  }

  it('外部占用前置对齐 GUI：5xx 残留占位不锁项目，但同一意图未获人工确认仍零重发', async () => {
    ensureOccupancyTables()
    h.fetchUpstream.mockResolvedValue(new Response(JSON.stringify({ message: 'internal error' }), { status: 502 }))

    await expect(generateQianwenSpeechToAsset(provider, baseInput())).rejects.toMatchObject({ code: 'TASK_OUTCOME_UNKNOWN' })
    expect(taskRows()).toHaveLength(1)
    expect(synthCount()).toBe(1)
    // 失败残留的占位不在本进程 active 集合中：不得再被 project 前置检查误判为「活跃任务」永久锁死
    expect(isGenerationReceiptTaskActive(taskRows()[0]!.id)).toBe(false)
    expect(isProjectTaskOccupied('p-test')).toBe(false)

    // 到达网关后仍由 withGenerationReceipt 对同一意图精确拦截：0 新增 POST、占位保留
    await expect(generateQianwenSpeechToAsset(provider, baseInput())).rejects.toMatchObject({ code: 'TASK_OUTCOME_UNKNOWN' })
    expect(synthCount()).toBe(1)
    expect(taskRows()).toHaveLength(1)

    // 主进程人工确认「确认未受理」：解除占位但本次不自动重发
    await expect(
      generateQianwenSpeechToAsset(provider, baseInput(), undefined, async () => true)
    ).rejects.toMatchObject({ code: 'GENERATION_REJECTED' })
    expect(synthCount()).toBe(1)
    expect(taskRows()).toHaveLength(0)
    expect(isProjectTaskOccupied('p-test')).toBe(false)

    // 人再次显式执行：正常成功落盘
    mockHttpOk()
    const ok = await generateQianwenSpeechToAsset(provider, baseInput())
    expect(ok.asset.id).toBe('media-qw-1')
    expect(synthCount()).toBe(2)
  })

  it('在途保护不削弱：本进程飞行中的配音 submitted 占位仍占用项目，结束后释放', async () => {
    ensureOccupancyTables()
    let resolveFetch!: (r: Response) => void
    const gate = new Promise<Response>((resolve) => { resolveFetch = resolve })
    h.fetchUpstream.mockImplementation(() => gate)

    const running = generateQianwenSpeechToAsset(provider, baseInput())
    for (let i = 0; i < 100 && taskRows().length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(taskRows()).toHaveLength(1)
    expect(taskRows()[0]!.status).toBe('submitted')
    expect(isGenerationReceiptTaskActive(taskRows()[0]!.id)).toBe(true)
    expect(isProjectTaskOccupied('p-test')).toBe(true)

    resolveFetch(new Response(JSON.stringify({ message: 'Invalid parameter' }), { status: 400 }))
    await expect(running).rejects.toMatchObject({ code: 'GENERATION_REJECTED' })
    expect(taskRows()).toHaveLength(0)
    expect(isProjectTaskOccupied('p-test')).toBe(false)
  })

  it('非占位任务与视频在途 submitted 行保持原有占用判定不变', async () => {
    ensureOccupancyTables()
    const insertTask = h.db!.prepare(
      'INSERT INTO tasks (id, project_id, kind, status, input, output, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)'
    )
    insertTask.run('t-mm-running', 'p-test', 'speech.synthesize', 'running', '{}', null, 1, 1)
    expect(isProjectTaskOccupied('p-test')).toBe(true)
    h.db!.prepare("DELETE FROM tasks WHERE id='t-mm-running'").run()

    insertTask.run('t-video-sub', 'p-test', 'video', 'submitted', '{}', null, 1, 1)
    expect(isProjectTaskOccupied('p-test')).toBe(true)
    h.db!.prepare("DELETE FROM tasks WHERE id='t-video-sub'").run()

    h.db!.prepare("INSERT INTO external_runs (project_id, status, mode) VALUES ('p-test','accepted','single')").run()
    expect(isProjectTaskOccupied('p-test')).toBe(true)
    expect(isProjectTaskOccupied('p-other')).toBe(false)
  })
})
