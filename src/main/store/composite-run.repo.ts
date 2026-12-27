import { decodeCompositeInputReceipt, encodeCompositeInputReceipt, type CompositeInputReceipt } from '../../shared/composite/input-receipt'
import { getDb } from './db'
import type { CompositeRunReceiptQuery, CompositeRunReceiptRead } from '../../shared/engine/composite-run-contract'
import { getLatestCompositeRunWait } from './composite-run-wait.repo'
import { getVerifiedCompositeVersion } from './composite.repo'
import { flowDeclaredOutputPort } from '../../shared/agent-flow/video-adapter'
import { compositeRuntimeVersion } from '@shared/composite/manifest'
import { compositeValueMatchesPort } from '@shared/composite/runtime'
import { parseStoredNodeValue } from '@shared/engine/values'
import { allowsIndependentFailureWait } from '@shared/composite/policy'
import { OPTIONAL_BRANCH_WAIT, OPTIONAL_BRANCH_WAIT_MESSAGE, PARTIAL_BRANCH_FAILURE, type CompositeResumeWithWarnings } from '@shared/engine/composite-run-contract'
import { validCompositeJson } from '@shared/composite/public-values'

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
  /** A completed required contract, with at least one independently failed branch. */
  partial?: true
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
  failurePublicPortId: string | null
  /** 已产生的公开输出摘要：[{portId, kind}]，不含正文。 */
  outputSummary: Array<{ portId: string; kind: string }>
  /** 运行保存的输出（裸端口 ID）；失败运行的可用结果只允许显式读台账。 */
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
  failure_public_port_id: string | null
  output_summary: string | null
  output_values: string | null
  input_values: string | null
  retry_of: string | null
  manual_submission: number
  created_at: number
}

// Do not materialize step_outputs on record or list reads. Legacy checkpoints
// can exceed the size of all other columns combined by several orders of magnitude.
const RUN_FIELDS = `id, project_id, capability_id, capability_version, content_hash,
  instance_node_id, parent_run_id, status, started_at, finished_at, error_code, error_message,
  failure_phase, failure_node_id, failure_port_id, failure_public_port_id, output_summary,
  output_values, input_values, retry_of, manual_submission, created_at`

const OWNER_FIELDS = 'id, project_id AS projectId, parent_run_id AS parentRunId, instance_node_id AS instanceNodeId'
type RunOwner = Pick<CompositeRunRecord, 'id' | 'projectId' | 'parentRunId' | 'instanceNodeId'>

function readRunOwner(id: string, db: ReturnType<typeof getDb>): RunOwner | undefined {
  return db.prepare(`SELECT ${OWNER_FIELDS} FROM composite_runs WHERE id = ?`).get(id) as
    RunOwner | undefined
}

type CheckpointLayout = 1 | 2
type CheckpointLayoutRow = { checkpoint_layout: CheckpointLayout }
type CompositeCheckpoint = {
  nodeResult: string | null
  nodeExtra?: string
  humanTask?: string
  nodeRun: unknown
}
type StepCheckpointRow = { step_key: string; checkpoint_json: string }

