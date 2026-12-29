// 视频生成在退出项目/返回首页后会继续在主进程轮询（main.gateway.video 的 pollLoop），
// 但 renderer 的等待循环随画布卸载而丢失。重新进入项目时，这里按节点持久化的
// meta.videoTaskId 重新接上原任务：成功则把结果写回节点，失败/取消则如实落状态，
// 避免把仍在后台生成的任务误标成「应用关闭…已取消」。旧版本把任务号写在 config.taskId，
// 保留读取回退，避免升级后无法接回既有任务。
import type { NodeCardShape } from '../canvas/NodeCardShape'
import type { VideoTaskInfo } from '@shared/types'
import { nodeLifetime } from './node-lifetime'
import { acquireNodeResource, hasNodeTask } from './resource-queue'
import { canLeaveGenerationTask } from './background-image-runs'
import type { Editor, TLShapeId } from 'tldraw'
import {
  readNodeRunRecord,
  appendNodeRunHistory,
  appendNodeRunTrace,
  type NodeRunRecord
} from './runRecord'
import { parseVideoGen, VIDEO_OBSERVER_TIMEOUT_MS } from '@shared/engine/helpers'
import { readNodeConfig } from '@shared/engine/node-config'
import {
  type GenParamSummary,
  type SourceSummary,
  appendMediaResult,
  serializeMediaResultCollection
} from '@shared/engine/values'
import { toast } from '../stores/toast'

const POLL_MS = 3_000
const MAX_WAIT_MS = VIDEO_OBSERVER_TIMEOUT_MS
const INTERRUPTED_REASON = '应用关闭或重启中断了上次运行，请重新运行'
const UNRECOVERABLE_VIDEO_REASON =
  '未找到可恢复的任务号（可能由旧版本发起）；后台任务可能仍在校验中，请先到运行中心核对原任务，避免重复计费后再重跑'

function isRunningStatus(status: string): boolean {
  return status === 'running' || status === 'pending' || status === 'queued'
}

interface Submission {
  projectId: string
  taskId: string
  nodeId: string
  runId: string
  nodeExecutionId?: string
  modelKey?: string
  prompt?: string
  genParams?: GenParamSummary
  sourceSummary?: SourceSummary
}

function currentTask(shape: NodeCardShape): string | undefined {
  return typeof shape.meta?.videoTaskId === 'string'
    ? shape.meta.videoTaskId
    : parseVideoGen(readNodeConfig(shape)).taskId
}

function readSubmission(
  shape: NodeCardShape,
  projectId: string,
  taskId: string,
  run: NodeRunRecord
): Submission | null {
  const raw = shape.meta?.videoTaskOwner
  if (raw == null) {
    // Legacy records lack an immutable prompt. Do not attribute a later edit to
    // them. The gateway project/node identity remains mandatory on this path.
    return {
      projectId,
      nodeId: shape.id,
      runId: run.runId,
      nodeExecutionId: run.nodeExecutionId,
      taskId
    }
  }
  try {
    if (typeof raw !== 'string') return null
    const source = JSON.parse(raw) as Submission
    if (
      source.projectId !== projectId ||
      source.nodeId !== shape.id ||
      source.taskId !== taskId ||
      source.runId !== run.runId ||
      source.nodeExecutionId !== run.nodeExecutionId ||
      typeof source.prompt !== 'string' ||
      typeof source.modelKey !== 'string'
    )
      return null
    return source
  } catch {
    return null
  }
}

