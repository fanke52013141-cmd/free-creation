// L04 视频链路事件测试：重启恢复（A09）与 429 退避重试（A03）。
// DB / 供应商仓库 / 媒体入库全部 mock；上游响应用确定性 fetch fixture。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DiagnosticsEventInput } from '../../src/shared/observability'
import { setGatewayEventSink } from '../../src/main/diagnostics/gateway-events'
import { pollVideoWithQianwen } from '../../src/main/gateway/qianwen-web-video'
import { qianwenPageFetch } from '../../src/main/gateway/qianwen-web-bridge'

vi.mock('../../src/main/gateway/qianwen-web-bridge', () => ({
  qianwenPageFetch: vi.fn(),
  qianwenPageStamp: async () => ({})
}))

it.each([
  [{ error: 123, error_msg: '生成失败，请稍后重试' }, '千问创作网页返回失败：生成失败，请稍后重试'],
  [{ error_msg: ' ', fail_reason: '素材不符合要求' }, '千问创作网页返回失败：素材不符合要求'],
  [{}, '千问创作网页报告生成失败，未提供具体原因']
])('identifies Qianwen as the source of video generation failures', async (fields, error) => {
  vi.mocked(qianwenPageFetch).mockResolvedValueOnce({
    status: 200,
    text: JSON.stringify({ code: 0, data: { list: [{ content: { status: 3, record_id: 'task', ...fields } }] } })
  })
  await expect(pollVideoWithQianwen('task')).resolves.toEqual({ status: 'failed', error })
})

// better-sqlite3 为 Electron ABI 编译：db/providers.repo 必须整体 mock。
vi.mock('../../src/main/store/db', () => ({
  getDataDir: () => process.env.CANVAS_DATA_DIR ?? tmpdir(),
  getDb: () => fakeDb()
}))
vi.mock('../../src/main/store/media.repo', () => ({
  readMediaBuffer: vi.fn(async () => null),
  saveFileAsset: vi.fn(async () => ({
    id: 'media-1',
    path: 'projects/media-1.mp4',
    mime: 'video/mp4',
    name: 'v'
  }))
}))
// This suite isolates lifecycle emission with its existing DB/media doubles.
// Real persistent materialization is covered by video-materialization-crash.test.ts.
vi.mock('../../src/main/gateway/video-materialization', () => ({
  recoverVideoAsset: async () => null,
  materializeVideoAsset: async (
    taskId: string,
    projectId: string,
    download: (target: string) => Promise<void>
  ) => {
    const target = join(process.env.CANVAS_DATA_DIR ?? tmpdir(), `tmp-video-${taskId}.mp4`)
    await download(target)
    const { saveFileAsset } = await import('../../src/main/store/media.repo')
    return saveFileAsset(projectId, target, '.mp4', 'video')
  }
}))
vi.mock('../../src/main/gateway/factory', () => {
  class GatewayError extends Error {
    code: string
    constructor(code: string, message: string) {
      super(message)
      this.code = code
    }
  }
  return { GatewayError }
})
vi.mock('../../src/main/gateway/providers.repo', () => ({
  getProvider: vi.fn(() => ({
    id: 'provider-seedance',
    name: 'S1',
    specId: 'seedance',
    baseURL: 'https://seedance.example',
    apiKey: 'sk-faketestkey1234567890',
    models: [],
    createdAt: 0
  }))
}))

const TASK_ROW = {
  id: 'task-local-1',
  provider_id: 'provider-seedance',
  model_id: 'seedance-model',
  node_id: 'shape:video-1',
  project_id: 'project-1',
  kind: 'video',
  status: 'running',
  input: JSON.stringify({ prompt: '假提示词', upstreamTaskId: 'up-1' }),
  attempts: 0,
  created_at: 0,
  updated_at: 0,
  error: null,
  output: null
}

let runningRows: Array<Record<string, unknown>> = []

function fakeDb(): {
  prepare: (sql: string) => {
    get: (...args: unknown[]) => unknown
    all: () => unknown[]
    run: (...args: unknown[]) => unknown
  }
} {
  return {
    prepare: (sql: string) => ({
      get: (...args: unknown[]) => {
        if (sql.includes('SELECT input FROM tasks')) {
          const row = runningRows.find((item) => item.id === args[0])
          return row ? { input: row.input } : undefined
        }
        if (sql.includes('SELECT * FROM tasks')) {
          const row = runningRows.find((item) => item.id === args[0])
          return row ?? undefined
        }
        if (sql.includes('SELECT status FROM tasks')) {
          const row = runningRows.find((item) => item.id === args[0])
          return row ? { status: row.status } : undefined
        }
        return undefined
      },
      all: () => (sql.includes("status IN ('submitted', 'running')") ? [...runningRows] : []),
      run: (...args: unknown[]) => {
        // The admitted row is re-read before each paid POST. A successful
        // insert must expose both its change count and the connection snapshot.
        if (sql.includes('INSERT INTO tasks')) {
          const [id, provider_id, model_id, node_id, project_id, input] = args
          if (runningRows.some((row) => row.id === id)) return { changes: 0 }
          runningRows.push({
            ...TASK_ROW,
            id,
            provider_id,
            model_id,
            node_id,
            project_id,
            input,
            status: 'submitted'
          })
          return { changes: 1 }
        }
        if (sql.includes('UPDATE tasks SET')) {
          const patch = args[0] as Record<string, unknown>
          const row = runningRows.find((item) => item.id === patch.id)
          if (row) Object.assign(row, patch)
          return { changes: row ? 1 : 0 }
        }
        throw new Error('Unmocked task write: ' + sql)
      }
    })
  }
}