interface StepRow {
  run_id: string
  step_key: string
  node_type: string
  status: string
  confirmed_failure: number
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
    ...(row.status === 'completed' && row.error_code === PARTIAL_BRANCH_FAILURE
      ? { partial: true as const }
      : {}),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    failurePhase: row.failure_phase ?? null,
    failureNodeId: row.failure_node_id ?? null,
    failurePortId: row.failure_port_id ?? null,
    failurePublicPortId: row.failure_public_port_id ?? null,
    outputSummary: parseOutputSummary(row.output_summary),
    outputValues: parseOutputValues(row.output_values),
    inputValues: decodeCompositeInputReceipt(row.input_values).values,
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
  // The rollback switch only affects new runs. In-flight and resumed work keep their layout.
  const layout: CheckpointLayout =
    process.env.CANVAS_COMPOSITE_CHECKPOINT_LAYOUT === 'legacy' ? 1 : 2
  getDb()
    .prepare(
      `INSERT INTO composite_runs
       (id, project_id, capability_id, capability_version, content_hash,
        instance_node_id, parent_run_id, retry_of, input_values, status, started_at, created_at,
        attempt_id, checkpoint_layout)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
      input.inputValues ? encodeCompositeInputReceipt(input.inputValues) : null,
      status,
      now,
      now,
      input.attemptId ?? null,
      layout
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

/** Match the exact command run, project and target, never just a mutable canvas node ID. */
export function compositeCommandOwnerStopped(
  run: Pick<CompositeRunRecord, 'projectId' | 'parentRunId' | 'instanceNodeId'>,
  db = getDb()
): boolean {
  if (!run.parentRunId || !run.instanceNodeId) return false
  return Boolean(db.prepare(`
    SELECT 1
    FROM flow_commands c
    LEFT JOIN flow_coordination_runs p
      ON p.project_id=c.project_id
      AND p.task_id=COALESCE(json_extract(c.command_json, '$.parentCoordinatorTaskId'), c.task_id)
    LEFT JOIN flow_agent_tasks a ON a.project_id=c.project_id AND a.task_id=c.task_id
    WHERE c.project_id=? AND c.run_id=? AND c.target_node_id=?
      AND (json_extract(p.body_json, '$.state') IN ('cancelled','failed','completed')
        OR a.state IN ('cancelled','failed','completed'))
    LIMIT 1
  `).get(run.projectId, run.parentRunId, run.instanceNodeId))
}

export function cancelWaitingCompositeRun(runId: string, projectId: string, db = getDb()): boolean {
  return db.transaction(() => {
    const changed = db.prepare(`
      UPDATE composite_runs SET status='cancelled', finished_at=?, error_code='COMPOSITE_WAIT_REVOKED',
        error_message='本次人工待办已撤回'
      WHERE id=? AND project_id=? AND status='waiting-input'
    `).run(Date.now(), runId, projectId).changes
    if (!changed) return false
    db.prepare("UPDATE composite_run_waits SET state='cancelled' WHERE run_id=? AND state='open'")
      .run(runId)
    return true
  }).immediate()
}

export function cancelCoordinatorCompositeWaits(
  db: ReturnType<typeof getDb>,
  projectId: string,
  taskId: string
): CompositeRunRecord[] {
  const rows = db.prepare(`
    SELECT DISTINCT r.* FROM composite_runs r
    JOIN flow_commands c ON c.project_id=r.project_id AND c.run_id=r.parent_run_id
      AND c.target_node_id=r.instance_node_id
    WHERE r.project_id=? AND r.status='waiting-input'
      AND json_extract(c.command_json, '$.parentCoordinatorTaskId')=?
  `).all(projectId, taskId) as RunRow[]
  return rows.map(rowToRun).filter((run) => cancelWaitingCompositeRun(run.id, projectId, db))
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
    if (compositeCommandOwnerStopped({
      projectId: input.projectId, parentRunId: input.parentRunId ?? null,
      instanceNodeId: input.instanceNodeId ?? null
    }, db)) throw new Error('COMPOSITE_WAIT_REVOKED')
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
    const row = db.prepare(`SELECT ${RUN_FIELDS} FROM composite_runs WHERE id = ?`).get(input.id) as RunRow
    return rowToRun(row)
  }).immediate()
}

export function readCompositeInputReceipt(runId: string): CompositeInputReceipt {
  const row = getDb().prepare('SELECT input_values FROM composite_runs WHERE id = ?').get(runId) as
    {input_values: string | null} | undefined
  return row ? decodeCompositeInputReceipt(row.input_values) : {format:'invalid', values:null}
}

/** W4 受控重试：落盘 headless 执行的公开输入值（仅公开端口值，不存媒体路径）。 */
export function attachCompositeRunInputs(
  runId: string,
  inputValues: Record<string, unknown>
): boolean {
  return (
    getDb()
      .prepare('UPDATE composite_runs SET input_values = ? WHERE id = ? AND input_values IS NULL')
      .run(encodeCompositeInputReceipt(inputValues), runId).changes > 0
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
interface CompositeTerminalSnapshot {
  attemptId: string | null
  status: 'failed' | 'interrupted'
  finishedAt: number | null
}

/** Capture the exact terminal incarnation that the human is being asked to replace. */
export function compositeTerminalSnapshot(runId: string): CompositeTerminalSnapshot | null {
  const row = getDb().prepare(`
    SELECT attempt_id AS attemptId, status, finished_at AS finishedAt
    FROM composite_runs WHERE id=? AND status IN ('failed','interrupted')
  `).get(runId) as CompositeTerminalSnapshot | undefined
  return row ?? null
}

export function resubmitCompositeRun(input: {
  runId: string
  outputPorts: Array<{ portId: string; kind: string }>
  outputValues: Record<string, unknown>
  expected?: CompositeTerminalSnapshot
}): boolean {
  const db = getDb()
  return db.transaction(() => {
    const now = Date.now()
    const changed = db.prepare(
      `UPDATE composite_runs SET status = 'completed', finished_at = ?, error_code = NULL,
         error_message = NULL, failure_phase = NULL, failure_node_id = NULL, failure_port_id = NULL,
         failure_public_port_id = NULL, output_summary = ?, output_values = ?, manual_submission = 1
       WHERE id = ? AND status IN ('failed','interrupted')
         AND (? IS NULL OR (status=? AND attempt_id IS ? AND finished_at IS ?))`
    ).run(
      now,
      JSON.stringify(input.outputPorts.slice(0, 32)),
      JSON.stringify(input.outputValues),
      input.runId,
      input.expected?.status ?? null,
      input.expected?.status ?? null,
      input.expected?.attemptId ?? null,
      input.expected?.finishedAt ?? null
    ).changes
    if (changed) {
      // The new delivery was explicitly approved, not evidence that an in-flight
      // effect was recalled or that the original executor ever completed.
      settleUnconfirmedCompositeSteps(input.runId, 'failed', now, db)
    }
    return changed > 0
  }).immediate()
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
  confirmedFailure?: boolean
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
        UPDATE composite_run_steps SET status = ?, finished_at = ?, reason = ?, confirmed_failure = ?
        WHERE run_id = ? AND step_key = ? AND status = 'running'
      `).run(input.status, now, input.reason ?? null,
        input.attemptId && input.status === 'failed' && input.confirmedFailure === true ? 1 : 0,
        input.runId, input.stepKey).changes === 1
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

function settleUnconfirmedCompositeSteps(
  runId: string,
  status: 'failed' | 'cancelled',
  now: number,
  db: ReturnType<typeof getDb>
): void {
  db.prepare(`
    UPDATE composite_run_steps SET status=?, finished_at=?, reason=COALESCE(reason,?)
    WHERE run_id=? AND status='running'
  `).run(status, now, 'STEP_OUTCOME_UNCONFIRMED', runId)
}

/**
 * Preserve the old completed guard. Only continue-mode with a valid fixed version,
 * real unsuccessful step, and validated outputs may opt into partial completion.
 */
function validatesPartialRun(
  input: CompositeAttempt & {
    failureNodeId?: string
    outputValues?: Record<string, unknown>
  },
  completed: boolean
): boolean {
  const detail = getCompositeRun(input.runId)
  const version = detail && getVerifiedCompositeVersion(detail.run.capabilityId, detail.run.capabilityVersion)
  if (!detail || !version || version.contentHash !== detail.run.contentHash) return false
  const manifest = version.manifest
  if (compositeRuntimeVersion(manifest) !== 2 ||
      manifest.executionPolicy?.onBranchFailure !== 'continue') return false
  const steps = new Map(detail.steps.map((step) => [step.stepKey, step.status]))
  if (steps.get(input.failureNodeId ?? '') !== 'failed' &&
      steps.get(input.failureNodeId ?? '') !== 'cancelled') return false
  const outputs = input.outputValues
  if (!outputs || Object.keys(outputs).length === 0) return false
  const checkpoint = getCompositeStepOutputs(input.runId)
  for (const [id, raw] of Object.entries(outputs)) {
    const port = manifest.outputs.find((output) => output.id === id)
    const value = parseStoredNodeValue(JSON.stringify(raw))
    if (!port || !value || !compositeValueMatchesPort(value, port.type) ||
        steps.get(port.source.nodeId) !== 'completed' ||
        !Object.hasOwn(checkpoint, port.source.nodeId)) return false
    if (value.kind === 'json' && !validCompositeJson(port, value.data)) return false
  }
  return !completed || manifest.outputs.every((output) => !output.required || Object.hasOwn(outputs, output.id))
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
  failurePublicPortId?: string
  outputPorts?: Array<{ portId: string; kind: string }>
  outputValues?: Record<string, unknown>
}): boolean {
  const db = getDb()
  const partial = input.status === 'completed' && input.errorCode === PARTIAL_BRANCH_FAILURE
  const outputCheck = partial || (input.status === 'failed' && input.outputValues !== undefined)
  return db.transaction(() => {
    if (outputCheck && (!ownsCompositeRun(input) || !validatesPartialRun(input, partial)))
      return false
    const now = Date.now()
    const changed = db.prepare(
        `UPDATE composite_runs SET status = ?, finished_at = ?, error_code = ?, error_message = ?,
           failure_phase = ?, failure_node_id = ?, failure_port_id = ?, failure_public_port_id = ?,
           output_summary = ?, output_values = ?
         WHERE id = ? AND attempt_id IS ?
           AND (status = 'running' OR (attempt_id IS NULL AND status = 'waiting-input'))
           AND (? <> 'completed' OR NOT EXISTS (
             SELECT 1 FROM composite_run_steps WHERE run_id = composite_runs.id
             AND (status = 'running' OR (? = 0 AND status IN ('failed','cancelled')))
           ))`
      )
      .run(
        input.status,
        now,
        input.errorCode ?? null,
        input.errorMessage?.slice(0, 500) ?? null,
        input.failurePhase?.slice(0, 40) ?? null,
        input.failureNodeId?.slice(0, 120) ?? null,
        input.failurePortId?.slice(0, 120) ?? null,
        input.failurePublicPortId?.slice(0, 120) ?? null,
        input.outputPorts?.length ? JSON.stringify(input.outputPorts.slice(0, 32)) : null,
        input.outputValues ? JSON.stringify(input.outputValues) : null,
        input.runId,
        input.attemptId ?? null,
        input.status,
        partial ? 1 : 0
      ).changes
    if (changed && (input.status === 'failed' || input.status === 'cancelled')) {
      // A missing receipt must never strand a running child inside a terminal run.
      // This records local settlement only, not an upstream cancellation/refund.
      settleUnconfirmedCompositeSteps(input.runId, input.status, now, db)
    }
    return changed > 0
  }).immediate()
}

