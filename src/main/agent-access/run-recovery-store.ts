import { getDb } from '../store/db'
import type { ProjectFile } from '../../shared/types'
import {
  RUN_STEP_STATES,
  runRecoveryKindSchema,
  type RecoveryPrecheckOutput,
  type RunRecoveryKind,
  type RunStepState
} from '../../shared/agent-access/run-recovery'

const ACTIVE_RUN = new Set(['accepted', 'running', 'cancel-requested'])
const MAX_STEPS = 1000
const MAX_CALLS_PER_STEP = 200

export interface PlanStepInput {
  nodeId: string
  nodeType: string
}

export interface ExternalRunPlanRow {
  task_id: string
  project_id: string
  graph_version: number
  mode: string
  scope_hash: string | null
  created_at: number
  attempt: number
  recovery_revision: number
  inputs_declared: number
  last_resume_at: number | null
}

export interface ExternalRunStepRow {
  task_id: string
  step_id: string
  ordinal: number
  node_id: string
  node_type: string
  status: RunStepState
  error_code: string | null
  updated_at: number
}

export interface ExternalRunCallRow {
  task_id: string
  call_id: string
  step_id: string
  kind: string
  provider_id: string
  model_id: string
  connection_digest: string
  gateway_task_id: string
  provider_task_id: string | null
  status: Exclude<RunStepState, 'pending' | 'skipped'>
  error_code: string | null
  attempt: number
  created_at: number
  updated_at: number
}

function safeErrorCode(code: string | undefined): string | null {
  if (!code) return null
  const clean = code.replace(/[^A-Z0-9_:-]/gi, '_').slice(0, 100)
  return clean || null
}

function runRow(taskId: string): { project_id: string; mode: string; status: string } | undefined {
  return getDb()
    .prepare('SELECT project_id,mode,status FROM external_runs WHERE id=?')
    .get(taskId) as { project_id: string; mode: string; status: string } | undefined
}

function planRow(taskId: string): ExternalRunPlanRow | undefined {
  return getDb()
    .prepare('SELECT * FROM external_run_plans WHERE task_id=?')
    .get(taskId) as ExternalRunPlanRow | undefined
}

function stepRow(taskId: string, stepId: string): ExternalRunStepRow | undefined {
  return getDb()
    .prepare('SELECT * FROM external_run_steps WHERE task_id=? AND step_id=?')
    .get(taskId, stepId) as ExternalRunStepRow | undefined
}

function currentAttempt(taskId: string): number {
  return planRow(taskId)?.attempt ?? 1
}

function callsForStep(taskId: string, stepId: string, attempt?: number): ExternalRunCallRow[] {
  if (attempt !== undefined)
    return getDb()
      .prepare(
        'SELECT * FROM external_run_calls WHERE task_id=? AND step_id=? AND attempt=? ORDER BY created_at, call_id'
      )
      .all(taskId, stepId, attempt) as ExternalRunCallRow[]
  return getDb()
    .prepare('SELECT * FROM external_run_calls WHERE task_id=? AND step_id=? ORDER BY created_at, call_id')
    .all(taskId, stepId) as ExternalRunCallRow[]
}

/** 任何断点、调用或恢复记录变化都推进修订号；等待中的旧客户端因此必须重新预检。 */
function bumpRecoveryRevision(taskId: string): void {
  getDb()
    .prepare('UPDATE external_run_plans SET recovery_revision=recovery_revision+1 WHERE task_id=?')
    .run(taskId)
}

/** 固定执行计划：只记录节点 ID、类型与图版本，不保存提示词、配置正文或输入值。 */
export function createExternalRunPlan(
  taskId: string,
  projectId: string,
  graphVersion: number,
  mode: string,
  steps: PlanStepInput[],
  scopeHash?: string,
  inputsDeclared = false
): void {
  const db = getDb()
  const unique: PlanStepInput[] = []
  const seen = new Set<string>()
  for (const step of steps) {
    if (seen.has(step.nodeId)) continue
    seen.add(step.nodeId)
    unique.push({ nodeId: step.nodeId, nodeType: step.nodeType || 'unknown' })
    if (unique.length >= MAX_STEPS) break
  }
  const now = Date.now()
  db.transaction(() => {
    db.prepare(
      `INSERT INTO external_run_plans(task_id,project_id,graph_version,mode,scope_hash,created_at,inputs_declared)
       VALUES (?,?,?,?,?,?,?)`
    ).run(taskId, projectId, graphVersion, mode, scopeHash ?? null, now, inputsDeclared ? 1 : 0)
    const insert = db.prepare(
      `INSERT INTO external_run_steps(task_id,step_id,ordinal,node_id,node_type,status,error_code,updated_at)
       VALUES (?,?,?,?,?,'pending',NULL,?)`
    )
    unique.forEach((step, ordinal) =>
      insert.run(taskId, step.nodeId, ordinal, step.nodeId, step.nodeType.slice(0, 80), now)
    )
  })()
}

