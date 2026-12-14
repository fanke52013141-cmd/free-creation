// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Editor, TLShapeId } from 'tldraw'
import { recoverRunningNodes } from '../src/renderer/src/engine/recoverVideoRuns'

vi.mock('../src/renderer/src/stores/toast', () => ({
  toast: vi.fn(),
  useToastStore: { getState: () => ({ show: vi.fn() }) }
}))

interface FakeShape {
  id: TLShapeId
  type: 'node-card'
  props: { exec: string; nodeType?: string; title: string; text: string; config: string }
  meta: Record<string, unknown>
}

function fakeEditor(shapes: FakeShape[]): Editor {
  const byId = new Map(shapes.map((shape) => [String(shape.id), shape]))
  return {
    getCurrentPageShapes: () => shapes,
    getShape: (id: string) => byId.get(String(id)),
    updateShape: (patch: {
      id: string
      props?: Record<string, unknown>
      meta?: Record<string, unknown>
    }) => {
      const shape = byId.get(String(patch.id))
      if (!shape) return
      if (patch.props) Object.assign(shape.props, patch.props)
      if (patch.meta) shape.meta = { ...shape.meta, ...patch.meta }
    }
  } as unknown as Editor
}

function runningShape(taskId?: string): FakeShape {
  return {
    id: 'shape:video' as TLShapeId,
    type: 'node-card',
    props: {
      exec: 'running',
      nodeType: 'video',
      title: '视频生成',
      text: '一只猫',
      config: JSON.stringify({ modelKey: 'model', params: {}, ...(taskId ? { taskId } : {}) })
    },
    meta: {
      nodeRun: {
        runId: 'run-1',
        status: 'running',
        startedAt: Date.now() - 60_000,
        inputs: {}
      }
    }
  }
}

describe('recoverRunningNodes', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('有持久化 taskId 时接回后台任务，成功后写回结果与运行记录', async () => {
    const shape = runningShape('task-1')
    const editor = fakeEditor([shape])
    const videoTask = vi.fn(async () => ({
      ok: true,
      data: {
        projectId: 'project-1',
        nodeId: shape.id,
        id: 'task-1',
        status: 'success',
        mediaId: 'media-1',
        mediaPath: 'projects/a.mp4'
      }
    }))
    ;(window as unknown as { api: unknown }).api = { gateway: { videoTask } }

    const stop = recoverRunningNodes(editor, 'project-1')
    await vi.advanceTimersByTimeAsync(3_100)
    stop()

    expect(videoTask).toHaveBeenCalledWith('task-1')
    expect(shape.props.exec).toBe('success')
    expect(String(shape.meta.nodeResult)).toContain('media-1')
    expect((shape.meta.nodeRun as { status: string }).status).toBe('success')
  })

  it('优先使用 meta.videoTaskId（新写入路径）接回后台任务', async () => {
    const shape = runningShape('legacy-task')
    shape.meta.videoTaskId = 'meta-task'
    const editor = fakeEditor([shape])
    const videoTask = vi.fn(async () => ({
      ok: true,
      data: {
        projectId: 'project-1',
        nodeId: shape.id,
        id: 'meta-task',
        status: 'success',
        mediaId: 'media-2',
        mediaPath: 'projects/b.mp4'
      }
    }))
    ;(window as unknown as { api: unknown }).api = { gateway: { videoTask } }

    const stop = recoverRunningNodes(editor, 'project-1')
    await vi.advanceTimersByTimeAsync(3_100)
    stop()

    expect(videoTask).toHaveBeenCalledWith('meta-task')
    expect(shape.props.exec).toBe('success')
  })

  it('没有任务号的 running 节点仍按中断标记为 cancelled', () => {
    const shape = runningShape()
    const editor = fakeEditor([shape])
    ;(window as unknown as { api: unknown }).api = { gateway: { videoTask: vi.fn() } }

    recoverRunningNodes(editor, 'project-1')()

    expect(shape.props.exec).toBe('cancelled')
    expect((shape.meta.nodeRun as { status: string; error?: { reason: string } }).status).toBe(
      'cancelled'
    )
    expect((shape.meta.nodeRun as { error?: { reason: string } }).error?.reason).toContain(
      '未找到可恢复的任务号'
    )
  })
})

