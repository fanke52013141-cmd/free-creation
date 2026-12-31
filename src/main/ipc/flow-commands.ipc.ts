import { app, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import {
  businessOperationAllowed,
  captureBusinessOperation,
  ipcMain
} from '../security/license/business-ipc'
import { COMMERCIAL_OFFLINE_EDITION } from '../../shared/edition'
import type { z } from 'zod'
import { IPC, type IpcEnvelope } from '../../shared/contracts'
import {
  NodeExecuteCommandSchema,
  CommandLeaseSchema,
  CommandLookupSchema,
  NodeAvailabilitySchema,
  FlowCanvasSchema,
  FlowCommandError
} from '../../shared/agent-flow/commands'
import { SCOPED_LEASE_PREFIX } from '../../shared/agent-flow/command-inputs'
import { AGENT_FLOW_MAX_ACTIVE_MS } from '../../shared/agent-flow/flow-graph'
import { FlowAssetError } from '../../shared/agent-flow/assets'
import { newSpanId, newTraceId } from '../../shared/observability'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { FlowCommandLedger } from '../agent-flow/command-ledger'
import { publishFlowCommandAccessPort } from '../agent-access/flow-command-bridge'
import { getDb } from '../store/db'
import { openProject } from '../store/projects.repo'
import { stopAgentVideos } from '../agent-flow/video-tasks'
import type { FlowCommandCancellation, FlowCommandGrant } from '../../shared/agent-flow/commands'
export interface FlowCommandDesktop {
  ledger: FlowCommandLedger
  isActive(projectId: string): boolean
  attachmentEpoch?(projectId:string):number|null
  deliver(grant: FlowCommandGrant, signal: AbortSignal): Promise<void>
}

/** Desktop-only request/grant bridge; no CLI/headless interface. */
export function registerFlowCommandsIpc(
  window: () => BrowserWindow | null,
  connect?: (desktop: FlowCommandDesktop) => void
): FlowCommandLedger {
  const ledger = new FlowCommandLedger(getDb(), openProject)
  let activeProjectId: string | null = null
  // A reopened canvas with the same ID is not the same attachment. A queued
  // reservation may survive that boundary, but only for a saved target.
  let activeProjectEpoch = 0
  let attachedSession = (): boolean => true
  const isActive = (projectId: string): boolean =>
    activeProjectId === projectId && attachedSession() && businessOperationAllowed()
  function assertSendable(grant: FlowCommandGrant): void {
    const { projectId, commandId } = grant.command
    if (!isActive(projectId)) throw new FlowCommandError('FLOW_PROJECT_INACTIVE', 'dispatch')
    if (
      COMMERCIAL_OFFLINE_EDITION &&
      ledger.pendingPhase({ projectId, commandId, leaseId: grant.leaseId }) !== 'admission'
    )
      throw new FlowCommandError('FLOW_LEASE_REJECTED', 'dispatch')
  }
  function recover(
    phase: string,
    run: () => import('../../shared/agent-flow/commands').FlowCommandReceipt[]
  ): boolean {
    const context = { traceId: newTraceId(), spanId: newSpanId() }
    emitGatewayEvent('command.recovery.started', '开始核对失联命令', context, {
      attributes: { phase }
    })
    try {
      const receipts = run()
      for (const receipt of receipts) {
        let resumesTraceId: string | undefined
        try {
          resumesTraceId = ledger.diagnostics({
            projectId: receipt.projectId,
            commandId: receipt.commandId
          }).traceId
        } catch {
          /* Original project may be unavailable. */
        }
        emitGatewayEvent(
          'command.recovered',
          receipt.state === 'skipped' ? '已核对失联命令未开始' : '失联命令保留未知，等待核对',
          {
            ...context,
            spanId: newSpanId(),
            parentSpanId: context.spanId,
            projectId: receipt.projectId,
            taskId: receipt.taskId,
            nodeId: receipt.targetNodeId,
            runId: receipt.runId
          },
          {
            attributes: {
              commandId: receipt.commandId,
              phase,
              state: receipt.state,
              resumesTraceId
            }
          }
        )
      }
      emitGatewayEvent('command.recovery.completed', '失联命令核对结束', context, {
        status: 'success',
        attributes: { phase, commandCount: receipts.length }
      })
      return true
    } catch {
      emitGatewayEvent('command.recovery_failed', '失联命令核对失败，保留原记录', context, {
        status: 'failed',
        attributes: { phase, code: 'FLOW_STORAGE_FAILED' }
      })
      return false
    }
  }
  // 60 s is a delivery deadline only. After admission, the parent's hard
  // deadline (or the maximum allowed active budget) bounds the same lease.
  // Retain only identifiers, never the grant's potentially large input values.
  const timers = new Map<string, { leaseId: string; timer: NodeJS.Timeout }>()
  function timerKey(input: { projectId: string; commandId: string }): string {
    return JSON.stringify([input.projectId, input.commandId])
  }
  function disarm(input: FlowCommandCancellation): void {
    const key = timerKey(input)
    const current = timers.get(key)
    if (!current || (input.leaseId !== undefined && input.leaseId !== current.leaseId)) return
    clearTimeout(current.timer)
    timers.delete(key)
  }
  function arm({ command, leaseId }: FlowCommandGrant): void {
    const input = { projectId: command.projectId, commandId: command.commandId, leaseId }
    const started = Date.now()
    const hard = Math.min(started + AGENT_FLOW_MAX_ACTIVE_MS, command.parentDeadlineAt ?? Infinity)
    function schedule(deadline: number): void {
      // Scheduling the current lease supersedes only the timer for this command.
      disarm(command)
      const key = timerKey(input)
      const timer = setTimeout(() => {
        if (timers.get(key)?.timer !== timer) return
        timers.delete(key)
        recover('timeout', () => {
          const phase = ledger.pendingPhase(input)
          if (!phase) return []
          if (phase === 'execution' && Date.now() < hard) {
            schedule(hard)
            return []
          }
          return [ledger.unknown(input)]
        })
      }, Math.max(0, deadline - Date.now()))
      timers.set(key, { leaseId, timer })
      timer.unref()
    }
    schedule(Math.min(started + 60_000, hard))
  }
  // Renderer loss must stay observable across window rebuilds (macOS activate
  // recreates the window after all windows closed): bind to the current window
  // and to every window created later. At crash time only the window that is
  // still the registered target marks pending commands unknown — a replaced
  // window dying late must not disturb the live session.
  // The visible project is still required to reserve. Admission rechecks the live
  // ledger (including ownership acquired while queued); no command/grant is created.
  const queuedManual = new Map<string, {
    owner: BrowserWindow
    allowed: () => boolean
    projectEpoch: number
    persistedTarget: boolean
  }>()
  function forgetQueue(source: BrowserWindow): void {
    for (const [key, ticket] of queuedManual) if (ticket.owner === source) queuedManual.delete(key)
  }
  const onRendererLost = (source: BrowserWindow): void => {
    forgetQueue(source)
    if (window() !== source) return
    recover('renderer-lost', () => ledger.loseRenderer())
  }
  function watchRenderer(owner: BrowserWindow): void {
    owner.webContents.on('render-process-gone', () => onRendererLost(owner))
    owner.webContents.on('destroyed', () => forgetQueue(owner))
    owner.webContents.on('did-navigate', () => forgetQueue(owner))
  }
  const initial = window()
  if (initial) watchRenderer(initial)
  app.on('browser-window-created', (_event, created) => watchRenderer(created))
  recover('startup', () => ledger.recoverAbandoned())
  function handle<T extends { projectId: string; commandId?: string; nodeId?: string }, R>(
    channel: string,
    phase: string,
    schema: z.ZodType<T>,
    run: (input: T) => R
  ): void {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, raw: unknown): IpcEnvelope<R> => {
      const parsed = schema.safeParse(raw)
      const command = NodeExecuteCommandSchema.safeParse(raw)
      const context = {
        traceId: command.success ? command.data.traceId : newTraceId(),
        spanId: newSpanId(),
        parentSpanId: command.success ? command.data.spanId : undefined,
        ...(parsed.success ? { projectId: parsed.data.projectId } : {}),
        ...(parsed.success && parsed.data.nodeId ? { nodeId: parsed.data.nodeId } : {}),
        ...(command.success
          ? { nodeId: command.data.targetNodeId, taskId: command.data.taskId }
          : {})
      }
      const active = window()
      const authorized =
        active &&
        !active.isDestroyed() &&
        event.sender === active.webContents &&
        event.senderFrame === event.sender.mainFrame
      if (authorized && parsed.success && parsed.data.commandId) {
        try {
          const stored = ledger.diagnostics({
            projectId: parsed.data.projectId,
            commandId: parsed.data.commandId
          })
          Object.assign(context, {
            traceId: stored.traceId,
            parentSpanId: stored.spanId,
            taskId: stored.taskId,
            nodeId: stored.targetNodeId,
            runId: stored.runId,
            nodeExecutionId: stored.nodeExecutionId
          })
        } catch {
          /* First prepare or invalid lookup still has its own start/terminal. */
        }
      }
      const attributes = { phase, ...(parsed.success ? { commandId: parsed.data.commandId } : {}) }
      const started = performance.now()
      emitGatewayEvent('command.operation.started', '执行命令操作开始', context, { attributes })
      try {
        if (!authorized) throw new FlowCommandError('FLOW_SENDER_REJECTED', 'authorize')
        if (!parsed.success) throw new FlowCommandError('FLOW_INPUT_INVALID', 'validation')
        if (['prepare', 'dispatch', 'admission'].includes(phase) && !isActive(parsed.data.projectId))
          throw new FlowCommandError('FLOW_PROJECT_INACTIVE', 'active-project')
        const data = run(parsed.data)
        const result = data as { state?: string; outputRefs?: Array<{ versionId: string }> } | null
        emitGatewayEvent('command.operation.completed', '执行命令操作完成', context, {
          status: 'success',
          durationMs: Math.round(performance.now() - started),
          attributes: {
            ...attributes,
            state: result?.state,
            versionId: result?.outputRefs?.[0]?.versionId
          }
        })
        return { ok: true, data }
      } catch (error) {
        const code =
          error instanceof FlowCommandError || error instanceof FlowAssetError
            ? error.code
            : 'FLOW_STORAGE_FAILED'
        emitGatewayEvent('command.operation.failed', '执行命令操作失败', context, {
          status: 'failed',
          durationMs: Math.round(performance.now() - started),
          attributes: {
            ...attributes,
            phase:
              error instanceof FlowCommandError
                ? error.phase
                : error instanceof FlowAssetError
                  ? `asset-${error.phase ?? 'input'}`
                  : phase,
            code
          }
        })
        return {
          ok: false,
          error: { code, message: '命令未确认完成，请查看运行记录并核对原命令。' }
        }
      }
    })
  }
  handle(IPC.flowCommands.attach, 'canvas-attach', FlowCanvasSchema, (input) => {
    if (!openProject(input.projectId))
      throw new FlowCommandError('FLOW_PROJECT_MISSING', 'active-project')
    // A normal license-window handoff does not emit render-process-gone. Fence
    // pending grants exactly like a lost renderer before attaching its replacement.
    if (
      !attachedSession() &&
      !recover('retired-session', () => {
        const receipts = ledger.loseRenderer()
        for (const receipt of receipts) disarm(receipt)
        return receipts
      })
    )
      throw new FlowCommandError('FLOW_STORAGE_FAILED', 'active-project')
    attachedSession = captureBusinessOperation()
    if (activeProjectId !== input.projectId) activeProjectEpoch += 1
    activeProjectId = input.projectId
    return null
  })
  handle(IPC.flowCommands.detach, 'canvas-detach', FlowCanvasSchema, (input) => {
    if (activeProjectId === input.projectId) {
      activeProjectEpoch += 1
      activeProjectId = null
    }
    return null
  })
  handle(IPC.flowCommands.prepare, 'prepare', NodeExecuteCommandSchema, (input) => {
    const result = ledger.prepare(input)
    if (result.state === 'ready') arm(result.grant)
    return result
  })
  handle(IPC.flowCommands.check, 'admission', CommandLeaseSchema, (input) => {
    ledger.check(input)
    return null
  })
  handle(IPC.flowCommands.availability, 'manual-occupancy', NodeAvailabilitySchema, (input) => {
    const { projectId, nodeId, queuedRun } = input
    const key = queuedRun && JSON.stringify([projectId, nodeId, queuedRun.runId])
    const owner = window()!
    if (key && queuedRun?.phase !== 'reserve') {
      const ticket = queuedManual.get(key)
      if (!ticket || ticket.owner !== owner)
        throw new FlowCommandError('FLOW_LEASE_REJECTED', 'manual-occupancy')
      queuedManual.delete(key) // exactly one admission, including a denied recheck
      if (queuedRun?.phase === 'release') return null
      if (!ticket.allowed() || !businessOperationAllowed())
        throw new FlowCommandError('FLOW_LEASE_REJECTED', 'manual-occupancy')
      const mustCheckPersistedTarget = ticket.persistedTarget ||
        ticket.projectEpoch !== activeProjectEpoch || !isActive(projectId)
      if (mustCheckPersistedTarget && !openProject(projectId)?.nodes.some((node) => node.id === nodeId))
        throw new FlowCommandError('FLOW_NODE_MISSING', 'manual-occupancy')
    } else {
      if (!isActive(projectId)) throw new FlowCommandError('FLOW_PROJECT_INACTIVE', 'active-project')
      if (key && (queuedManual.has(key) || queuedManual.size >= 2048))
        throw new FlowCommandError('FLOW_LEASE_REJECTED', 'manual-occupancy')
    }
    ledger.assertNodeAvailable(input)
    if (key && queuedRun?.phase === 'reserve') {
      queuedManual.set(key, {
        owner,
        allowed: captureBusinessOperation(),
        projectEpoch: activeProjectEpoch,
        persistedTarget: openProject(projectId)?.nodes.some((node) => node.id === nodeId) === true
      })
    }
    return null
  })
  handle(IPC.flowCommands.dispatch, 'dispatch', NodeExecuteCommandSchema, (input) => {
    const result = ledger.prepare(input)
    if (result.state !== 'ready') return result
    assertSendable(result.grant)
    arm(result.grant)
    window()!.webContents.send(IPC.flowCommands.grant, result.grant)
    return {
      state: 'pending' as const,
      receipt: ledger.lookup({ projectId: input.projectId, commandId: input.commandId })
    }
  })
  handle(IPC.flowCommands.commit, 'saved-receipt', CommandLookupSchema, (input) => {
    const receipt = ledger.commit(input)
    disarm(input)
    return receipt
  })
  handle(IPC.flowCommands.lookup, 'lookup', CommandLookupSchema, (input) => ledger.lookup(input))
  handle(IPC.flowCommands.unknown, 'unknown', CommandLeaseSchema, (input) => {
    const receipt = ledger.unknown(input)
    disarm(input)
    return receipt
  })
  handle(IPC.flowCommands.abort, 'not-started', CommandLeaseSchema, (input) => {
    const receipt = ledger.abortUnstarted(input)
    disarm(input)
    return receipt
  })
  connect?.({
    ledger,
    isActive,
    attachmentEpoch:(id)=>isActive(id)?activeProjectEpoch:null,
    deliver: async (grant, signal) => {
      assertSendable(grant)
      if (!window() || window()!.isDestroyed())
        throw new FlowCommandError('FLOW_PROJECT_INACTIVE', 'dispatch')
      const { command, leaseId } = grant
      const lookup = { projectId: command.projectId, commandId: command.commandId }
      const lease = { ...lookup, leaseId }
      const scoped = leaseId.startsWith(SCOPED_LEASE_PREFIX)
      if (scoped && !ledger.pendingPhase(lease))
        throw new FlowCommandError('FLOW_LEASE_REJECTED', 'dispatch')
      arm(grant)
      window()!.webContents.send(IPC.flowCommands.grant, grant)
      while (true) {
        const receipt = ledger.lookup(lookup)
        if (receipt.state !== 'pending') {
          disarm(lease)
          return
        }
        // Receipt state belongs to the logical command, not to this delivery. An
        // old poll must not continue, cancel, or disarm the lease that replaced it.
        if (scoped && !ledger.pendingPhase(lease)) {
          disarm(lease)
          throw new FlowCommandError('FLOW_LEASE_REJECTED', 'dispatch')
        }
        if (signal.aborted || !isActive(command.projectId)) {
          if (signal.aborted) {
            const active = window()
            if (active && !active.isDestroyed()) {
              const cancellation: FlowCommandCancellation = scoped ? lease : lookup
              active.webContents.send(IPC.flowCommands.cancel, cancellation)
            }
            stopAgentVideos(getDb(), command.projectId, command.taskId)
          }
          disarm(lease)
          ledger.unknown(lease)
          return
        }
        await new Promise((done) => setTimeout(done, 100))
      }
    }
  })
  // F8 收官：把**同一个**账本会话与既有 grant 下发通道以窄接口发布给本地外部接入。
  // 外部 dispatch 只能记录 principal='external' 的命令，并沿用同一条渲染器交付/准入/结算链路；
  // 未发布（非桌面启动阶段）时外部操作如实返回 FLOW_COMMANDS_UNAVAILABLE，不降级成本地替身。
  publishFlowCommandAccessPort({
    isActive,
    prepareExternal: (raw) => {
      if (!isActive(raw.projectId)) throw new FlowCommandError('FLOW_PROJECT_INACTIVE', 'dispatch')
      return ledger.prepare(raw, 'external')
    },
    send: (grant) => {
      const target = window()
      assertSendable(grant)
      if (!target || target.isDestroyed())
        throw new FlowCommandError('FLOW_DESKTOP_UNAVAILABLE', 'dispatch')
      // 与 IPC dispatch 相同：先 arm 超时，再下发；任何失败都保留 pending 由定时器转 unknown。
      arm(grant)
      target.webContents.send(IPC.flowCommands.grant, grant)
    },
    abandonExternal: (input) => ledger.abandonExternal(input)
  })
  return ledger
}