export function recoverRunningNodes(editor: Editor, projectId: string): () => void {
  let stopped = false
  const disposers = new Set<() => void>()

  const commitRun = (
    shapeId: TLShapeId,
    run: NodeRunRecord,
    status: 'success' | 'failed' | 'cancelled',
    extra: { reason?: string; collection?: string; requiresResultCheck?: boolean } = {}
  ): void => {
    if (stopped) return
    const shape = editor.getShape(shapeId)
    if (!shape || shape.type !== 'node-card') return
    const finishedAt = Date.now()
    const finalRun: NodeRunRecord = {
      ...run,
      status,
      finishedAt,
      durationMs: Math.max(0, finishedAt - run.startedAt),
      ...(extra.reason ? { error: { phase: 'execution' as const, reason: extra.reason } } : {}),
      ...(status === 'success' ? { outputPorts: ['out-video'] } : {})
    }
    if (status === 'success' || extra.requiresResultCheck === false) delete finalRun.requiresResultCheck
    else if (extra.requiresResultCheck) finalRun.requiresResultCheck = true
    const meta = (shape.meta ?? {}) as Record<string, unknown>
    const previous = readNodeRunRecord(meta.nodeRun)
    const history = previous && previous.status !== 'running' && previous.runId !== finalRun.runId
      ? appendNodeRunHistory(meta.nodeRunHistory, previous)
      : meta.nodeRunHistory
    editor.updateShape({
      id: shapeId,
      type: 'node-card',
      props: { exec: status === 'success' ? 'success' : status },
      meta: {
        ...meta,
        ...(extra.collection ? { nodeResult: extra.collection } : {}),
        nodeRun: JSON.parse(JSON.stringify(finalRun)),
        nodeRunHistory: JSON.parse(
          JSON.stringify(appendNodeRunHistory(history, finalRun))
        )
      }
    })
  }

  const recoverOne = (shape: NodeCardShape, submitted: Submission, run: NodeRunRecord): boolean => {
    const shapeId = shape.id
    const { taskId } = submitted
    const ownsNode = nodeLifetime(editor, shapeId)
    const owner = shape.meta.videoTaskOwner
    const current = (): NodeCardShape | undefined => {
      if (stopped || !ownsNode()) return
      const latest = editor.getShape<NodeCardShape>(shapeId)
      const live = readNodeRunRecord(latest?.meta?.nodeRun)
      if (
        latest?.type !== 'node-card' ||
        latest.props.nodeType !== 'video' ||
        latest.props.exec !== 'running' ||
        live?.status !== 'running' ||
        live.runId !== run.runId ||
        live.nodeExecutionId !== run.nodeExecutionId ||
        latest.meta.videoTaskOwner !== owner ||
        currentTask(latest) !== taskId
      )
        return
      return latest
    }
    let settled = false
    let timer: number | undefined
    let release: (() => void) | undefined
    let polling = false
    let failures = 0
    const startedAt = Date.now()
    const settle = (commit?: (latest: NodeCardShape) => void): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) window.clearInterval(timer)
      disposers.delete(dispose)
      try {
        const latest = current()
        if (latest) commit?.(latest)
      } finally {
        release?.()
      }
    }
    const dispose = (): void => settle()
    const pending = acquireNodeResource({
      projectId,
      nodeId: shapeId,
      label: shape.props.title || '视频生成',
      // Observing an existing task must not consume a provider slot or serialize
      // unrelated recoveries. The node itself stays reserved until settlement.
      resource: 'video-recovery:' + taskId,
      cancel: () =>
        settle((latest) => {
          commitRun(shapeId, run, 'cancelled', { reason: '已停止等待，请到运行中心核对后台任务', requiresResultCheck: true })
          toast(`「${latest.props.title || '视频生成'}」已停止等待，后台结果请到运行中心核对`)
        })
    })
    if (!pending) return false
    disposers.add(dispose)
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { exec: 'running' },
      meta: { ...shape.meta, nodeRun: JSON.parse(JSON.stringify(run)) }
    })
    const uncertain = (reason: string): void =>
      settle((latest) => {
        // Only local observation ended. Never claim that the supplier rejected it.
        const message = reason + '，未确认后台结果，请先到运行中心核对，避免重复计费'
        commitRun(shapeId, run, 'cancelled', { reason: message, requiresResultCheck: true })
        toast(`「${latest.props.title || '视频生成'}」${message}`)
      })
    const accept = (info: VideoTaskInfo): void => {
      if (
        info.id !== taskId ||
        info.projectId !== projectId ||
        info.nodeId !== shapeId ||
        (readNodeRunRecord(shape.meta.nodeRun) &&
          Number.isFinite(info.createdAt) &&
          info.createdAt < run.startedAt)
      )
        return uncertain('视频任务归属不匹配')
      if (info.status === 'success') {
        const { mediaId, mediaPath } = info
        if (!mediaId || !mediaPath) return uncertain('视频结果缺少素材')
        settle((latest) => {
          const previous = typeof latest.meta.nodeResult === 'string' ? latest.meta.nodeResult : ''
          const collection = serializeMediaResultCollection(
            appendMediaResult(
              previous,
              { mediaId, mediaPath, mime: 'video/mp4' },
              {
                nodeId: shapeId,
                runId: run.runId,
                modelKey: submitted.modelKey,
                prompt: submitted.prompt,
                genParams: submitted.genParams,
                sourceSummary: submitted.sourceSummary
              }
            )
          )
          commitRun(shapeId, run, 'success', { collection })
          toast(`「${latest.props.title || '视频生成'}」后台生成已完成`)
        })
      } else if (info.status === 'unknown') {
        uncertain('视频任务状态未知')
      } else if (info.status === 'failed' || info.status === 'cancelled') {
        const status = info.status
        settle((latest) => {
          const reason = info.error || (status === 'failed' ? '视频任务失败' : '视频任务已取消')
          commitRun(shapeId, run, status, { reason, requiresResultCheck: false })
          if (status === 'failed')
            toast(`「${latest.props.title || '视频生成'}」后台视频任务失败：${reason}`)
        })
      }
    }
    const poll = async (): Promise<void> => {
      if (settled || !current()) return dispose()
      if (Date.now() - startedAt >= MAX_WAIT_MS) return uncertain('视频任务等待超时（105 分钟）')
      if (polling) return
      polling = true
      try {
        const result = await window.api.gateway.videoTask(taskId)
        if (settled || !current()) return dispose()
        if (!result.ok || !result.data) throw new Error('TASK_NOT_AVAILABLE')
        failures = 0
        accept(result.data)
      } catch {
        if (!settled && ++failures >= 3) uncertain('视频任务状态连续查询失败')
      } finally {
        polling = false
      }
    }
    void pending.then((unlock) => {
      if (!unlock) return dispose()
      if (settled || stopped) return unlock()
      release = unlock
      timer = window.setInterval(() => void poll(), POLL_MS)
    })
    return true
  }

  // 重新进入项目时仍处于 running/pending 的节点：有持久化 taskId 就接回原任务，
  // 没有（例如旧版本记录或非视频节点）才按旧逻辑标记中断。
  let attached = 0
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type !== 'node-card') continue
    const run = readNodeRunRecord(shape.meta?.nodeRun)
    const exec = shape.props.exec
    if (!isRunningStatus(exec) && run?.status !== 'running') continue
    if (hasNodeTask(projectId, shape.id) || canLeaveGenerationTask(projectId, shape.id)) continue
    // A terminal run beside a new queued state belongs to *the previous attempt*.
    const active = run?.status === 'running' ? run : null
    const taskId =
      shape.props.nodeType === 'video' && exec !== 'queued' && (!run || active)
        ? currentTask(shape)
        : undefined
    const candidate: NodeRunRecord = active ?? {
      runId: crypto.randomUUID(),
      status: 'running',
      startedAt: Date.now(),
      inputs: {}
    }
    const submitted = taskId && readSubmission(shape, projectId, taskId, candidate)
    if (submitted) {
      const started = appendNodeRunTrace(
        candidate,
        'execution',
        'info',
        '重新进入项目，已接回后台视频任务'
      )
      if (recoverOne(shape, submitted, started)) attached += 1
    } else {
      const reason =
        shape.props.nodeType === 'video' ? UNRECOVERABLE_VIDEO_REASON : candidate.requiresResultCheck
          ? '应用已中断，请先核对供应商原任务及本地素材，避免重复生成。' : INTERRUPTED_REASON
      const interrupted = appendNodeRunTrace(candidate, 'execution', 'error', reason)
      commitRun(shape.id, interrupted, 'cancelled', { reason, requiresResultCheck: shape.props.nodeType === 'video' || interrupted.requiresResultCheck })
    }
  }
  if (attached > 0) {
    toast(`已接回 ${attached} 个后台视频任务，完成后自动写回画布`)
  }

  return () => {
    stopped = true
    for (const dispose of disposers) dispose()
  }
}
