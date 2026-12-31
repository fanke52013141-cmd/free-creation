import { AccessFailure } from './access-failure'
import {
  isRecoverableKind,
  readRunRecoverySnapshot,
  recordRecoveryHistory,
  recoveryStepDto,
  settleExternalRunGatewayCall,
  type RunRecoverySnapshot
} from './run-recovery-store'
import type {
  RecoverRunOutput,
  RecoveryPrecheckOutput,
  RunRecoveryKind
} from '../../shared/agent-access/run-recovery'
import { controlVideoTask } from '../gateway/video'
import { recoverToapisImageTask } from '../gateway/image'
import { recoverMiniMaxSpeechTask } from '../gateway/audio'
import type { GatewayRecoveryResult } from '../gateway/recovery-types'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { getProvider } from '../gateway/providers.repo'

const ACTIVE = new Set(['accepted', 'running', 'cancel-requested'])
const ACTIVE_CALL = new Set(['dispatching', 'submitted', 'unknown'])

interface RecoverableCall {
  stepId: string
  nodeId: string
  kind: RunRecoveryKind
  gatewayTaskId: string
  providerId: string
  modelId: string
  providerTaskId: string
}

function sanitizeCode(code: string): string {
  return code.replace(/[^A-Z0-9_:-]/gi, '_').slice(0, 100) || 'UNKNOWN'
}

function stepCounts(steps: RunRecoverySnapshot['steps']): RecoveryPrecheckOutput['counts'] {
  return {
    total: steps.length,
    pending: steps.filter((step) => step.status === 'pending').length,
    dispatching: steps.filter((step) => step.status === 'dispatching').length,
    submitted: steps.filter((step) => step.status === 'submitted').length,
    succeeded: steps.filter((step) => step.status === 'succeeded').length,
    failed: steps.filter((step) => step.status === 'failed').length,
    unknown: steps.filter((step) => step.status === 'unknown').length,
    skipped: steps.filter((step) => step.status === 'skipped').length,
    abortedBeforeDispatch: steps.filter((step) => step.status === 'aborted-before-dispatch')
      .length
  }
}

function classify(snapshot: RunRecoverySnapshot): {
  steps: RecoveryPrecheckOutput['steps']
  counts: RecoveryPrecheckOutput['counts']
  recoverable: RecoverableCall[]
  manual: RecoveryPrecheckOutput['manual']
} {
  const steps = snapshot.steps.map(recoveryStepDto)
  const counts = stepCounts(snapshot.steps)
  const recoverable: RecoverableCall[] = []
  const manual: RecoveryPrecheckOutput['manual'] = []
  for (const step of snapshot.steps) {
    const activeCalls = step.calls.filter((call) => ACTIVE_CALL.has(call.status))
    const recoverableForStep: RecoverableCall[] = []
    for (const call of activeCalls) {
      if (!call.provider_task_id || !isRecoverableKind(call.kind)) continue
      recoverableForStep.push({
        stepId: step.step_id,
        nodeId: step.node_id,
        kind: call.kind,
        gatewayTaskId: call.gateway_task_id,
        providerId: call.provider_id,
        modelId: call.model_id,
        providerTaskId: call.provider_task_id
      })
    }
    recoverable.push(...recoverableForStep)
    const stepNeedsRecovery =
      ['dispatching', 'submitted', 'unknown'].includes(step.status) || activeCalls.length > 0
    if (stepNeedsRecovery && recoverableForStep.length === 0)
      manual.push({
        stepId: step.step_id,
        nodeId: step.node_id,
        code: 'MANUAL_RECONCILIATION_REQUIRED'
      })
  }
  return { steps, counts, recoverable, manual }
}

async function isAsyncCustomHttpProvider(providerId: string): Promise<boolean> {
  try {
    const provider = await getProvider(providerId)
    return Boolean(provider) && provider?.specId === 'custom-http' && provider?.customHttp?.mode === 'async'
  } catch {
    return false
  }
}

function loadSnapshot(projectId: string, taskId: string): RunRecoverySnapshot {
  const snapshot = readRunRecoverySnapshot(taskId)
  if (!snapshot || snapshot.run.project_id !== projectId)
    throw new AccessFailure('NOT_FOUND', 'run-recovery-read', 'run task not found')
  return snapshot
}