/**
 * 计算外部节点执行会触及的静态计划步骤（单节点只含自身；子图包含上游闭包）。
 * 仅用于恢复预检和断点归类，不参与真实执行排序。
 */
export function planStepsForNodes(
  file: ProjectFile,
  mode: 'single' | 'subgraph' | 'canvas',
  targetIds: readonly string[]
): PlanStepInput[] {
  const byId = new Map(file.nodes.map((node) => [node.id, node]))
  const incoming = new Map<string, string[]>()
  for (const edge of file.edges) {
    if (!incoming.has(edge.to.nodeId)) incoming.set(edge.to.nodeId, [])
    incoming.get(edge.to.nodeId)!.push(edge.from.nodeId)
  }
  const targets = mode === 'canvas' ? file.nodes.map((node) => node.id) : targetIds
  const include = new Set<string>()
  if (mode === 'single') {
    for (const id of targets.slice(0, 1)) if (byId.has(id)) include.add(id)
  } else {
    const stack = [...targets]
    while (stack.length && include.size < MAX_STEPS) {
      const id = stack.pop()!
      if (!byId.has(id) || include.has(id)) continue
      include.add(id)
      for (const from of incoming.get(id) ?? []) if (!include.has(from)) stack.push(from)
    }
  }
  const ordered: string[] = []
  const state = new Map<string, 'visiting' | 'done'>()
  const visit = (id: string, depth: number): void => {
    if (!include.has(id) || state.get(id) === 'done') return
    if (state.get(id) === 'visiting' || depth > MAX_STEPS) return
    state.set(id, 'visiting')
    for (const from of incoming.get(id) ?? []) visit(from, depth + 1)
    state.set(id, 'done')
    ordered.push(id)
  }
  for (const id of targets) visit(id, 0)
  for (const id of include) visit(id, 0)
  return ordered.slice(0, MAX_STEPS).map((id) => ({
    nodeId: id,
    nodeType: byId.get(id)?.type ?? 'unknown'
  }))
}

export function hasExternalRunPlan(taskId: string): boolean {
  return Boolean(planRow(taskId))
}

function ensureStep(taskId: string, nodeId: string): ExternalRunStepRow | null {
  const existing = stepRow(taskId, nodeId)
  if (existing) return existing
  if (!planRow(taskId)) return null
  const count = getDb()
    .prepare('SELECT COUNT(*) AS n FROM external_run_steps WHERE task_id=?')
    .get(taskId) as { n: number }
  if (count.n >= MAX_STEPS) return null
  const now = Date.now()
  getDb()
    .prepare(
      `INSERT INTO external_run_steps(task_id,step_id,ordinal,node_id,node_type,status,error_code,updated_at)
       VALUES (?,?,?,?,'unknown','pending',NULL,?)`
    )
    .run(taskId, nodeId, count.n, nodeId, now)
  return stepRow(taskId, nodeId) ?? null
}