/** Validate branch failures against the pinned publication, never a caller-supplied graph.
 * An empty array means a clean ledger; null means ambiguous or non-recoverable work. */
function waitFailures(runId: string, stepKey: string): string[] | null {
  const db = getDb()
  const rows = db.prepare(`SELECT step_key, status, node_type, finished_at, confirmed_failure FROM composite_run_steps
    WHERE run_id=? AND status NOT IN ('completed','skipped') ORDER BY step_key`)
    .all(runId) as Pick<StepRow, 'step_key' | 'status' | 'node_type' | 'finished_at' | 'confirmed_failure'>[]
  if (!rows.length) return []
  if (rows.some(row => row.status !== 'failed' || row.finished_at === null || row.confirmed_failure !== 1)) return null
  const run = db.prepare('SELECT capability_id, capability_version, content_hash FROM composite_runs WHERE id=?')
    .get(runId) as Pick<RunRow, 'capability_id' | 'capability_version' | 'content_hash'> | undefined
  if (!run) return null
  const version = getVerifiedCompositeVersion(run.capability_id, run.capability_version)
  if (!version || version.contentHash !== run.content_hash) return null
  const nodeTypes = new Map(version.manifest.graph.nodes.map(node => [node.id, node.nodeType]))
  const keys = rows.map(row => row.step_key)
  return rows.every(row => nodeTypes.get(row.step_key) === row.node_type) &&
    allowsIndependentFailureWait(version.manifest, stepKey, keys) ? keys : null
}

