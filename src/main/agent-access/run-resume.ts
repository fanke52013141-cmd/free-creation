import { AccessFailure } from './access-failure'
import { DesktopAccessError, type AccessDesktop } from './desktop'
import { getExternalRun } from './runs'
import {
  claimExternalRunResume,
  failExternalRunResume,
  readRunRecoverySnapshot,
  recordResumeOutcomeUnknown,
  type ExternalRunCallRow,
  type RunRecoverySnapshot
} from './run-recovery-store'
import { recoverExternalRun } from './run-recover'
import { getProvider } from '../gateway/providers.repo'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import * as projects from '../store/projects.repo'
import type { ResumeRunInput, ResumeRunOutput } from '../../shared/agent-access/run-recovery'
import type { ExternalRunRow } from './runs'

const ACTIVE_RUN = new Set(['accepted', 'running', 'cancel-requested'])
const ACTIVE_CALL = new Set(['dispatching', 'submitted', 'unknown'])

interface ResumeContext {
  desktop?: AccessDesktop
  activeProjectId?: () => string | null | undefined
}

function loadSnapshot(projectId: string, taskId: string): RunRecoverySnapshot {
  const snapshot = readRunRecoverySnapshot(taskId)
  if (!snapshot || snapshot.run.project_id !== projectId)
    throw new AccessFailure('NOT_FOUND', 'run-resume-read', 'run task not found')
  return snapshot
}

function activeCalls(snapshot: RunRecoverySnapshot): ExternalRunCallRow[] {
  return snapshot.steps.flatMap((step) => step.calls.filter((call) => ACTIVE_CALL.has(call.status)))
}