/** 只读预检：不访问网络、不修改任务/步骤/媒体，不写恢复历史。 */
export function recoveryPrecheckFor(projectId: string, taskId: string): RecoveryPrecheckOutput {
  const snapshot = loadSnapshot(projectId, taskId)
  const active = ACTIVE.has(snapshot.run.status)
  const { steps, counts, recoverable, manual } = classify(snapshot)
  const recommended: RecoveryPrecheckOutput['recommended'] = active
    ? 'none'
    : recoverable.length > 0
      ? 'run.recover'
      : manual.length > 0
        ? 'manual_reconciliation'
        : !snapshot.plan && ['failed', 'cancelled'].includes(snapshot.run.status)
          ? 'manual_reconciliation'
          : 'none'
  return {
    projectId,
    taskId,
    state: snapshot.run.status as RecoveryPrecheckOutput['state'],
    error: snapshot.run.error ? snapshot.run.error.slice(0, 100) : null,
    planAvailable: Boolean(snapshot.plan),
    attempt: snapshot.plan?.attempt ?? 0,
    recoveryRevision: snapshot.plan?.recovery_revision ?? 0,
    checkedAt: Date.now(),
    counts,
    steps,
    // A running task is still inside its host: in-flight steps are not stranded yet.
    recoverable: active ? [] : recoverable.map((call) => ({
      stepId: call.stepId,
      nodeId: call.nodeId,
      kind: call.kind,
      gatewayTaskId: call.gatewayTaskId,
      providerId: call.providerId,
      modelId: call.modelId,
      providerTaskId: call.providerTaskId
    })),
    manual: active ? [] : manual,
    recommended
  }
}

