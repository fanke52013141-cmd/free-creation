import { z } from 'zod'

const identifier = z.string().min(1).max(160)

/** 外部 Run 的执行计划步骤状态。`dispatching` 只能由主进程在真实提交边界写入。 */
export const RUN_STEP_STATES = [
  'pending',
  'dispatching',
  'submitted',
  'succeeded',
  'failed',
  'unknown',
  'skipped',
  'aborted-before-dispatch'
] as const
export type RunStepState = (typeof RUN_STEP_STATES)[number]
export const runStepStateSchema = z.enum(RUN_STEP_STATES)

export const RUN_RECOVERY_KINDS = [
  'image.generate',
  'image.edit',
  'speech.synthesize',
  'video.generate'
] as const
export type RunRecoveryKind = (typeof RUN_RECOVERY_KINDS)[number]
export const runRecoveryKindSchema = z.enum(RUN_RECOVERY_KINDS)

const runStateSchema = z.enum([
  'accepted',
  'running',
  'cancel-requested',
  'completed',
  'failed',
  'cancelled',
  'handed-off'
])

const providerCallSchema = z
  .object({
    gatewayTaskId: identifier,
    kind: z.string().min(1).max(80),
    providerId: identifier,
    modelId: identifier,
    providerTaskId: identifier.optional()
  })
  .strict()

export const runStepDto = z
  .object({
    stepId: identifier,
    nodeId: identifier,
    nodeType: z.string().min(1).max(80),
    ordinal: z.number().int().min(0).max(100000),
    status: runStepStateSchema,
    errorCode: z.string().max(100).nullable(),
    calls: z.array(providerCallSchema).max(200)
  })
  .strict()
export type RunStepDto = z.infer<typeof runStepDto>

export const recoveryPrecheckInput = z
  .object({
    projectId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    taskId: z.string().regex(/^[a-zA-Z0-9_:-]{1,160}$/)
  })
  .strict()
export type RecoveryPrecheckInput = z.infer<typeof recoveryPrecheckInput>

const recoverableStepSchema = z
  .object({
    stepId: identifier,
    nodeId: identifier,
    kind: runRecoveryKindSchema,
    gatewayTaskId: identifier,
    providerId: identifier,
    modelId: identifier,
    providerTaskId: identifier
  })
  .strict()
const manualStepSchema = z
  .object({
    stepId: identifier,
    nodeId: identifier,
    code: z.literal('MANUAL_RECONCILIATION_REQUIRED')
  })
  .strict()
const stepCountsSchema = z
  .object({
    total: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    dispatching: z.number().int().nonnegative(),
    submitted: z.number().int().nonnegative(),
    succeeded: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    abortedBeforeDispatch: z.number().int().nonnegative()
  })
  .strict()

export const recoveryPrecheckOutput = z
  .object({
    projectId: identifier,
    taskId: identifier,
    state: runStateSchema,
    error: z.string().max(100).nullable(),
    planAvailable: z.boolean(),
    attempt: z.number().int().nonnegative(),
    recoveryRevision: z.number().int().nonnegative(),
    checkedAt: z.number().int(),
    counts: stepCountsSchema,
    steps: z.array(runStepDto).max(1000),
    recoverable: z.array(recoverableStepSchema).max(1000),
    manual: z.array(manualStepSchema).max(1000),
    recommended: z.enum(['none', 'run.recover', 'manual_reconciliation'])
  })
  .strict()
export type RecoveryPrecheckOutput = z.infer<typeof recoveryPrecheckOutput>

export const recoverRunInput = recoveryPrecheckInput
export type RecoverRunInput = z.infer<typeof recoverRunInput>

const recoveredSchema = z
  .object({
    stepId: identifier,
    nodeId: identifier,
    kind: runRecoveryKindSchema,
    mediaId: identifier.optional()
  })
  .strict()
const pendingSchema = z
  .object({
    stepId: identifier,
    nodeId: identifier,
    kind: runRecoveryKindSchema,
    providerTaskId: identifier
  })
  .strict()
const failedSchema = z
  .object({
    stepId: identifier,
    nodeId: identifier,
    kind: runRecoveryKindSchema,
    errorCode: z.string().min(1).max(100)
  })
  .strict()
const blockedSchema = z
  .object({
    stepId: identifier,
    nodeId: identifier,
    kind: runRecoveryKindSchema,
    errorCode: z.string().min(1).max(100)
  })
  .strict()

export const recoverRunOutput = z
  .object({
    projectId: identifier,
    taskId: identifier,
    state: runStateSchema,
    attempt: z.number().int().nonnegative(),
    recoveryRevision: z.number().int().nonnegative(),
    checkedAt: z.number().int(),
    outcome: z.enum([
      'recovered',
      'partial',
      'pending',
      'failed',
      'blocked',
      'manual_reconciliation_required',
      'nothing_to_recover'
    ]),
    recovered: z.array(recoveredSchema).max(1000),
    pending: z.array(pendingSchema).max(1000),
    failed: z.array(failedSchema).max(1000),
    blocked: z.array(blockedSchema).max(1000),
    manual: z.array(manualStepSchema).max(1000),
    steps: z.array(runStepDto).max(1000)
  })
  .strict()
export type RecoverRunOutput = z.infer<typeof recoverRunOutput>

/**
 * 续跑失败/取消的外部任务：沿用原 taskId 增加 attempt，只跳过已成功且有持久输出的步骤。
 * expectedGraphVersion 与 expectedRecoveryRevision 必须来自最新预检；任何写入变更后都会失配。
 */
export const resumeRunInput = recoveryPrecheckInput
  .extend({
    expectedGraphVersion: z.number().int().nonnegative(),
    expectedRecoveryRevision: z.number().int().nonnegative(),
    confirmPaidRerun: z.boolean().default(false)
  })
  .strict()
export type ResumeRunInput = z.infer<typeof resumeRunInput>

const resumeStepSchema = z
  .object({
    stepId: identifier,
    nodeId: identifier
  })
  .strict()

export const resumeRunOutput = z
  .object({
    projectId: identifier,
    taskId: identifier,
    accepted: z.literal(true),
    mode: z.enum(['single', 'subgraph', 'canvas']),
    state: z.enum(['running', 'completed', 'failed', 'cancelled', 'handed-off']),
    attempt: z.number().int().min(2),
    recoveryRevision: z.number().int().min(1),
    reusedSteps: z.array(resumeStepSchema).max(1000),
    rerunSteps: z.array(resumeStepSchema).max(1000),
    checkedAt: z.number().int()
  })
  .strict()
export type ResumeRunOutput = z.infer<typeof resumeRunOutput>

/** Renderer 只报告节点结果；真实派发/提交状态仅由主进程网关边界推进。 */
export const runStepReportSchema = z
  .object({
    taskId: z.string().regex(/^[a-zA-Z0-9_:-]{1,160}$/),
    projectId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    nodeId: z.string().min(1).max(180),
    status: z.enum(['succeeded', 'failed', 'skipped', 'aborted-before-dispatch']),
    errorCode: z.string().max(100).optional()
  })
  .strict()
export type RunStepReport = z.infer<typeof runStepReportSchema>