function parseNodeIds(run: ExternalRunRow): string[] {
  if (run.mode === 'canvas') return []
  try {
    const value = JSON.parse(run.node_ids) as unknown
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

/**
 * 只有 C1 原任务取回和 B 回执轮询都证明是只读接续的图片任务，才允许保留原回执续跑：
 * 同一 taskId/输入会得到同一 gatewayTaskId，运行时看到原 receipt 后只轮询原任务。
 */
async function isSafePendingPollCall(call: ExternalRunCallRow): Promise<boolean> {
  if (!call.provider_task_id) return false
  if (call.kind !== 'image.generate' && call.kind !== 'image.edit') return false
  try {
    const provider = await getProvider(call.provider_id)
    if (!provider) return false
    if (provider.specId === 'custom-http')
      return provider.customHttp?.mode === 'async'
    return provider.specId === 'toapis'
  } catch {
    return false
  }
}

function eventContext(projectId: string, taskId: string): { projectId: string; taskId: string } {
  return { projectId, taskId }
}

export async function resumeExternalRun(
  context: ResumeContext,
  projectId: string,
  input: ResumeRunInput
): Promise<ResumeRunOutput> {
  const ctx = eventContext(projectId, input.taskId)
  let started = false
  let terminalLogged = false
  let attemptForLog = 0
  let reusedForLog = 0
  let rerunForLog = 0
  const failed = (code: string, phase: string, detail?: string, currentGraphVersion?: number): never => {
    if (started) {
      terminalLogged = true
      emitGatewayEvent('agent.run_resume.completed', '外部任务续跑未启动', ctx, {
        status: 'failed',
        phase,
        attributes: {
          outcome: 'rejected',
          code: code.slice(0, 100),
          attempt: attemptForLog,
          reused: reusedForLog,
          rerun: rerunForLog
        }
      })
    }
    throw new AccessFailure(code, phase, detail, currentGraphVersion)
  }
  try {
    const snapshot = loadSnapshot(projectId, input.taskId)
    const run = getExternalRun(input.taskId)!
    if (ACTIVE_RUN.has(snapshot.run.status))
      failed('RESOURCE_BUSY', 'run-resume-precheck', 'run is still active')
    if (!['failed', 'cancelled'].includes(snapshot.run.status))
      failed('RUN_NOT_RESUMABLE', 'run-resume-precheck', 'only failed or cancelled runs can resume')
    if (!snapshot.plan)
      failed('MANUAL_RECONCILIATION_REQUIRED', 'run-resume-precheck', 'run has no execution plan')
    const plan = snapshot.plan!
    if (plan.inputs_declared === 1)
      failed('RECOVERY_INPUT_UNAVAILABLE', 'run-resume-precheck', 'original run used temporary inputs')
    const file = projects.openProject(projectId)
    if (!file) failed('NOT_FOUND', 'run-resume-precheck', 'project not found')
    if (file!.meta.graphVersion !== input.expectedGraphVersion || plan.graph_version !== input.expectedGraphVersion)
      failed(
        'REVISION_CONFLICT',
        'run-resume-precheck',
        'graph changed since the original run; start a new task instead',
        file!.meta.graphVersion
      )
    if (plan.recovery_revision !== input.expectedRecoveryRevision)
      failed('RECOVERY_REVISION_CONFLICT', 'run-resume-precheck', 'run.recoveryPrecheck for the latest revision')
    if (context.activeProjectId?.() !== projectId || !context.desktop)
      failed('ACTIVE_PROJECT_REQUIRED', 'run-resume-precheck', 'project.open the target canvas first')
    if (run.mode !== 'canvas' && parseNodeIds(run).length === 0)
      failed('MANUAL_RECONCILIATION_REQUIRED', 'run-resume-precheck', 'original node scope is unavailable')
    if (run.mode === 'canvas' && !plan.scope_hash)
      failed('MANUAL_RECONCILIATION_REQUIRED', 'run-resume-precheck', 'original canvas scope hash is unavailable')
    const rerunNow = snapshot.steps.filter((step) => step.status !== 'succeeded').length
    if (rerunNow > 0 && !input.confirmPaidRerun)
      failed('PAID_RERUN_CONFIRM_REQUIRED', 'run-resume-precheck', 'confirmPaidRerun is required')
    attemptForLog = plan.attempt + 1
    reusedForLog = snapshot.steps.length - rerunNow
    rerunForLog = rerunNow
    emitGatewayEvent('agent.run_resume.started', '外部任务安全续跑开始', ctx, {
      attributes: { attempt: attemptForLog, reused: reusedForLog, rerun: rerunForLog }
    })
    started = true
    if (activeCalls(snapshot).length > 0) {
      const recovery = await recoverExternalRun(projectId, input.taskId)
      // A provider supporting polling does not prove this receipt can be polled.
      if (recovery.blocked.length || recovery.manual.length)
        failed('MANUAL_RECONCILIATION_REQUIRED', 'run-resume-precheck', 'original task recovery requires manual check')
    }
    const refreshed = loadSnapshot(projectId, input.taskId)
    if (!refreshed.plan || refreshed.plan.inputs_declared === 1)
      failed('RECOVERY_INPUT_UNAVAILABLE', 'run-resume-precheck')
    for (const call of activeCalls(refreshed)) {
      if (await isSafePendingPollCall(call)) continue
      if (call.provider_task_id && call.status === 'submitted')
        failed('ORIGINAL_TASK_PENDING', 'run-resume-precheck', 'original provider task is still pending')
      failed('MANUAL_RECONCILIATION_REQUIRED', 'run-resume-precheck', 'unresolved provider call requires manual check')
    }
    const claim = claimExternalRunResume({
      taskId: input.taskId,
      projectId,
      expectedGraphVersion: input.expectedGraphVersion,
      expectedRecoveryRevision: refreshed.plan!.recovery_revision
    })
    if (!claim.ok) {
      if (claim.reason === 'BUSY' || claim.reason === 'NOT_RESUMABLE')
        failed('RESOURCE_BUSY', 'run-resume-claim', 'another run is active in this project')
      if (claim.reason === 'CONFLICT')
        failed('RECOVERY_REVISION_CONFLICT', 'run-resume-claim', 'recovery revision changed; precheck again')
      failed('NOT_FOUND', 'run-resume-claim', 'run task not found')
    }
    const attempt = claim.attempt!
    attemptForLog = attempt
    reusedForLog = claim.reusedSteps!.length
    rerunForLog = claim.rerunSteps!.length
    const reusedSteps = claim.reusedSteps!.map((stepId) => ({
      stepId,
      nodeId: refreshed.steps.find((step) => step.step_id === stepId)?.node_id ?? stepId
    }))
    const rerunSteps = claim.rerunSteps!.map((stepId) => ({
      stepId,
      nodeId: refreshed.steps.find((step) => step.step_id === stepId)?.node_id ?? stepId
    }))
    const nodeIds = parseNodeIds(run)
    try {
      if (run.mode === 'canvas') {
        await context.desktop!.run({
          action: 'execute-canvas',
          projectId,
          taskId: input.taskId,
          expectedGraphVersion: input.expectedGraphVersion,
          expectedScopeHash: refreshed.plan!.scope_hash!,
          resumeCompletedNodeIds: claim.reusedSteps!
        })
      } else {
        await context.desktop!.run({
          action: 'execute-nodes',
          projectId,
          taskId: input.taskId,
          mode: run.mode === 'single' ? 'single' : 'subgraph',
          expectedGraphVersion: input.expectedGraphVersion,
          nodeIds,
          confirmPaidRerun: true,
          resumeCompletedNodeIds: claim.reusedSteps!
        })
      }
    } catch (error) {
      if (error instanceof DesktopAccessError && error.unknownOutcome) {
        recordResumeOutcomeUnknown(input.taskId)
        if (started) {
          terminalLogged = true
          emitGatewayEvent('agent.run_resume.completed', '外部任务续跑受理结果未知', ctx, {
            status: 'unknown',
            phase: 'resume-handshake',
            attributes: {
              outcome: 'outcome_unknown',
              code: 'OUTCOME_UNKNOWN',
              attempt,
              reused: reusedForLog,
              rerun: rerunForLog
            }
          })
        }
        throw error
      }
      if (error instanceof DesktopAccessError) {
        failExternalRunResume(input.taskId, projectId, attempt, error.code)
        failed(error.code, 'resume-handshake', error.detail, error.currentGraphVersion)
      }
      recordResumeOutcomeUnknown(input.taskId)
      throw error
    }
    const after = getExternalRun(input.taskId) ?? run
    const latest = readRunRecoverySnapshot(input.taskId)?.plan
    if (started) {
      terminalLogged = true
      emitGatewayEvent('agent.run_resume.completed', '外部任务已交给原宿主续跑', ctx, {
        status: 'success',
        phase: 'resume-handshake',
        attributes: {
          outcome: 'resumed',
          attempt,
          reused: reusedForLog,
          rerun: rerunForLog
        }
      })
    }
    return {
      projectId,
      taskId: input.taskId,
      accepted: true,
      mode: run.mode as ResumeRunOutput['mode'],
      state: after.status as ResumeRunOutput['state'],
      attempt,
      recoveryRevision: latest?.recovery_revision ?? claim.recoveryRevision!,
      reusedSteps,
      rerunSteps,
      checkedAt: Date.now()
    }
  } catch (error) {
    if (error instanceof AccessFailure) {
      if (started && !terminalLogged) {
        emitGatewayEvent('agent.run_resume.completed', '外部任务续跑未启动', ctx, {
          status: 'failed',
          phase: error.phase,
          attributes: {
            outcome: 'rejected',
            code: error.code.slice(0, 100),
            attempt: attemptForLog,
            reused: reusedForLog,
            rerun: rerunForLog
          }
        })
      }
      throw error
    }
    if (error instanceof DesktopAccessError) throw error
    return failed('STORAGE_UNAVAILABLE', 'run-resume')
  }
}