/** Exact wait marker, version and durable receipts are all required to carry warnings. */
export function recoverableWaitFailures(runId: string, stepKey: string): string[] | null {
  const marker = getDb().prepare('SELECT status, error_code FROM composite_runs WHERE id=?').get(runId) as
    Pick<RunRow, 'status' | 'error_code'> | undefined
  const keys = waitFailures(runId, stepKey)
  if (!keys?.length) return keys
  return marker?.status === 'waiting-input' && marker.error_code === OPTIONAL_BRANCH_WAIT ? keys : null
}

export function waitCompositeRun(input: CompositeAttempt & { stepKey: string; confirmedFailedKeys?: string[] }): boolean {
  const db = getDb()
  return db.transaction(() => {
    const run = readRunOwner(input.runId, db)
    if (!run || compositeCommandOwnerStopped(run, db)) return false
    const failed = waitFailures(input.runId, input.stepKey)
    if (failed === null || (input.confirmedFailedKeys !== undefined && !Array.isArray(input.confirmedFailedKeys))) return false
    const requested = new Set(input.confirmedFailedKeys ?? [])
    if (failed.length !== requested.size || failed.some(key => !requested.has(key))) return false
    return db.prepare(
      `UPDATE composite_runs SET status='waiting-input', error_code=?, error_message=?, failure_phase=?, failure_node_id=?
       WHERE id=? AND attempt_id IS ? AND status='running'`
    ).run(failed.length ? OPTIONAL_BRANCH_WAIT : null, failed.length ? OPTIONAL_BRANCH_WAIT_MESSAGE : null,
      failed.length ? 'step' : null, failed[0] ?? null, input.runId, input.attemptId ?? null).changes === 1
  }).immediate()
}