function refreshStep(taskId: string, stepId: string, fallbackError?: string | null): void {
  const step = stepRow(taskId, stepId)
  if (!step) return
  const calls = callsForStep(taskId, stepId, currentAttempt(taskId))
  if (!calls.length) return
  let status: RunStepState
  let errorCode: string | null = null
  if (calls.every((call) => call.status === 'succeeded')) {
    status = 'succeeded'
  } else if (calls.some((call) => call.status === 'dispatching')) {
    status = 'dispatching'
  } else if (calls.some((call) => call.status === 'submitted')) {
    status = 'submitted'
  } else if (calls.some((call) => call.status === 'unknown')) {
    status = 'unknown'
    errorCode = calls.find((call) => call.status === 'unknown')?.error_code ?? fallbackError ?? null
  } else if (calls.some((call) => call.status === 'failed')) {
    status = 'failed'
    errorCode = calls.find((call) => call.status === 'failed')?.error_code ?? fallbackError ?? null
  } else if (calls.every((call) => call.status === 'aborted-before-dispatch')) {
    status = 'aborted-before-dispatch'
  } else {
    return
  }
  // Host-confirmed terminal node results must not be downgraded or rewritten by a late callback.
  if (
    (step.status === 'succeeded' ||
      step.status === 'failed' ||
      step.status === 'skipped' ||
      step.status === 'aborted-before-dispatch') &&
    step.status !== status
  )
    return
  getDb()
    .prepare('UPDATE external_run_steps SET status=?,error_code=?,updated_at=? WHERE task_id=? AND step_id=?')
    .run(status, errorCode, Date.now(), taskId, stepId)
}

export interface BeginGatewayCallInput {
  taskId: string
  projectId: string
  nodeId?: string
  gatewayTaskId: string
  kind: string
  providerId: string
  modelId: string
  connectionDigest: string
}

/** 主进程在真正向供应商发出请求前调用；未记录断点的外部任务不会进入付费请求。 */
export function beginExternalRunGatewayCall(input: BeginGatewayCallInput): boolean {
  const run = runRow(input.taskId)
  if (!run || run.project_id !== input.projectId || !ACTIVE_RUN.has(run.status)) return false
  if (!input.nodeId) return false
  const db = getDb()
  return db.transaction(() => {
    if (!planRow(input.taskId)) {
      db.prepare(
        `INSERT INTO external_run_plans(task_id,project_id,graph_version,mode,scope_hash,created_at)
         VALUES (?,?,0,?,NULL,?)`
      ).run(input.taskId, input.projectId, run.mode, Date.now())
    }
    const step = ensureStep(input.taskId, input.nodeId!)
    if (!step) return false
    const plan = planRow(input.taskId)
    const attempt = plan?.attempt ?? 1
    // 续跑只能接续同一个网关回执任务（同一 taskId/输入产生同一 gatewayTaskId），
    // 绝不允许换一个回执再次提交，从而绕开原供应商仍在处理的任务。
    const priorActive = db
      .prepare(
        `SELECT call_id FROM external_run_calls
         WHERE task_id=? AND step_id=? AND attempt<? AND status IN ('dispatching','submitted','unknown')`
      )
      .all(input.taskId, step.step_id, attempt) as Array<{ call_id: string }>
    if (priorActive.length > 0 && !priorActive.some((row) => row.call_id === input.gatewayTaskId))
      return false
    const existing = db
      .prepare('SELECT * FROM external_run_calls WHERE task_id=? AND call_id=?')
      .get(input.taskId, input.gatewayTaskId) as ExternalRunCallRow | undefined
    const now = Date.now()
    if (existing) {
      if (existing.step_id !== step.step_id) return false
      if (existing.status !== 'succeeded') {
        db.prepare(
          `UPDATE external_run_calls SET status='dispatching',error_code=NULL,attempt=?,updated_at=?
           WHERE task_id=? AND call_id=?`
        ).run(attempt, now, input.taskId, input.gatewayTaskId)
      }
    } else {
      const count = db
        .prepare('SELECT COUNT(*) AS n FROM external_run_calls WHERE task_id=? AND step_id=?')
        .get(input.taskId, step.step_id) as { n: number }
      if (count.n >= MAX_CALLS_PER_STEP) return false
      db.prepare(
        `INSERT INTO external_run_calls(task_id,call_id,step_id,kind,provider_id,model_id,connection_digest,
          gateway_task_id,provider_task_id,status,error_code,attempt,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,NULL,'dispatching',NULL,?,?,?)`
      ).run(
        input.taskId,
        input.gatewayTaskId,
        step.step_id,
        input.kind.slice(0, 80),
        input.providerId,
        input.modelId,
        input.connectionDigest,
        input.gatewayTaskId,
        attempt,
        now,
        now
      )
    }
    if (step.status !== 'succeeded') {
      db.prepare(
        `UPDATE external_run_steps SET status='dispatching',error_code=NULL,updated_at=?
         WHERE task_id=? AND step_id=? AND status NOT IN ('succeeded','failed','skipped')`
      ).run(now, input.taskId, step.step_id)
    }
    bumpRecoveryRevision(input.taskId)
    return true
  })()
}