// Production reads text() to preserve opaque IDs, then streams the artifact.
// A json-only stub can silently bypass parsing.
function completedVideo(id: string): Response {
  return Response.json({
    id,
    status: 'succeeded',
    content: { video_url: 'https://cdn.example/v.mp4' }
  })
}

function videoBody(): Response {
  return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'video/mp4' } })
}

describe('L04 视频链路结构化事件', () => {
  let events: DiagnosticsEventInput[] = []
  const sendEvents: unknown[] = []
  let tempDir: string

  beforeEach(() => {
    events = []
    sendEvents.length = 0
    tempDir = mkdtempSync(join(tmpdir(), 'video-diag-'))
    vi.stubEnv('CANVAS_DATA_DIR', tempDir)
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unmocked video request')))
    setGatewayEventSink({
      emit: (event) => {
        if (event) events.push(event)
      }
    })
  })

  afterEach(() => {
    setGatewayEventSink(null)
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    rmSync(tempDir, { recursive: true, force: true })
    vi.restoreAllMocks()
    runningRows = []
  })

  it('P1-B · 运行中查询/取消携带渲染器传入的真实 trace；无 trace 时显式标记缺失', async () => {
    const { controlVideoTask } = await import('../../src/main/gateway/video')
    // 两个独立 taskId，避免 controls 去重复用同一 work。
    runningRows = [
      { ...TASK_ROW, id: 'task-trace-1', input: JSON.stringify({ upstreamTaskId: 'up-1' }) },
      { ...TASK_ROW, id: 'task-legacy-1', input: JSON.stringify({ upstreamTaskId: 'up-2' }) }
    ]
    const withTrace = controlVideoTask('task-trace-1', false, 'trace-poll-run-1')
    void withTrace.catch(() => undefined)
    await vi.waitFor(() => {
      const started = events.find(
        (event) => event.event === 'task.control.started' && event.taskId === 'task-trace-1'
      )
      expect(started).toBeTruthy()
      expect(started!.traceId).toBe('trace-poll-run-1')
      expect((started as { correlationMissing?: boolean }).correlationMissing).toBeUndefined()
    })
    const withoutTrace = controlVideoTask('task-legacy-1')
    void withoutTrace.catch(() => undefined)
    await vi.waitFor(() => {
      const legacy = events.find(
        (event) => event.event === 'task.control.started' && event.taskId === 'task-legacy-1'
      )
      expect(legacy).toBeTruthy()
      expect((legacy as { correlationMissing?: boolean }).correlationMissing).toBe(true)
    })
  })

  it('A09 · 重启恢复：resume_started → 恢复轮询 → 下载入库，绝不重复提交', async () => {
    runningRows = [{ ...TASK_ROW }]
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = String(url)
      if (href.endsWith('/contents/generations/tasks/up-1')) return completedVideo('up-1')
      if (href === 'https://cdn.example/v.mp4') return videoBody()
      throw new Error(`unexpected fetch ${href}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const { resumePendingVideoTasks } = await import('../../src/main/gateway/video')
    await resumePendingVideoTasks((event: unknown) => sendEvents.push(event))
    await vi.waitFor(() => expect(runningRows[0].status).toBe('success'), { timeout: 4000 })

    const names = events.map((event) => event.event)
    expect(names).toContain('task.resume_started')
    expect(names).toContain('task.state_changed')
    expect(names).toContain('media.download_completed')
    expect(names).toContain('media.persist_completed')

    // A09 关键断言：恢复过程中没有向下游供应商提交任何新任务（无 POST）。
    const postCalls = fetchMock.mock.calls.filter(
      (call) => (call[1] as RequestInit | undefined)?.method === 'POST'
    )
    expect(postCalls).toHaveLength(0)
    // 恢复事件携带稳定本地 taskId；旧 trace 未知 → 显式 correlationMissing。
    const resumed = events.find((event) => event.event === 'task.state_changed')
    expect(resumed?.taskId).toBe('task-local-1')
    expect(resumed?.upstreamTaskId).toBe('up-1')
    expect(resumed?.correlationMissing).toBe(true)
    expect(resumed?.traceId).toBeTruthy()
    // 业务回执照常发出（日志不改变恢复行为）。
    expect(
      sendEvents.some(
        (event) => (event as { kind?: string; mediaId?: string }).kind === 'video-done'
      )
    ).toBe(true)
  })

  it('keeps concurrent reopened task media on each original trace, never on a new POST', async () => {
    const origins = ['a', 'b'].map((id) => ({
      traceId: 'trace-' + id, spanId: 'span-' + id, requestId: 'request-' + id
    }))
    runningRows = origins.map((submissionTrace, i) => ({
      ...TASK_ROW,
      id: 'restored-' + i,
      input: JSON.stringify({ upstreamTaskId: 'up-' + i, submissionTrace })
    }))
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (init?.method === 'POST') throw new Error('unexpected new submission')
      if (String(url) === 'https://cdn.example/v.mp4') return videoBody()
      return completedVideo(String(url).split('/').at(-1)!)
    })
    vi.stubGlobal('fetch', fetchMock)
    const { resumePendingVideoTasks } = await import('../../src/main/gateway/video')
    await resumePendingVideoTasks(() => {})
    await vi.waitFor(() => expect(runningRows.map((r) => r.status)).toEqual(['success', 'success']))
    expect(fetchMock.mock.calls.some(([,init]) => init?.method === 'POST')).toBe(false)
    for (const [i, origin] of origins.entries()) {
      const owned = events.filter((e) => e.taskId === 'restored-' + i)
      expect(owned.map((e) => e.event)).toEqual(expect.arrayContaining([
        'task.state_changed', 'media.download_started', 'media.download_completed',
        'media.persist_started', 'media.persist_completed'
      ]))
      for (const e of owned) expect(e).toMatchObject(origin)
    }
  })

  it('A09 · 缺 upstreamTaskId 的任务恢复被阻断并记录原因', async () => {
    runningRows = [{ ...TASK_ROW, id: 'task-broken', input: JSON.stringify({ prompt: 'x' }) }]
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const { resumePendingVideoTasks } = await import('../../src/main/gateway/video')
    await resumePendingVideoTasks((event: unknown) => sendEvents.push(event))

    const blocked = events.filter((event) => event.event === 'task.resume_blocked')
    expect(blocked).toHaveLength(1)
    expect(blocked[0].attributes?.reason).toBe('missing_upstream_task')
    expect(blocked[0].taskId).toBe('task-broken')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('A03 · 提交被 429 限流：同 requestId 下 attempt 递增、等待被记录，重试后成功', async () => {
    vi.useFakeTimers()
    let calls = 0
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith('/contents/generations/tasks') && init?.method === 'POST') {
        calls += 1
        if (calls === 1) return new Response('rate limited', { status: 429 })
        return Response.json({ id: 'up-9' })
      }
      if (String(url).endsWith('/contents/generations/tasks/up-9')) return completedVideo('up-9')
      if (String(url) === 'https://cdn.example/v.mp4') return videoBody()
      throw new Error(`unexpected fetch ${String(url)}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const { submitVideoTask } = await import('../../src/main/gateway/video')
    const result = await submitVideoTask((event: unknown) => sendEvents.push(event), {
      projectId: 'project-1',
      nodeId: 'shape:video-9',
      providerId: 'provider-seedance',
      modelId: 'seedance-model',
      prompt: '假提示词',
      diagnostics: { traceId: 'trace-video-1', requestId: 'req-video-1' }
    })
    expect(result.taskId).toBeTruthy()
    // 退避结束前不能重投；第二次提交后，同一任务应保存回执并完成轮询和下载。
    await vi.advanceTimersByTimeAsync(4999)
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(runningRows).toHaveLength(1)
    const saved = JSON.parse(String(runningRows[0].input))
    expect(saved.upstreamTaskId).toBe('up-9')
    const start = events.find((e) => e.event === 'model.request.started')!
    expect(start.spanId).toBeTruthy()
    expect(saved.submissionTrace).toEqual({
      traceId: 'trace-video-1', spanId: start.spanId, requestId: 'req-video-1'
    })
    await vi.advanceTimersByTimeAsync(10_000)
    await vi.waitFor(() => expect(runningRows[0].status).toBe('success'), { timeout: 4000 })
    expect(sendEvents).toContainEqual(
      expect.objectContaining({ kind: 'video-done', taskId: result.taskId })
    )

    const attemptFailed = events.find((event) => event.event === 'model.request.attempt_failed')
    expect(attemptFailed).toBeTruthy()
    expect(attemptFailed!.error?.code).toBe('RATE_LIMITED')
    expect(attemptFailed!.requestId).toBe('req-video-1')
    const retry = events.find((event) => event.event === 'model.request.retry_scheduled')
    expect(retry?.attempt).toBe(attemptFailed!.attempt! + 1)
    expect(retry?.attributes?.waitMs).toBeGreaterThan(0)
    // 第二次提交发生在退避之后；两次提交共用同一逻辑请求 ID。
    expect(calls).toBe(2)
    expect(events.filter((event) => event.event === 'model.request.accepted')).toMatchObject([
      { requestId: 'req-video-1', upstreamTaskId: 'up-9' }
    ])
  })
})