type CompositeDatabase = ReturnType<typeof getDb>

function parseCheckpointJson<T>(value: string): T {
  try {
    return JSON.parse(value) as T
  } catch {
    // JSON.parse errors can include private output content; preserve a safe failure.
    throw new Error('COMPOSITE_CHECKPOINT_INVALID')
  }
}

function legacyCheckpoints(runId: string, db: CompositeDatabase): Record<string, CompositeCheckpoint> {
  const row = db.prepare('SELECT step_outputs FROM composite_runs WHERE id = ?').get(runId) as
    { step_outputs: string | null } | undefined
  return row?.step_outputs ? parseCheckpointJson<Record<string, CompositeCheckpoint>>(row.step_outputs) : {}
}

function checkpoint(
  runId: string,
  stepKey: string,
  layout: CheckpointLayout,
  db: CompositeDatabase
): CompositeCheckpoint | null {
  if (layout === 2) {
    const row = db.prepare(`
      SELECT checkpoint_json FROM composite_run_step_outputs WHERE run_id = ? AND step_key = ?
    `).get(runId, stepKey) as Pick<StepCheckpointRow, 'checkpoint_json'> | undefined
    return row ? parseCheckpointJson<CompositeCheckpoint>(row.checkpoint_json) : null
  }
  const map = legacyCheckpoints(runId, db)
  return Object.hasOwn(map, stepKey) ? map[stepKey] : null
}

/** AF-07：持久化已完成内部节点的运行结果（续跑回放，跳过重跑）。只存节点结果，不存媒体路径。 */
export function recordCompositeStepOutput(input: CompositeAttempt & CompositeCheckpoint & {
  nodeId: string
}): boolean {
  const db = getDb()
  return db.transaction(() => {
    const run = db.prepare(`
      SELECT checkpoint_layout FROM composite_runs WHERE id = ? AND status = 'running' AND attempt_id IS ?
    `).get(input.runId, input.attemptId ?? null) as CheckpointLayoutRow | undefined
    if (!run) return false
    if (input.attemptId && !db.prepare(
      "SELECT 1 FROM composite_run_steps WHERE run_id = ? AND step_key = ? AND status = 'running'"
    ).get(input.runId, input.nodeId)) return false
    const value: CompositeCheckpoint = {
      nodeResult: input.nodeResult,
      nodeExtra: input.nodeExtra,
      humanTask: input.humanTask,
      nodeRun: input.nodeRun
    }
    if (run.checkpoint_layout === 2) {
      const duplicate = db.prepare(
        'SELECT 1 FROM composite_run_step_outputs WHERE run_id = ? AND step_key = ?'
      ).get(input.runId, input.nodeId)
      if (duplicate) return false
      // Acknowledgement, admission guard and uniqueness hold under the same write transaction.
      // Lost responses may be reconciled, but must never rewrite this checkpoint.
      return db.prepare(`
        INSERT INTO composite_run_step_outputs (run_id, step_key, checkpoint_json)
        VALUES (?, ?, ?)
        ON CONFLICT(run_id, step_key) DO NOTHING
      `).run(input.runId, input.nodeId, JSON.stringify(value)).changes === 1
    }
    const previous = legacyCheckpoints(input.runId, db)
    if (Object.hasOwn(previous, input.nodeId)) return false
    return db.prepare('UPDATE composite_runs SET step_outputs = ? WHERE id = ?')
      .run(JSON.stringify({ ...previous, [input.nodeId]: value }), input.runId).changes === 1
  }).immediate()
}