export function markExternalRunGatewaySubmitted(
  taskId: string,
  gatewayTaskId: string,
  providerTaskId: string
): boolean {
  const db = getDb()
  return db.transaction(() => {
    const call = db
      .prepare('SELECT * FROM external_run_calls WHERE task_id=? AND call_id=?')
      .get(taskId, gatewayTaskId) as ExternalRunCallRow | undefined
    if (!call) return false
    const now = Date.now()
    if (call.status !== 'succeeded') {
      db.prepare(
        `UPDATE external_run_calls SET status='submitted',provider_task_id=?,error_code=NULL,updated_at=?
         WHERE task_id=? AND call_id=?`
      ).run(providerTaskId.slice(0, 160), now, taskId, gatewayTaskId)
    }
    refreshStep(taskId, call.step_id)
    bumpRecoveryRevision(taskId)
    return true
  })()
}

export type GatewaySettlement = 'submitted' | 'succeeded' | 'failed' | 'unknown' | 'aborted-before-dispatch'

export function settleExternalRunGatewayCall(
  taskId: string,
  gatewayTaskId: string,
  status: GatewaySettlement,
  errorCode?: string,
  overrideStep = false
): boolean {
  const db = getDb()
  return db.transaction(() => {
    const call = db
      .prepare('SELECT * FROM external_run_calls WHERE task_id=? AND call_id=?')
      .get(taskId, gatewayTaskId) as ExternalRunCallRow | undefined
    if (!call) return false
    const code = safeErrorCode(errorCode)
    const now = Date.now()
    db.prepare(
      'UPDATE external_run_calls SET status=?,error_code=?,updated_at=? WHERE task_id=? AND call_id=?'
    ).run(status, code, now, taskId, gatewayTaskId)
    if (overrideStep) {
      const remaining = callsForStep(taskId, call.step_id, currentAttempt(taskId))
      if (remaining.length > 0 && remaining.every((item) => item.status === 'succeeded')) {
        db.prepare(
          "UPDATE external_run_steps SET status='succeeded',error_code=NULL,updated_at=? WHERE task_id=? AND step_id=?"
        ).run(now, taskId, call.step_id)
      } else refreshStep(taskId, call.step_id)
    } else refreshStep(taskId, call.step_id, code)
    bumpRecoveryRevision(taskId)
    return true
  })()
}

/** 渲染宿主只报告节点级结果；不允许把主进程尚未记录的调用伪造成已派发。 */
export function reportExternalRunStep(input: {
  taskId: string
  projectId: string
  nodeId: string
  status: 'succeeded' | 'failed' | 'skipped' | 'aborted-before-dispatch'
  errorCode?: string
}): boolean {
  const run = runRow(input.taskId)
  if (!run || run.project_id !== input.projectId || !ACTIVE_RUN.has(run.status)) return false
  const db = getDb()
  return db.transaction(() => {
    if (!planRow(input.taskId)) return false
    const step = ensureStep(input.taskId, input.nodeId)
    if (!step) return false
    const calls = callsForStep(input.taskId, input.nodeId, currentAttempt(input.taskId))
    const now = Date.now()
    if (step.status === 'succeeded') return true
    if (input.status === 'aborted-before-dispatch') {
      if (step.status !== 'pending' || calls.length > 0) return false
      db.prepare(
        `UPDATE external_run_steps SET status='aborted-before-dispatch',error_code=NULL,updated_at=?
         WHERE task_id=? AND step_id=? AND status='pending'`
      ).run(now, input.taskId, step.step_id)
      bumpRecoveryRevision(input.taskId)
      return true
    }
    if (input.status === 'skipped') {
      if (
        calls.some((call) =>
          ['dispatching', 'submitted', 'succeeded', 'failed', 'unknown'].includes(call.status)
        )
      )
        return false
      db.prepare(
        `UPDATE external_run_steps SET status='skipped',error_code=NULL,updated_at=?
         WHERE task_id=? AND step_id=? AND status IN ('pending','dispatching','aborted-before-dispatch')`
      ).run(now, input.taskId, step.step_id)
      bumpRecoveryRevision(input.taskId)
      return true
    }
    db.prepare(
      `UPDATE external_run_steps SET status=?,error_code=?,updated_at=? WHERE task_id=? AND step_id=?`
    ).run(input.status, safeErrorCode(input.errorCode), now, input.taskId, step.step_id)
    bumpRecoveryRevision(input.taskId)
    return true
  })()
}

