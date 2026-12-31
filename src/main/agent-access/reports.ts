import { runWitness } from '../../shared/agent-access/verify'
import { sealRun } from './run-evidence'
import { type BrowserWindow } from 'electron'
import { ipcMain } from '../security/license/business-ipc'
import { z } from 'zod'
import { ACCESS_TASK_REPORT, GUI_LOCAL_RUN_TASK_PREFIX } from '../../shared/agent-access/desktop'
import { reportExternalRun } from './runs'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { clearGuiRunBusy, setGuiRunBusy } from './gui-busy'
import { externalRunErrorCode } from './run-errors'
import { reportExternalRunStep, settleRunStepsOnHostTerminal } from './run-recovery-store'
import { ACCESS_STEP_REPORT } from '../../shared/agent-access/desktop'
import { runStepReportSchema } from '../../shared/agent-access/run-recovery'

// 外部执行任务的宿主报告通道（F3）。renderer 引擎在任务开始/到达终态时上报；
// main 校验任务存在与状态迁移合法性。只接受状态码与稳定摘要，不接收正文。
const TaskReportSchema = z
  .object({
    witnesses: z.array(runWitness).max(500).optional().catch(undefined),
    taskId: z.string().min(1).max(160),
    projectId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    status: z.enum(['running', 'completed', 'failed', 'cancelled', 'handed-off']),
    handoffNodeId: z
      .string()
      .regex(/^shape:[a-zA-Z0-9_-]{1,160}$/)
      .optional(),
    error: z.string().max(500).optional()
  })
  .strict()

export function registerLocalAgentTaskReports(
  getWindow: () => BrowserWindow | null,
  externalEnabled = true
): void {
  let bound: BrowserWindow | null = null
  function bind(window: BrowserWindow | null): void {
    if (!window || window === bound) return
    if (bound) clearGuiRunBusy()
    bound = window
    const clear = (): void => {
      if (bound !== window) return
      clearGuiRunBusy()
      bound = null
    }
    window.webContents.once('destroyed', clear)
    window.webContents.once('render-process-gone', clear)
  }
  bind(getWindow())
  ipcMain.on(ACCESS_TASK_REPORT, async (event, raw: unknown) => {
    const window = getWindow()
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame
    )
      return
    bind(window)
    const parsed = TaskReportSchema.safeParse(raw)
    if (!parsed.success) return
    if (parsed.data.taskId.startsWith(GUI_LOCAL_RUN_TASK_PREFIX)) {
      if (parsed.data.status === 'handed-off' || parsed.data.handoffNodeId !== undefined) return
      setGuiRunBusy(parsed.data.projectId, parsed.data.status === 'running', parsed.data.taskId)
      return
    }
    if (!externalEnabled) return
    const { taskId, projectId, witnesses, status } = parsed.data
    let sealed: ReturnType<typeof reportExternalRun> = null
    if (status === 'completed' && witnesses?.length) {
      const log = (stage: string): void =>
        emitGatewayEvent(
          'agent.evidence.' + stage,
          '外部任务产物封存',
          { projectId, taskId },
          { attributes: { count: witnesses.length } }
        )
      log('started')
      sealed = await sealRun(taskId, projectId, witnesses).catch(() => null)
      log(sealed ? 'completed' : 'failed')
    }
    const row =
      sealed ??
      reportExternalRun(parsed.data.taskId, parsed.data.status, {
        projectId: parsed.data.projectId,
        handoffNodeId: parsed.data.handoffNodeId,
        error: parsed.data.status === 'failed' ? externalRunErrorCode(parsed.data.error) : undefined
      })
    if (!row || row.project_id !== parsed.data.projectId) return
    if (parsed.data.status !== 'running')
      settleRunStepsOnHostTerminal(row.id)
    emitGatewayEvent(
      `agent.access.task_${parsed.data.status}`,
      '外部执行任务状态',
      { projectId: row.project_id, taskId: row.id },
      {
        ...(parsed.data.status === 'running' || parsed.data.status === 'handed-off'
          ? {}
          : {
              status:
                parsed.data.status === 'completed'
                  ? ('success' as const)
                  : (parsed.data.status as 'failed' | 'cancelled')
            }),
        attributes: {
          operation: row.mode === 'canvas' ? 'graph.execute' : 'node.execute',
          phase: parsed.data.status
        }
      }
    )
  })
  ipcMain.on(ACCESS_STEP_REPORT, (event, raw: unknown) => {
    const window = getWindow()
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame
    )
      return
    if (!externalEnabled) return
    const parsed = runStepReportSchema.safeParse(raw)
    if (!parsed.success) return
    // Host reports only node outcomes; dispatch/submission states come from gateway hooks.
    reportExternalRunStep(parsed.data)
  })
}