/** AF-07：读取已完成内部节点的运行结果。按原提交顺序重建旧 DTO。 */
export function getCompositeStepOutputs(
  runId: string,
  db = getDb()
): Record<string, CompositeCheckpoint> {
  // Include classification and materialization in one SQLite read snapshot.
  return db.transaction(() => {
    const run = db.prepare('SELECT checkpoint_layout FROM composite_runs WHERE id = ?')
      .get(runId) as CheckpointLayoutRow | undefined
    if (!run) return {}
    if (run.checkpoint_layout === 1) return legacyCheckpoints(runId, db)
    const rows = db.prepare(`
      SELECT step_key, checkpoint_json FROM composite_run_step_outputs WHERE run_id = ? ORDER BY write_order
    `).raw().all(runId) as Array<[stepKey: string, serialized: string]>
    const result: Record<string, CompositeCheckpoint> = {}
    for (const [key, serialized] of rows) {
      const value = parseCheckpointJson<CompositeCheckpoint>(serialized)
      // Match Object.fromEntries for any persisted step key, without a second array of entries.
      if (key === '__proto__') {
        Object.defineProperty(result, key, { value, enumerable: true, writable: true, configurable: true })
      } else result[key] = value
    }
    return result
  })()
}

export function getCompositeRun(runId: string): {
  run: CompositeRunRecord
  steps: CompositeRunStepRecord[]
} | null {
  const row = getDb().prepare(`SELECT ${RUN_FIELDS} FROM composite_runs WHERE id = ?`).get(runId) as
    RunRow | undefined
  if (!row) return null
  const steps = getDb()
    .prepare('SELECT * FROM composite_run_steps WHERE run_id = ? ORDER BY started_at ASC')
    .all(runId) as StepRow[]
  return { run: rowToRun(row), steps: steps.map(rowToStep) }
}

interface CompositeWaitingFor {
  internalNodeId: string
  reason: 'HUMAN_INPUT_REQUIRED' | 'HUMAN_INPUT_SUBMITTED'
  revision: number
  state: 'open' | 'satisfied'
  outputType?: 'text' | 'json' | 'image' | 'video'
  portId?: string
}

/** Safe public, read-only description of the current expected input; never return its value. */
export function projectCompositeWaitingFor(run: CompositeRunRecord): CompositeWaitingFor | undefined {
  if (run.status !== 'waiting-input' || compositeCommandOwnerStopped(run)) return undefined
  const wait = getLatestCompositeRunWait(run.id)
  if (wait?.kind !== 'human' || !wait.stepKey || (wait.state !== 'open' && wait.state !== 'satisfied'))
    return undefined
  const field = wait.fields.find((item) => item.fieldId === 'result')
  // Published definition takes precedence over older wait rows that always recorded text.
  const published = getVerifiedCompositeVersion(run.capabilityId, run.capabilityVersion)
  const node = published?.contentHash === run.contentHash
    ? published.manifest.graph.nodes.find((item) => item.id === wait.stepKey)
    : undefined
  const outputPort = node?.nodeType === 'human-task' ? flowDeclaredOutputPort(node.nodeType, node.config) : null
  const portId = outputPort ?? field?.target?.portId
  const type = outputPort?.slice(4) ?? field?.type
  return {
    internalNodeId: wait.stepKey,
    reason: wait.state === 'open' ? 'HUMAN_INPUT_REQUIRED' : 'HUMAN_INPUT_SUBMITTED',
    revision: wait.revision,
    state: wait.state,
    ...(portId ? { portId } : {}),
    ...(type === 'text' || type === 'json' || type === 'image' || type === 'video' ? { outputType: type } : {})
  }
}

export function readCompositeReceipt(input: CompositeRunReceiptQuery): CompositeRunReceiptRead | null {
  const db = getDb()
  return db.transaction(() => {
    const row = db.prepare(`
      SELECT id, status, output_values, error_code, checkpoint_layout FROM composite_runs WHERE id=? AND attempt_id=?
    `).get(input.runId, input.attemptId) as
      | (Pick<RunRow, 'id' | 'status' | 'output_values' | 'error_code'> & CheckpointLayoutRow)
      | undefined
    if (!row) return null
    const step = input.stepKey ? db.prepare(
      'SELECT * FROM composite_run_steps WHERE run_id=? AND step_key=?'
    ).get(input.runId, input.stepKey) as StepRow | undefined : undefined
    const saved = input.stepKey ? checkpoint(input.runId, input.stepKey, row.checkpoint_layout, db) : null
    const wait = row.status === 'waiting-input' ? getLatestCompositeRunWait(input.runId) : null
    return {
      run: { id: row.id, status: row.status, outputValues: parseOutputValues(row.output_values), errorCode: row.error_code },
      step: step ? { status: step.status, nodeType: step.node_type, ...(step.confirmed_failure === 1 ? { confirmedFailure: true } : {}) } : null,
      checkpoint: saved,
      wait: wait ? { stepKey: wait.stepKey, revision: wait.revision, state: wait.state } : null
    }
  })()
}