/** 宿主终态报告后收敛计划步骤：未开始的记 skipped，发出后无回执的保持 unknown。 */
export function settleRunStepsOnHostTerminal(taskId: string): void {
  if (!planRow(taskId)) return
  const db = getDb()
  const now = Date.now()
  db.transaction(() => {
    db.prepare(
      `UPDATE external_run_steps SET status='skipped',error_code=NULL,updated_at=?
       WHERE task_id=? AND status='pending'`
    ).run(now, taskId)
    db.prepare(
      `UPDATE external_run_calls SET status='unknown',error_code=COALESCE(error_code,'HOST_REPORT_TERMINAL'),updated_at=?
       WHERE task_id=? AND status IN ('dispatching','submitted')`
    ).run(now, taskId)
    db.prepare(
      `UPDATE external_run_steps SET status='unknown',error_code=COALESCE(error_code,'HOST_REPORT_TERMINAL'),updated_at=?
       WHERE task_id=? AND status IN ('dispatching','submitted')`
    ).run(now, taskId)
    bumpRecoveryRevision(taskId)
  })()
}

/** 新宿主启动时：旧宿主已死亡；未开始步骤记 skipped，已越过派发边界的只能记 unknown。 */
export function settleExternalRunStepsOnOrphaned(ids: readonly string[], errorCode = 'HOST_RESTARTED'): void {
  if (!ids.length) return
  const db = getDb()
  const now = Date.now()
  db.transaction(() => {
    const markUnknownSteps = db.prepare(
      `UPDATE external_run_steps SET status='unknown',error_code=?,updated_at=?
       WHERE task_id=? AND status IN ('dispatching','submitted')`
    )
    const markSkippedSteps = db.prepare(
      `UPDATE external_run_steps SET status='skipped',error_code=NULL,updated_at=?
       WHERE task_id=? AND status='pending'`
    )
    const markUnknownCalls = db.prepare(
      `UPDATE external_run_calls SET status='unknown',error_code=?,updated_at=?
       WHERE task_id=? AND status IN ('dispatching','submitted')`
    )
    for (const id of ids) {
      if (!planRow(id)) continue
      markUnknownSteps.run(errorCode, now, id)
      markSkippedSteps.run(now, id)
      markUnknownCalls.run(errorCode, now, id)
      bumpRecoveryRevision(id)
    }
  })()
}

export function isRecoverableKind(value: string): value is RunRecoveryKind {
  return runRecoveryKindSchema.safeParse(value).success
}

export interface RunRecoverySnapshot {
  plan: ExternalRunPlanRow | null
  steps: Array<ExternalRunStepRow & { calls: ExternalRunCallRow[] }>
  run: { project_id: string; mode: string; status: string; error: string | null }
}

export function readRunRecoverySnapshot(taskId: string): RunRecoverySnapshot | null {
  const run = getDb()
    .prepare('SELECT project_id,mode,status,error FROM external_runs WHERE id=?')
    .get(taskId) as
    | { project_id: string; mode: string; status: string; error: string | null }
    | undefined
  if (!run) return null
  const plan = planRow(taskId) ?? null
  const steps = getDb()
    .prepare('SELECT * FROM external_run_steps WHERE task_id=? ORDER BY ordinal, step_id')
    .all(taskId) as ExternalRunStepRow[]
  return {
    run,
    plan,
    steps: steps.map((step) => ({ ...step, calls: callsForStep(taskId, step.step_id) }))
  }
}

