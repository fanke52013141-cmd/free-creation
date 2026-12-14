import { getDb } from './db'

export type CompositeRunStatus =
  | 'accepted'
  | 'running'
  | 'waiting-input'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'unknown'

export interface CompositeRunRecord {
  id: string
  projectId: string
  capabilityId: string
  capabilityVersion: string
  contentHash: string
  instanceNodeId: string | null
  /** 外层运行 ID；节点流嵌套调用时用于父子关联。 */
  parentRunId: string | null
  status: CompositeRunStatus
  startedAt: number
  finishedAt: number | null
  errorCode: string | null
  errorMessage: string | null
  /** input / step / output / runtime；成功时为 null。 */
  failurePhase: string | null
  /** W4 失败定位：失败的内部节点 ID（只存 ID，不存正文）；无则为 null。 */
  failureNodeId: string | null
  /** W4 失败定位：失败的内部端口 ID；无则为 null。 */
  failurePortId: string | null
  /** 已产生的公开输出摘要：[{portId, kind}]，不含正文。 */
  outputSummary: Array<{ portId: string; kind: string }>
  /** headless 执行的完整公开输出（按公开端口 ID 的 NodeValue）；画布执行为 null。 */
  outputValues: Record<string, unknown> | null
  /** W4 受控重试：headless 执行的公开输入值（按公开端口 ID）；未记录为 null。 */
  inputValues: Record<string, unknown> | null
  /** W4 受控重试：重试链根运行 ID；非重试运行为 null。 */
  retryOf: string | null
  /** W4 人工补交：true 表示输出由人工补交而非自动执行产生（不伪造自动成功）。 */
  manualSubmission: boolean
  createdAt: number
}

export interface CompositeRunStepRecord {
  runId: string
  stepKey: string
  nodeType: string
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped'
  startedAt: number | null
  finishedAt: number | null
  reason: string | null
}

interface RunRow {
  id: string
  project_id: string
  capability_id: string
  capability_version: string
  content_hash: string
  instance_node_id: string | null
  parent_run_id: string | null
  status: string
  started_at: number
  finished_at: number | null
  error_code: string | null
  error_message: string | null
  failure_phase: string | null
  failure_node_id: string | null
  failure_port_id: string | null
  output_summary: string | null
  output_values: string | null
  input_values: string | null
  retry_of: string | null
  manual_submission: number
  created_at: number
}

interface StepRow {
  run_id: string
  step_key: string
  node_type: string
  status: string
  started_at: number | null
  finished_at: number | null
  reason: string | null
}

function parseOutputSummary(value: string | null): Array<{ portId: string; kind: string }> {
  if (!value) return []
  try {
    const parsed = JSON.parse(value) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (item): item is { portId: string; kind: string } =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as { portId?: unknown }).portId === 'string' &&
          typeof (item as { kind?: unknown }).kind === 'string'
      )
      .slice(0, 32)
  } catch {
    return []
  }
}

function parseOutputValues(value: string | null): Record<string, unknown> | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function rowToRun(row: RunRow): CompositeRunRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    capabilityId: row.capability_id,
    capabilityVersion: row.capability_version,
    contentHash: row.content_hash,
    instanceNodeId: row.instance_node_id,
    parentRunId: row.parent_run_id ?? null,
    status: row.status as CompositeRunStatus,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    failurePhase: row.failure_phase ?? null,
    failureNodeId: row.failure_node_id ?? null,
    failurePortId: row.failure_port_id ?? null,
    outputSummary: parseOutputSummary(row.output_summary),
    outputValues: parseOutputValues(row.output_values),
    inputValues: parseOutputValues(row.input_values),
    retryOf: row.retry_of ?? null,
    manualSubmission: row.manual_submission === 1,
    createdAt: row.created_at
  }
}

function rowToStep(row: StepRow): CompositeRunStepRecord {
  return {
    runId: row.run_id,
    stepKey: row.step_key,
    nodeType: row.node_type,
    status: row.status as CompositeRunStepRecord['status'],
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    reason: row.reason
  }
}

interface CompositeRunStart {
  attemptId?: string
  resumeWaitRevision?: number
  id: string
  projectId: string
  capabilityId: string
  capabilityVersion: string
  contentHash: string
  instanceNodeId?: string
  parentRunId?: string
  /** W4 受控重试：重试链根运行 ID（重试上限按根计数）。 */
  retryOf?: string
  /** W4 受控重试：headless 公开输入值（创建时原子落盘，供失败后按原输入复跑）。 */
  inputValues?: Record<string, unknown>
}