export function listCompositeRuns(projectId: string, limit = 20): CompositeRunRecord[] {
  const rows = getDb()
    .prepare(`SELECT ${RUN_FIELDS} FROM composite_runs WHERE project_id = ? ORDER BY started_at DESC LIMIT ?`)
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
export function claimCompositeResume(input: Pick<
  Parameters<typeof createCompositeRun>[0],
  'id' | 'projectId' | 'capabilityId' | 'capabilityVersion' | 'contentHash' | 'attemptId' | 'resumeWaitRevision'
> & { supportsFailedStepReplay?: boolean }): boolean | CompositeResumeWithWarnings {
  const db = getDb()
  return db.transaction(() => {
    const run = readRunOwner(input.id, db)
    if (!run || compositeCommandOwnerStopped(run, db)) return false
    const wait = getLatestCompositeRunWait(input.id)
    const failed = recoverableWaitFailures(input.id, wait?.stepKey ?? '')
    if (failed === null || (failed.length && (input.supportsFailedStepReplay !== true || !wait?.stepKey || wait.kind !== 'human' ||
      !input.attemptId || input.resumeWaitRevision !== wait.revision))) return false
    const claimed = db.prepare(`
    UPDATE composite_runs SET status = 'running', attempt_id = ?, finished_at = NULL,
      error_code = NULL, error_message = NULL, failure_phase = NULL, failure_node_id = NULL,
      failure_port_id = NULL, failure_public_port_id = NULL
    WHERE id = ? AND project_id = ? AND capability_id = ? AND capability_version = ?
      AND content_hash = ?
      AND (status = 'waiting-input' OR (status = 'interrupted' AND error_code = 'HOST_RESTARTED'))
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
    return claimed && failed.length && wait?.stepKey && input.attemptId
      ? { claimed: true as const, runId: input.id, attemptId: input.attemptId, contentHash: input.contentHash,
          revision: wait.revision, stepKey: wait.stepKey, failedSteps: failed }
      : claimed
  }).immediate()
}

/** Boolean compatibility for clean/legacy callers; IPC always returns the full claim. */
export function beginCompositeResume(input: Parameters<typeof claimCompositeResume>[0]): boolean {
  return claimCompositeResume({ ...input, supportsFailedStepReplay: false }) === true
}

/** App 启动时调用：上次进程遗留的 running 组合明确标为 interrupted，不伪造成功。 */
export function settleInterruptedCompositeRuns(): number {
  const db = getDb()
  return db.transaction(() => {
    // Reconcile orphaned waits left by older builds, without reopening a revoked gate.
    const waiting = db.prepare(
      `SELECT ${OWNER_FIELDS} FROM composite_runs WHERE status='waiting-input' AND parent_run_id IS NOT NULL`
    ).all() as RunOwner[]
    for (const run of waiting) {
      if (compositeCommandOwnerStopped(run, db)) cancelWaitingCompositeRun(run.id, run.projectId, db)
    }
    return db.prepare(
      `UPDATE composite_runs SET status = 'interrupted', finished_at = ?, error_code = 'HOST_RESTARTED',
        error_message = '应用关闭或重启中断了组合运行，请核对后重试'
       WHERE status IN ('accepted','running')
         OR (status = 'waiting-input' AND EXISTS (
           SELECT 1 FROM composite_run_steps WHERE run_id = composite_runs.id
             AND (status NOT IN ('completed','skipped','failed') OR
               (status='failed' AND (confirmed_failure<>1 OR COALESCE(composite_runs.error_code,'')<>?)))
         ))`
    )
    .run(Date.now(), OPTIONAL_BRANCH_WAIT).changes
  }).immediate()
}