describe('视频恢复按提交身份和本地等待周期隔离', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  function gateway(videoTask: () => Promise<unknown>): void {
    ;(window as unknown as { api: unknown }).api = { gateway: { videoTask } }
  }

  function success(overrides: Record<string, unknown> = {}) {
    return {
      ok: true,
      data: {
        id: 'original',
        projectId: 'project-1',
        nodeId: 'shape:video',
        status: 'success',
        createdAt: Date.now(),
        mediaId: 'video-1',
        mediaPath: 'projects/project-1/media/video-1.mp4',
        ...overrides
      }
    }
  }

  it('恢复期间只持有当前卡；改提示词不会篡改生成来源', async () => {
    const { hasNodeTask } = await import('@renderer/engine/resource-queue')
    const shape = runningShape('legacy')
    shape.meta.videoTaskId = 'original'
    Object.assign(shape.meta.nodeRun as object, { nodeExecutionId: 'exec-1' })
    shape.meta.videoTaskOwner = JSON.stringify({
      projectId: 'project-1',
      nodeId: shape.id,
      taskId: 'original',
      runId: 'run-1',
      nodeExecutionId: 'exec-1',
      modelKey: 'originalModel',
      prompt: 'first'
    })
    gateway(async () => success())
    const stop = recoverRunningNodes(fakeEditor([shape]), 'project-1')
    try {
      expect(hasNodeTask('project-1', shape.id)).toBe(true)
      expect(hasNodeTask('project-2', shape.id)).toBe(false)
      shape.props.text = 'edited'
      await vi.advanceTimersByTimeAsync(3100)
      expect(JSON.parse(String(shape.meta.nodeResult))).toMatchObject({
        prompt: 'first',
        modelKey: 'originalModel'
      })
      expect(hasNodeTask('project-1', shape.id)).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      stop()
    }
  })

  it.each(['nodeId', 'projectId', 'id'])('不把其他任务的 %s 写入当前节点', async (key) => {
    const shape = runningShape('original')
    gateway(async () => success({ [key]: 'other' }))
    const stop = recoverRunningNodes(fakeEditor([shape]), 'project-1')
    await vi.advanceTimersByTimeAsync(3100)
    stop()
    expect(shape.meta.nodeResult).toBeUndefined()
    expect(shape.meta.nodeRun).toMatchObject({ status: 'cancelled' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('新运行排队时不采纳上一轮成功的任务号', async () => {
    const shape = runningShape('legacy')
    shape.props.exec = 'queued'
    shape.meta.videoTaskId = 'original'
    Object.assign(shape.meta.nodeRun as object, { status: 'success' })
    const query = vi.fn(async () => success())
    gateway(query)
    const stop = recoverRunningNodes(fakeEditor([shape]), 'project-1')
    await vi.advanceTimersByTimeAsync(3100)
    stop()
    expect(query).not.toHaveBeenCalled()
    expect(shape.meta.nodeResult).toBeUndefined()
    expect(shape.meta.nodeRun).not.toMatchObject({ runId: 'run-1' })
  })

  it.each(['runId', 'nodeExecutionId', 'videoTaskId'])(
    '回包到达前 %s 已变，旧响应丢弃',
    async (field) => {
      const shape = runningShape('original')
      let release = (): void => {}
      gateway(async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return success()
      })
      const stop = recoverRunningNodes(fakeEditor([shape]), 'project-1')
      await vi.advanceTimersByTimeAsync(3100)
      if (field === 'videoTaskId') shape.meta.videoTaskId = 'new'
      else Object.assign(shape.meta.nodeRun as object, { [field]: 'new' })
      const before = structuredClone(shape)
      release()
      await vi.advanceTimersByTimeAsync(5000)
      stop()
      expect(shape).toEqual(before)
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it('三次查询失败只结束一次，提示核对而非供应商已失败', async () => {
    const { toast } = await import('@renderer/stores/toast')
    const shape = runningShape('original')
    const query = vi.fn(async () => ({ ok: true, data: null }))
    gateway(query)
    const stop = recoverRunningNodes(fakeEditor([shape]), 'project-1')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(query).toHaveBeenCalledTimes(3)
    expect(shape.meta.nodeRunHistory).toHaveLength(1)
    expect(shape.meta.nodeRun).toMatchObject({ status: 'cancelled' })
    expect(
      vi.mocked(toast).mock.calls.filter(([msg]) => msg.includes('未确认后台结果'))
    ).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
    stop()
  })

  it.each(['timeout', 'unmount'])('查询延迟到 %s 之后不再改状态', async (event) => {
    const shape = runningShape('original')
    let release = (): void => {}
    const query = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        release = resolve
      })
      if (event === 'unmount') throw new Error('late')
      return success()
    })
    gateway(query)
    const stop = recoverRunningNodes(fakeEditor([shape]), 'project-1')
    await vi.advanceTimersByTimeAsync(3100)
    if (event === 'timeout') {
      vi.setSystemTime(Date.now() + 106 * 60 * 1000)
      await vi.advanceTimersByTimeAsync(3100)
      expect(shape.meta.nodeRun).toMatchObject({ status: 'cancelled' })
    } else stop()
    const before = structuredClone(shape)
    release()
    await vi.advanceTimersByTimeAsync(3100)
    stop()
    expect(query).toHaveBeenCalledTimes(1)
    expect(shape).toEqual(before)
    expect(vi.getTimerCount()).toBe(0)
  })
})