function insertCompositeRun(input: CompositeRunStart, status: 'accepted' | 'running'): void {
  const now = Date.now()
  getDb()
    .prepare(
      `INSERT INTO composite_runs
       (id, project_id, capability_id, capability_version, content_hash,
        instance_node_id, parent_run_id, retry_of, input_values, status, started_at, created_at, attempt_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.id,
      input.projectId,
      input.capabilityId,
      input.capabilityVersion,
      input.contentHash,
      input.instanceNodeId ?? null,
      input.parentRunId ?? null,
      input.retryOf ?? null,
      input.inputValues ? JSON.stringify(input.inputValues) : null,
      status,
      now,
      now,
      input.attemptId ?? null
    )
}

/** 外部入口发出桌面握手之前占位；重试上限的检查与占用不可分割。 */
export function reserveCompositeRun(input: Omit<CompositeRunStart, 'attemptId'>): number | null {
  return getDb().transaction(() => {
    const used = input.retryOf ? countCompositeRetries(input.retryOf) : 0
    if (used >= 3) return null
    insertCompositeRun(input, 'accepted')
    return input.retryOf ? used + 1 : 0
  }).immediate()
}

/** 握手错误不能回写已经被 worker 接管的运行。 */
export function settleCompositeReservation(runId: string, uncertain: boolean): void {
  getDb().prepare(`
    UPDATE composite_runs SET status = ?, finished_at = ?, error_code = ?, failure_phase = 'runtime'
    WHERE id = ? AND status = 'accepted'
  `).run(uncertain ? 'unknown' : 'failed', Date.now(), 'DESKTOP_ADMISSION_UNCONFIRMED', runId)
}

export function createCompositeRun(input: CompositeRunStart): CompositeRunRecord {
  const db = getDb()
  return db.transaction(() => {
    const claimed = db.prepare(`
      UPDATE composite_runs SET status = 'running', started_at = ?, attempt_id = ?
      WHERE id = ? AND status = 'accepted' AND project_id = ? AND capability_id = ?
        AND capability_version = ? AND content_hash = ? AND retry_of IS ?
        AND instance_node_id IS ? AND parent_run_id IS ?
    `).run(
      Date.now(), input.attemptId ?? null, input.id, input.projectId, input.capabilityId,
      input.capabilityVersion, input.contentHash, input.retryOf ?? null, input.instanceNodeId ?? null,
      input.parentRunId ?? null
    )
    // GUI 直接登记；重复认领同一 ID、版本/归属不一致都会触发主键冲突，绝不接管。
    if (!claimed.changes) insertCompositeRun(input, 'running')
    const row = db.prepare('SELECT * FROM composite_runs WHERE id = ?').get(input.id) as RunRow
    return rowToRun(row)
  }).immediate()
}

/** W4 受控重试：落盘 headless 执行的公开输入值（仅公开端口值，不存媒体路径）。 */
export function attachCompositeRunInputs(
  runId: string,
  inputValues: Record<string, unknown>
): boolean {
  return (
    getDb()
      .prepare('UPDATE composite_runs SET input_values = ? WHERE id = ?')
      .run(JSON.stringify(inputValues), runId).changes > 0
  )
}

/** W4 受控重试：标记重试链根运行（运行记录由渲染层创建，握手返回后落盘）。 */
export function attachCompositeRunRetry(runId: string, retryOf: string): boolean {
  return (
    getDb().prepare('UPDATE composite_runs SET retry_of = ? WHERE id = ?').run(retryOf, runId)
      .changes > 0
  )
}

/** W4 受控重试：按重试链根计数（根本身不计入；上限由调用方裁决）。 */
export function countCompositeRetries(rootRunId: string): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS n FROM composite_runs WHERE retry_of = ?')
    .get(rootRunId) as { n: number }
  return row.n
}

/**
 * W4 人工补交：仅 failed/interrupted 的运行可补交；补交后状态 completed 但
 * manual_submission=1 如实标记（不伪造自动成功）。输出值由调用方按公开端口校验后传入。
 */
export function resubmitCompositeRun(input: {
  runId: string
  outputPorts: Array<{ portId: string; kind: string }>
  outputValues: Record<string, unknown>
}): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE composite_runs SET status = 'completed', finished_at = ?, error_code = NULL,
           error_message = NULL, failure_phase = NULL, failure_node_id = NULL, failure_port_id = NULL,
           output_summary = ?, output_values = ?, manual_submission = 1
         WHERE id = ? AND status IN ('failed','interrupted')`
      )
      .run(
        Date.now(),
        JSON.stringify(input.outputPorts.slice(0, 32)),
        JSON.stringify(input.outputValues),
        input.runId
      ).changes > 0
  )
}