export function recoveryStepDto(
  step: ExternalRunStepRow & { calls: ExternalRunCallRow[] }
): RecoveryPrecheckOutput['steps'][number] {
  // Keep the schema enum contract close to the storage table.
  if (!RUN_STEP_STATES.includes(step.status)) throw new Error('INVALID_RUN_STEP_STATE')
  return {
    stepId: step.step_id,
    nodeId: step.node_id,
    nodeType: step.node_type,
    ordinal: step.ordinal,
    status: step.status,
    errorCode: step.error_code,
    calls: step.calls.map((call) => ({
      gatewayTaskId: call.gateway_task_id,
      kind: call.kind,
      providerId: call.provider_id,
      modelId: call.model_id,
      ...(call.provider_task_id ? { providerTaskId: call.provider_task_id } : {})
    }))
  }
}

export function recordRecoveryHistory(
  taskId: string,
  projectId: string,
  outcome: string,
  detailCode: string | null,
  counts: Record<string, number>
): void {
  const db = getDb()
  db.transaction(() => {
    db.prepare(
      `INSERT INTO external_run_recovery_history(task_id,project_id,action,outcome,detail_code,counts_json,created_at)
       VALUES (?,?,'recover',?,?,?,?)`
    ).run(taskId, projectId, outcome, detailCode, JSON.stringify(counts), Date.now())
    bumpRecoveryRevision(taskId)
  })()
}

export interface ResumeClaimResult {
  ok: boolean
  reason?: 'NOT_FOUND' | 'NOT_RESUMABLE' | 'BUSY' | 'CONFLICT'
  attempt?: number
  recoveryRevision?: number
  reusedSteps?: string[]
  rerunSteps?: string[]
}

/** 原子占用续跑：状态 failed/cancelled → running，同 taskId 增 attempt；两个客户端只能一个成功。 */
export function claimExternalRunResume(input: {
  taskId: string
  projectId: string
  expectedGraphVersion: number
  expectedRecoveryRevision: number
}): ResumeClaimResult {
  const db = getDb()
  return db.transaction((): ResumeClaimResult => {
    const row = db
      .prepare('SELECT project_id,mode,status FROM external_runs WHERE id=?')
      .get(input.taskId) as { project_id: string; mode: string; status: string } | undefined
    if (!row || row.project_id !== input.projectId) return { ok: false, reason: 'NOT_FOUND' }
    if (!['failed', 'cancelled'].includes(row.status)) return { ok: false, reason: 'NOT_RESUMABLE' }
    const plan = planRow(input.taskId)
    if (
      !plan ||
      plan.graph_version !== input.expectedGraphVersion ||
      plan.recovery_revision !== input.expectedRecoveryRevision
    )
      return { ok: false, reason: 'CONFLICT' }
    const otherActive = db
      .prepare(
        "SELECT 1 FROM external_runs WHERE project_id=? AND id<>? AND status IN ('accepted','running','cancel-requested') LIMIT 1"
      )
      .get(input.projectId, input.taskId)
    if (otherActive) return { ok: false, reason: 'BUSY' }
    const steps = db
      .prepare('SELECT step_id,status FROM external_run_steps WHERE task_id=? ORDER BY ordinal, step_id')
      .all(input.taskId) as Array<{ step_id: string; status: string }>
    const reusedSteps = steps.filter((step) => step.status === 'succeeded').map((step) => step.step_id)
    const rerunSteps = steps.filter((step) => step.status !== 'succeeded').map((step) => step.step_id)
    const now = Date.now()
    const attempt = plan.attempt + 1
    const recoveryRevision = plan.recovery_revision + 1
    const moved = db
      .prepare(
        `UPDATE external_runs SET status='running',error=NULL,updated_at=?
         WHERE id=? AND project_id=? AND status IN ('failed','cancelled')`
      )
      .run(now, input.taskId, input.projectId)
    if (moved.changes !== 1) return { ok: false, reason: 'NOT_RESUMABLE' }
    const planned = db
      .prepare(
        `UPDATE external_run_plans SET attempt=?,recovery_revision=?,last_resume_at=?
         WHERE task_id=? AND recovery_revision=?`
      )
      .run(attempt, recoveryRevision, now, input.taskId, input.expectedRecoveryRevision)
    if (planned.changes !== 1) {
      db.prepare(
        "UPDATE external_runs SET status=?,updated_at=? WHERE id=? AND status='running'"
      ).run(row.status, Date.now(), input.taskId)
      return { ok: false, reason: 'CONFLICT' }
    }
    db.prepare(
      `UPDATE external_run_steps SET status='pending',error_code=NULL,updated_at=?
       WHERE task_id=? AND status<>'succeeded'`
    ).run(now, input.taskId)
    db.prepare(
      `INSERT INTO external_run_resume_history(task_id,project_id,attempt,outcome,detail_code,counts_json,created_at)
       VALUES (?,?,?,'started',NULL,?,?)`
    ).run(
      input.taskId,
      input.projectId,
      attempt,
      JSON.stringify({ reused: reusedSteps.length, rerun: rerunSteps.length }),
      now
    )
    return { ok: true, attempt, recoveryRevision, reusedSteps, rerunSteps }
  }).immediate()
}