/** 只查询原供应商任务并取回已有结果：绝不调用任何提交接口，也不发起新生成。 */
export async function recoverExternalRun(
  projectId: string,
  taskId: string
): Promise<RecoverRunOutput> {
  const snapshot = loadSnapshot(projectId, taskId)
  if (ACTIVE.has(snapshot.run.status))
    throw new AccessFailure('RESOURCE_BUSY', 'run-recover', 'run is still active')
  const initial = classify(snapshot)
  const legacyFailed =
    !snapshot.plan && ['failed', 'cancelled'].includes(snapshot.run.status)
  const eventContext = { projectId, taskId }
  emitGatewayEvent('agent.run_recovery.started', '外部任务原单取回开始', eventContext, {
    attributes: { recoverable: initial.recoverable.length, manual: initial.manual.length }
  })
  if (initial.recoverable.length === 0) {
    if (initial.manual.length > 0 || legacyFailed) {
      recordRecoveryHistory(taskId, projectId, 'manual_reconciliation_required', 'MANUAL_RECONCILIATION_REQUIRED', {
        recovered: 0,
        pending: 0,
        failed: 0,
        blocked: 0,
        manual: initial.manual.length
      })
      emitGatewayEvent('agent.run_recovery.completed', '外部任务需人工核对', eventContext, {
        status: 'failed',
        phase: 'precheck',
        attributes: {
          outcome: 'manual_reconciliation_required',
          code: 'MANUAL_RECONCILIATION_REQUIRED',
          recovered: 0,
          pending: 0,
          failed: 0,
          blocked: 0,
          manual: initial.manual.length
        }
      })
      throw new AccessFailure(
        'MANUAL_RECONCILIATION_REQUIRED',
        'run-recover',
        legacyFailed
          ? 'run has no execution plan; reconcile with the original provider'
          : 'no provider task id available; reconcile with the original provider'
      )
    }
    recordRecoveryHistory(taskId, projectId, 'nothing_to_recover', null, {
      recovered: 0,
      pending: 0,
      failed: 0,
      blocked: 0,
      manual: 0
    })
    emitGatewayEvent('agent.run_recovery.completed', '外部任务无需恢复', eventContext, {
      status: 'success',
      attributes: {
        outcome: 'nothing_to_recover',
        recovered: 0,
        pending: 0,
        failed: 0,
        blocked: 0,
        manual: 0
      }
    })
    return {
      projectId,
      taskId,
      state: snapshot.run.status as RecoverRunOutput['state'],
      attempt: snapshot.plan?.attempt ?? 0,
      recoveryRevision: snapshot.plan?.recovery_revision ?? 0,
      checkedAt: Date.now(),
      outcome: 'nothing_to_recover',
      recovered: [],
      pending: [],
      failed: [],
      blocked: [],
      manual: [],
      steps: initial.steps
    }
  }
  const recovered: RecoverRunOutput['recovered'] = []
  const pending: RecoverRunOutput['pending'] = []
  const failed: RecoverRunOutput['failed'] = []
  const blocked: RecoverRunOutput['blocked'] = []
  const seen = new Set<string>()
  for (const call of initial.recoverable) {
    const dedupeKey = `${call.stepId}:${call.gatewayTaskId}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    let result: GatewayRecoveryResult
    try {
      if (call.kind === 'video.generate') {
        const info = await controlVideoTask(call.gatewayTaskId, false)
        if (!info) result = { status: 'blocked', errorCode: 'GATEWAY_TASK_NOT_FOUND' }
        else if (info.status === 'success' && info.mediaId)
          result = { status: 'succeeded', mediaId: info.mediaId }
        else if (info.status === 'failed')
          result = { status: 'failed', errorCode: 'VIDEO_TASK_FAILED' }
        else if (info.status === 'cancelled')
          result = { status: 'failed', errorCode: 'CANCELLED' }
        else result = { status: 'pending' }
      } else if (call.kind === 'image.generate' || call.kind === 'image.edit') {
        // 自定义 HTTP 异步任务只在运行时凭完整输入与连接声明轮询原单号；这里不伪造取回。
        result = (await isAsyncCustomHttpProvider(call.providerId))
          ? { status: 'pending' }
          : await recoverToapisImageTask(call.gatewayTaskId, projectId)
      } else {
        result = await recoverMiniMaxSpeechTask(call.gatewayTaskId, projectId)
      }
    } catch {
      result = { status: 'pending' }
    }
    if (result.status === 'succeeded') {
      settleExternalRunGatewayCall(taskId, call.gatewayTaskId, 'succeeded', undefined, true)
      recovered.push({
        stepId: call.stepId,
        nodeId: call.nodeId,
        kind: call.kind,
        mediaId: result.mediaId
      })
    } else if (result.status === 'pending') {
      settleExternalRunGatewayCall(taskId, call.gatewayTaskId, 'submitted')
      pending.push({
        stepId: call.stepId,
        nodeId: call.nodeId,
        kind: call.kind,
        providerTaskId: call.providerTaskId
      })
    } else if (result.status === 'failed') {
      const errorCode = sanitizeCode(result.errorCode)
      settleExternalRunGatewayCall(taskId, call.gatewayTaskId, 'failed', errorCode)
      failed.push({
        stepId: call.stepId,
        nodeId: call.nodeId,
        kind: call.kind,
        errorCode
      })
    } else {
      blocked.push({
        stepId: call.stepId,
        nodeId: call.nodeId,
        kind: call.kind,
        errorCode: sanitizeCode(result.errorCode)
      })
    }
  }
  const hasOther = pending.length + failed.length + blocked.length + initial.manual.length > 0
  const outcome: RecoverRunOutput['outcome'] =
    recovered.length > 0
      ? hasOther
        ? 'partial'
        : 'recovered'
      : pending.length > 0
        ? 'pending'
        : failed.length > 0
          ? 'failed'
          : blocked.length > 0
            ? 'blocked'
            : initial.manual.length > 0
              ? 'manual_reconciliation_required'
              : 'nothing_to_recover'
  const detailCode =
    failed[0]?.errorCode ??
    blocked[0]?.errorCode ??
    (initial.manual.length > 0 ? 'MANUAL_RECONCILIATION_REQUIRED' : null)
  recordRecoveryHistory(taskId, projectId, outcome, detailCode, {
    recovered: recovered.length,
    pending: pending.length,
    failed: failed.length,
    blocked: blocked.length,
    manual: initial.manual.length
  })
  emitGatewayEvent('agent.run_recovery.completed', '外部任务原单取回结束', eventContext, {
    status:
      outcome === 'recovered' || outcome === 'nothing_to_recover'
        ? 'success'
        : outcome === 'failed'
          ? 'failed'
          : 'unknown',
    phase: 'supplier_query',
    attributes: {
      outcome,
      ...(detailCode ? { code: detailCode.slice(0, 100) } : {}),
      recovered: recovered.length,
      pending: pending.length,
      failed: failed.length,
      blocked: blocked.length,
      manual: initial.manual.length
    }
  })
  const refreshed = loadSnapshot(projectId, taskId)
  return {
    projectId,
    taskId,
    state: snapshot.run.status as RecoverRunOutput['state'],
    attempt: refreshed.plan?.attempt ?? 0,
    recoveryRevision: refreshed.plan?.recovery_revision ?? 0,
    checkedAt: Date.now(),
    outcome,
    recovered,
    pending,
    failed,
    blocked,
    manual: initial.manual,
    steps: refreshed.steps.map(recoveryStepDto)
  }
}