interface CompositeAttempt {
  runId: string
  /** 旧台账为 NULL；新的一次领取对应唯一 attemptId，不向外部访问投影公开。 */
  attemptId?: string
}

function ownsCompositeRun(input: CompositeAttempt): boolean {
  return Boolean(getDb().prepare(
    "SELECT 1 FROM composite_runs WHERE id = ? AND status = 'running' AND attempt_id IS ?"
  ).get(input.runId, input.attemptId ?? null))
}

export function recordCompositeRunStep(input: CompositeAttempt & {
  stepKey: string
  nodeType: string
  status: CompositeRunStepRecord['status']
  reason?: string
}): boolean {
  const db = getDb()
  return db.transaction(() => {
    if (!ownsCompositeRun(input)) return false
    const now = Date.now()
    const existing = db.prepare('SELECT * FROM composite_run_steps WHERE run_id = ? AND step_key = ?')
      .get(input.runId, input.stepKey) as StepRow | undefined
    if (existing) {
      if (existing.status !== 'running' || input.status === 'running' || existing.node_type !== input.nodeType)
        return false
      return db.prepare(`
        UPDATE composite_run_steps SET status = ?, finished_at = ?, reason = ?
        WHERE run_id = ? AND step_key = ? AND status = 'running'
      `).run(input.status, now, input.reason ?? null, input.runId, input.stepKey).changes === 1
    }
    // 只允许旧记录补登已结束步骤；新 worker 必须先被准入再执行。
    if (input.attemptId && input.status !== 'running') return false
    return db.prepare(`
      INSERT INTO composite_run_steps(run_id, step_key, node_type, status, started_at, finished_at, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.runId, input.stepKey, input.nodeType, input.status, now,
      input.status === 'running' ? null : now, input.reason ?? null
    ).changes === 1
  }).immediate()
}

export function finishCompositeRun(input: CompositeAttempt & {
  status: Extract<
    CompositeRunStatus,
    'completed' | 'failed' | 'cancelled' | 'interrupted' | 'unknown'
  >
  errorCode?: string
  errorMessage?: string
  failurePhase?: string
  /** W4 失败定位：失败内部节点/端口 ID（只存 ID）。 */
  failureNodeId?: string
  failurePortId?: string
  outputPorts?: Array<{ portId: string; kind: string }>
  outputValues?: Record<string, unknown>
}): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE composite_runs SET status = ?, finished_at = ?, error_code = ?, error_message = ?,
           failure_phase = ?, failure_node_id = ?, failure_port_id = ?, output_summary = ?, output_values = ?
         WHERE id = ? AND attempt_id IS ?
           AND (status = 'running' OR (attempt_id IS NULL AND status = 'waiting-input'))
           AND (? <> 'completed' OR NOT EXISTS (
             SELECT 1 FROM composite_run_steps WHERE run_id = composite_runs.id
             AND status IN ('running','failed','cancelled')
           ))`
      )
      .run(
        input.status,
        Date.now(),
        input.errorCode ?? null,
        input.errorMessage?.slice(0, 500) ?? null,
        input.failurePhase?.slice(0, 40) ?? null,
        input.failureNodeId?.slice(0, 120) ?? null,
        input.failurePortId?.slice(0, 120) ?? null,
        input.outputPorts?.length ? JSON.stringify(input.outputPorts.slice(0, 32)) : null,
        input.outputValues ? JSON.stringify(input.outputValues) : null,
        input.runId,
        input.attemptId ?? null,
        input.status
      ).changes > 0
  )
}

/** AF-07：人工等待——运行停在 waiting-input，记录等待步骤（不伪造完成）。 */
export function waitCompositeRun(input: CompositeAttempt & { stepKey: string }): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE composite_runs SET status = 'waiting-input'
         WHERE id = ? AND attempt_id IS ? AND status = 'running'
           AND NOT EXISTS (SELECT 1 FROM composite_run_steps
             WHERE run_id = composite_runs.id AND status IN ('running','failed','cancelled'))`
      )
      .run(input.runId, input.attemptId ?? null).changes > 0
  )
}

/** AF-07：持久化已完成内部节点的运行结果（续跑回放，跳过重跑）。只存节点结果，不存媒体路径。 */
export function recordCompositeStepOutput(input: CompositeAttempt & {
  nodeId: string
  nodeResult: string | null
  nodeExtra?: string
  humanTask?: string
  nodeRun: unknown
}): boolean {
  const db = getDb()
  return db.transaction(() => {
    if (!ownsCompositeRun(input)) return false
    if (input.attemptId && !db.prepare(
      "SELECT 1 FROM composite_run_steps WHERE run_id = ? AND step_key = ? AND status = 'running'"
    ).get(input.runId, input.nodeId)) return false
    const previous = getCompositeStepOutputs(input.runId, db)
    if (Object.hasOwn(previous, input.nodeId)) return false
    const value = {
      nodeResult: input.nodeResult,
      nodeExtra: input.nodeExtra,
      humanTask: input.humanTask,
      nodeRun: input.nodeRun
    }
    return db.prepare('UPDATE composite_runs SET step_outputs = ? WHERE id = ?')
      .run(JSON.stringify({ ...previous, [input.nodeId]: value }), input.runId).changes === 1
  }).immediate()
}

/** AF-07：读取已完成节点的运行结果回放表。 */
export function getCompositeStepOutputs(
  runId: string,
  db = getDb()
): Record<string, { nodeResult: string | null; nodeExtra?: string; humanTask?: string; nodeRun: unknown }> {
  const row = db.prepare('SELECT step_outputs FROM composite_runs WHERE id = ?').get(runId) as
    { step_outputs: string | null } | undefined
  return row?.step_outputs
    ? (JSON.parse(row.step_outputs) as Record<
        string,
        { nodeResult: string | null; nodeExtra?: string; humanTask?: string; nodeRun: unknown }
      >)
    : {}
}

export function getCompositeRun(runId: string): {
  run: CompositeRunRecord
  steps: CompositeRunStepRecord[]
} | null {
  const row = getDb().prepare('SELECT * FROM composite_runs WHERE id = ?').get(runId) as
    RunRow | undefined
  if (!row) return null
  const steps = getDb()
    .prepare('SELECT * FROM composite_run_steps WHERE run_id = ? ORDER BY started_at ASC')
    .all(runId) as StepRow[]
  return { run: rowToRun(row), steps: steps.map(rowToStep) }
}

export function listCompositeRuns(projectId: string, limit = 20): CompositeRunRecord[] {
  const rows = getDb()
    .prepare('SELECT * FROM composite_runs WHERE project_id = ? ORDER BY started_at DESC LIMIT ?')
    .all(projectId, Math.max(1, Math.min(100, limit))) as RunRow[]
  return rows.map(rowToRun)
}

/** 删除能力前保护历史运行：运行记录仍需要固定版本 manifest 来投影输出。 */
export function countCompositeRunsForCapability(capabilityId: string): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS n FROM composite_runs WHERE capability_id = ?')
    .get(capabilityId) as { n: number }
  return row.n
}

/** 领取同一次运行的续跑权，避免重启时把实际执行中的续跑留在人工等待态。 */
export function beginCompositeResume(input: Pick<
  Parameters<typeof createCompositeRun>[0],
  'id' | 'projectId' | 'capabilityId' | 'capabilityVersion' | 'contentHash' | 'attemptId' | 'resumeWaitRevision'
>): boolean {
  return getDb().prepare(`
    UPDATE composite_runs SET status = 'running', attempt_id = ?
    WHERE id = ? AND project_id = ? AND capability_id = ? AND capability_version = ?
      AND content_hash = ? AND status = 'waiting-input'
      AND NOT EXISTS (SELECT 1 FROM composite_run_steps WHERE run_id = composite_runs.id
        AND status IN ('running','failed','cancelled'))
      AND (attempt_id IS NULL OR (? IS NOT NULL AND attempt_id <> ?))
      AND (SELECT state FROM composite_run_waits WHERE run_id = composite_runs.id
        ORDER BY revision DESC LIMIT 1) = 'satisfied'
      AND ((? IS NULL AND attempt_id IS NULL) OR
        (SELECT MAX(revision) FROM composite_run_waits WHERE run_id = composite_runs.id) = ?)
  `).run(
    input.attemptId ?? null, input.id, input.projectId, input.capabilityId, input.capabilityVersion,
    input.contentHash, input.attemptId ?? null, input.attemptId ?? null,
    input.resumeWaitRevision ?? null, input.resumeWaitRevision ?? null
  ).changes > 0
}

/** App 启动时调用：上次进程遗留的 running 组合明确标为 interrupted，不伪造成功。 */
export function settleInterruptedCompositeRuns(): number {
  return getDb()
    .prepare(
      `UPDATE composite_runs SET status = 'interrupted', finished_at = ?, error_code = 'HOST_RESTARTED',
        error_message = '应用关闭或重启中断了组合运行，请核对后重试'
       WHERE status IN ('accepted','running')
         OR (status = 'waiting-input' AND EXISTS (
           SELECT 1 FROM composite_run_steps WHERE run_id = composite_runs.id AND status = 'running'
         ))`
    )
    .run(Date.now()).changes
}