/** 宿主在真正受理前明确拒绝：恢复原失败态并留下历史，不消耗成一次实际续跑完成。 */
export function failExternalRunResume(
  taskId: string,
  projectId: string,
  attempt: number,
  errorCode: string
): boolean {
  const db = getDb()
  return db.transaction(() => {
    const plan = planRow(taskId)
    const run = runRow(taskId)
    if (!plan || !run || run.project_id !== projectId || plan.attempt !== attempt || run.status !== 'running')
      return false
    const code = safeErrorCode(errorCode)
    const now = Date.now()
    db.prepare(
      "UPDATE external_runs SET status='failed',error=?,updated_at=? WHERE id=? AND project_id=? AND status='running'"
    ).run(code, now, taskId, projectId)
    db.prepare(
      `INSERT INTO external_run_resume_history(task_id,project_id,attempt,outcome,detail_code,counts_json,created_at)
       VALUES (?,?,?,'failed_before_dispatch',?,NULL,?)`
    ).run(taskId, projectId, attempt, code, now)
    bumpRecoveryRevision(taskId)
    return true
  }).immediate()
}

/** 宿主终态回填后闭合当前续跑 attempt 的历史；非续跑任务或已闭合时无副作用。 */
export function recordResumeTerminal(
  taskId: string,
  state: 'completed' | 'failed' | 'cancelled' | 'handed-off',
  errorCode?: string | null
): void {
  const db = getDb()
  db.transaction(() => {
    const plan = planRow(taskId)
    const run = runRow(taskId)
    if (!plan || !run || plan.attempt <= 1) return
    const last = db
      .prepare(
        'SELECT outcome FROM external_run_resume_history WHERE task_id=? AND attempt=? ORDER BY id DESC LIMIT 1'
      )
      .get(taskId, plan.attempt) as { outcome: string } | undefined
    if (!last || !['started', 'outcome_unknown'].includes(last.outcome)) return
    const outcome =
      state === 'handed-off' ? 'handed_off' : state === 'completed' ? 'completed' : state
    const code = safeErrorCode(errorCode ?? undefined)
    db.prepare(
      `INSERT INTO external_run_resume_history(task_id,project_id,attempt,outcome,detail_code,counts_json,created_at)
       VALUES (?,?,?,?,?,NULL,?)`
    ).run(taskId, run.project_id, plan.attempt, outcome, code, Date.now())
    bumpRecoveryRevision(taskId)
  }).immediate()
}

export function recordResumeOutcomeUnknown(taskId: string): void {
  const db = getDb()
  db.transaction(() => {
    const plan = planRow(taskId)
    const run = runRow(taskId)
    if (!plan || !run || plan.attempt <= 1) return
    const last = db
      .prepare(
        'SELECT outcome FROM external_run_resume_history WHERE task_id=? AND attempt=? ORDER BY id DESC LIMIT 1'
      )
      .get(taskId, plan.attempt) as { outcome: string } | undefined
    if (!last || last.outcome !== 'started') return
    db.prepare(
      `INSERT INTO external_run_resume_history(task_id,project_id,attempt,outcome,detail_code,counts_json,created_at)
       VALUES (?,?,?,'outcome_unknown','OUTCOME_UNKNOWN',NULL,?)`
    ).run(taskId, run.project_id, plan.attempt, Date.now())
    bumpRecoveryRevision(taskId)
  }).immediate()
}
