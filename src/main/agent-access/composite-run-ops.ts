import { bindHeadlessImageInputs } from '../media/headless-image-inputs'
import { randomUUID } from 'node:crypto'
import { serializeCompositeInputEntries } from '../../shared/engine/composite-run-contract'
import { resolveCompositeReceiptKeys, type CompositeInputReceipt } from '../../shared/composite/input-receipt'
import type { CompositeManifest } from '../../shared/composite/manifest'
import { validateStoredCompositeRuntime } from './composite-runtime-version'
import { HumanTaskNodeConfigSchema, HumanTaskValueSchema } from '../../shared/agent-flow/node-contracts'
import { validCompositeJson } from '../../shared/composite/public-values'
import { getDb } from '../store/db'
import { getCompositeCapability, getVerifiedCompositeVersion } from '../store/composite.repo'
import {
  readCompositeInputReceipt,
  reserveCompositeRun,
  settleCompositeReservation,
  getCompositeRun,
  getCompositeStepOutputs,
  compositeCommandOwnerStopped,
  compositeTerminalSnapshot,
  projectCompositeWaitingFor,
  recoverableWaitFailures,
  resubmitCompositeRun
} from '../store/composite-run.repo'
import {
  getLatestCompositeRunWait,
  getSatisfiedHumanSubmissions,
  satisfyCompositeRunWait
} from '../store/composite-run-wait.repo'
import { getMediaAsset } from '../store/media.repo'
import { AccessFailure, type AccessDiagnosticsContext } from './access-failure'
import { normalizeCompositeOutputPortId, projectCompositeRunRecord } from './composite-ops'
import { DesktopAccessError, type AccessDesktop } from './desktop'
import { previewValue, requestHumanDecision } from './human-decision'

export interface CompositeRunOpsContext {
  activeProjectId: () => string | null
  desktop?: AccessDesktop
  /** Atomically associate an optional reservation with the pending external receipt. */
  bindReservation?: (runId: string, reserve: () => number | null) => number | null
}

async function requireCompositeWorkbench(ctx: CompositeRunOpsContext): Promise<AccessDesktop> {
  if (!ctx.desktop || !(await ctx.desktop.probeWorkbench?.()))
    throw new AccessFailure('DESKTOP_UNAVAILABLE', 'desktop-ownership',
      'Open the Free Creation workbench and enable local Agent access. No source project tab is required.')
  return ctx.desktop
}

function reserveExternalCompositeRun(
  ctx: CompositeRunOpsContext,
  input: Parameters<typeof reserveCompositeRun>[0]
): number | null {
  const reserve = (): number | null => reserveCompositeRun(input)
  return ctx.bindReservation ? ctx.bindReservation(input.id, reserve) : reserve()
}

function restoreCompositeInputs(
  receipt: CompositeInputReceipt, manifest: CompositeManifest
): { entries: Array<{portId:string; value:unknown}>; values:Record<string, unknown> } {
  const resolved = resolveCompositeReceiptKeys(receipt, manifest.inputs.map(({ id }) => id))
  if (!resolved.ok) throw new AccessFailure(resolved.code, 'precheck', 'composite-input-receipt')
  const entries: Array<{portId:string; value:unknown}> = []
  const stored: Array<{portId:string; value:unknown}> = []
  for (const [portId, raw] of resolved.entries) {
    const input = manifest.inputs.find((candidate) => portId === 'in-' + candidate.id)!
    const values = Array.isArray(raw) ? raw : [raw]
    if (!values.length || (Array.isArray(raw) && input.cardinality !== 'many'))
      throw new AccessFailure('INVALID_INPUT', 'precheck', 'composite-input-cardinality')
    for (const item of values) {
      const value = receipt.format === 'legacy' && typeof item === 'string' &&
        (input.type === 'text' || input.type === 'markdown') ? { kind: input.type, text: item } : item
      if (!value || typeof value !== 'object' || !('kind' in value))
        throw new AccessFailure('INVALID_INPUT', 'precheck', 'composite-input-value')
      const kind = value.kind
      if (kind === 'text' || kind === 'markdown') {
        if (!['text','markdown','any'].includes(input.type) || !('text' in value) || typeof value.text !== 'string')
          throw new AccessFailure('INVALID_INPUT', 'precheck', 'composite-input-type')
        const text = {kind, text:value.text}
        entries.push({portId,value:text})
        stored.push({portId,value:text})
      } else if (kind === 'json') {
        if ((input.type !== 'json' && input.type !== 'any') || !('data' in value) || !validCompositeJson(input,value.data))
          throw new AccessFailure('INVALID_INPUT', 'precheck', 'composite-input-schema')
        const json = {kind,data:value.data}
        entries.push({portId,value:json})
        stored.push({portId,value:json})
      } else {
        if (!['media','image','audio','video','file'].some((k) => k === kind) ||
          !('mediaId' in value) || typeof value.mediaId !== 'string')
          throw new AccessFailure('INVALID_INPUT', 'precheck', 'composite-input-media')
        const asset = getMediaAsset(value.mediaId)
        if (!asset) throw new AccessFailure('NOT_FOUND','precheck','composite-input-media')
        if ((kind !== 'media' && kind !== asset.kind) || (input.type !== 'any' && input.type !== asset.kind))
          throw new AccessFailure('INVALID_INPUT','precheck','composite-input-type')
        entries.push({portId,value:{kind:asset.kind, mediaId:asset.id, mediaPath:asset.path, mime:asset.mime}})
        stored.push({portId,value:{kind:'media',mediaId:asset.id}})
      }
    }
  }
  return {entries, values:serializeCompositeInputEntries(stored)}
}

export async function executeCompositeHeadlessOp(
  ctx: CompositeRunOpsContext,
  input: Record<string, unknown>
): Promise<unknown> {
  if (input.confirmCost !== true)
    throw new AccessFailure(
      'COST_CONFIRM_REQUIRED',
      'precheck',
      'headless flow may invoke paid model calls; pass confirmCost=true to authorize'
    )
  const desktop = await requireCompositeWorkbench(ctx)
  const capabilityId = String(input.capabilityId ?? '')
  const capability = getCompositeCapability(capabilityId)
  if (!capability) throw new AccessFailure('NOT_FOUND', 'read', 'capability')
  const version = typeof input.version === 'string' ? input.version : capability.latestVersion
  if (!version) throw new AccessFailure('NOT_FOUND', 'read', 'published-version')
  const record = getVerifiedCompositeVersion(capabilityId, version)
  if (!record) throw new AccessFailure('NOT_FOUND', 'read', 'published-version')
  if (!validateStoredCompositeRuntime(record)) throw new AccessFailure('STORAGE_INCONSISTENT', 'read', 'manifest-invalid')
  const runId = randomUUID()
  const headlessScope = `headless-${runId}`
  // Fresh submissions retain their normal per-run, queryable INPUT_* rejection.
  // Only stored receipts use the stricter historical-format resolver before claiming a retry/recovery.
  const resolvedInputs: Array<{ portId: string; value: unknown }> = []
  const rawInputs =
    (input.inputs as Array<{ portId: string; value: { kind: string; mediaId?: string } }> | undefined) ??
    []
  for (const entry of rawInputs) {
    if (entry.value?.kind === 'media') {
      const asset = getMediaAsset(String(entry.value.mediaId ?? ''))
      if (!asset)
        throw new AccessFailure('NOT_FOUND', 'precheck', `media:${entry.value.mediaId}`)
      resolvedInputs.push({
        portId: entry.portId,
        value: {
          kind: asset.kind,
          mediaId: asset.id,
          mediaPath: asset.path,
          mime: asset.mime
        }
      })
    } else {
      resolvedInputs.push({ portId: entry.portId, value: entry.value })
    }
  }
  // 台账只存原端口值（媒体只保留 mediaId），桌面负责消费已解析的输入。
  const inputValues = serializeCompositeInputEntries(rawInputs)
  reserveExternalCompositeRun(ctx, {
    id: runId,
    projectId: headlessScope,
    capabilityId,
    capabilityVersion: version,
    contentHash: record.contentHash,
    inputValues
  })
  try {
    bindHeadlessImageInputs(runId,record.contentHash,record.manifest,resolvedInputs)
    await desktop.run({
      action: 'execute-composite-headless',
      projectId: headlessScope,
      compositeManifest: record.manifest,
      compositeInputs: resolvedInputs,
      ownRunId: runId,
      compositeInputValues: inputValues
    })
  } catch (error) {
    settleCompositeReservation(runId, !(error instanceof DesktopAccessError) || error.unknownOutcome)
    if (error instanceof DesktopAccessError && !error.unknownOutcome)
      throw new AccessFailure(error.code, 'execute-handshake', error.detail)
    throw error
  }
  return { runId, capabilityId, version, status: 'running' }
}

export async function waitCompositeHeadlessOp(input: Record<string, unknown>): Promise<unknown> {
  const runId = String(input.runId ?? '')
  const timeoutMs = typeof input.timeoutMs === 'number' ? input.timeoutMs : 30000
  const deadline = performance.now() + timeoutMs
  let record = getCompositeRun(runId)?.run
  while (
    record &&
    (record.status === 'accepted' || record.status === 'running') &&
    performance.now() < deadline
  ) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, Math.max(0, deadline - performance.now()))))
    record = getCompositeRun(runId)?.run
  }
  if (!record) throw new AccessFailure('NOT_FOUND', 'read', 'composite-run')
  const projected = projectCompositeRunRecord(record)
  const waitingFor = projectCompositeWaitingFor(record)
  return {
    runId,
    status: projected.status,
    ...(waitingFor ? { waitingFor } : {}),
    ...(projected.partial ? { partial: true } : {}),
    ...(projected.outputValues ? { outputs: projected.outputValues } : {}),
    ...(projected.partialOutputs ? { partialOutputs: projected.partialOutputs } : {}),
    ...(record.errorMessage ? { reason: record.errorMessage } : {}),
    ...(record.manualSubmission ? { manualSubmission: true } : {}),
    ...(record.retryOf ? { retryOf: record.retryOf } : {}),
    ...(record.failurePhase
      ? {
          failure: {
            code: record.errorCode ?? 'FAILED',
            phase: record.failurePhase,
            ...(record.failureNodeId ? { nodeId: record.failureNodeId } : {}),
            ...(record.failurePortId ? { portId: record.failurePortId } : {}),
            ...(record.failurePublicPortId ? { publicPortId: record.failurePublicPortId } : {})
          }
        }
      : {})
  }
}

export async function executeCompositeRunRetryOp(
  ctx: CompositeRunOpsContext,
  input: Record<string, unknown>
): Promise<unknown> {
  const desktop = await requireCompositeWorkbench(ctx)
  const runId = String(input.runId ?? '')
  const detail = getCompositeRun(runId)
  if (!detail) throw new AccessFailure('NOT_FOUND', 'read', 'composite-run')
  const existing = detail.run
  if (existing.status !== 'failed' && existing.status !== 'interrupted')
    throw new AccessFailure('RUN_NOT_RETRYABLE', 'precheck', `status:${existing.status}`)
  const rootRunId = existing.retryOf ?? existing.id
  const record = getVerifiedCompositeVersion(existing.capabilityId, existing.capabilityVersion)
  if (!record || record.contentHash !== existing.contentHash)
    throw new AccessFailure('VERSION_NOT_PUBLISHED', 'precheck', 'published-version')
  const preExecutionFailure =
    existing.status === 'failed' && existing.failurePhase === 'input' && detail.steps.length === 0
  const localOnly = record.manifest.graph.nodes.every(({ nodeType }) =>
    ['text', 'json', 'processor'].includes(nodeType)
  )
  if (!preExecutionFailure && !localOnly)
    throw new AccessFailure(
      'RUN_RETRY_REQUIRES_RECONCILIATION',
      'precheck',
      'Previous effects are unconfirmed. Check the run and existing deliveries before starting another run.'
    )
  if (!validateStoredCompositeRuntime(record)) throw new AccessFailure('STORAGE_INCONSISTENT', 'read', 'manifest-invalid')
  const { entries: resolvedInputs, values: inputValues } =
    restoreCompositeInputs(readCompositeInputReceipt(runId), record.manifest)
  const newRunId = randomUUID()
  const retriesUsed = reserveExternalCompositeRun(ctx, {
    id: newRunId,
    projectId: `headless-${newRunId}`,
    capabilityId: existing.capabilityId,
    capabilityVersion: existing.capabilityVersion,
    contentHash: existing.contentHash,
    inputValues,
    retryOf: rootRunId
  })
  if (retriesUsed === null)
    throw new AccessFailure('RETRY_LIMIT_EXCEEDED', 'precheck', 'max 3 retries per root run')
  try {
    bindHeadlessImageInputs(newRunId,record.contentHash,record.manifest,resolvedInputs)
    await desktop.run({
      action: 'execute-composite-headless',
      projectId: `headless-${newRunId}`,
      compositeManifest: record.manifest,
      compositeInputs: resolvedInputs,
      ownRunId: newRunId,
      compositeInputValues: inputValues,
      compositeRetryOf: rootRunId
    })
  } catch (error) {
    settleCompositeReservation(newRunId, !(error instanceof DesktopAccessError) || error.unknownOutcome)
    if (error instanceof DesktopAccessError && !error.unknownOutcome)
      throw new AccessFailure(error.code, 'execute-handshake', error.detail)
    throw error
  }
  return {
    runId: newRunId,
    retryOf: rootRunId,
    capabilityId: existing.capabilityId,
    version: existing.capabilityVersion,
    status: 'running',
    retriesUsed
  }
}

export async function executeCompositeSubmitHumanOp(
  ctx: CompositeRunOpsContext,
  input: Record<string, unknown>,
  diagnostics: AccessDiagnosticsContext
): Promise<unknown> {
  const runId = String(input.runId ?? '')
  const nodeId = String(input.nodeId ?? '')
  const existing = getCompositeRun(runId)?.run
  if (!existing) throw new AccessFailure('NOT_FOUND', 'read', 'composite-run')
  if (existing.status !== 'waiting-input')
    throw new AccessFailure('RUN_NOT_WAITING', 'precheck', `status:${existing.status}`)
  if (compositeCommandOwnerStopped(existing))
    throw new AccessFailure('WAIT_CLOSED', 'precheck', 'parent run has ended')
  const wait = getLatestCompositeRunWait(runId)
  if (!wait || wait.stepKey !== nodeId)
    throw new AccessFailure('HUMAN_WAIT_NOT_FOUND', 'precheck', `node:${nodeId}`)
  const version = getVerifiedCompositeVersion(existing.capabilityId, existing.capabilityVersion)
  const node = version?.manifest.graph.nodes.find((step) => step.id === nodeId)
  if (!version || version.contentHash !== existing.contentHash || node?.nodeType !== 'human-task')
    throw new AccessFailure('VERSION_NOT_PUBLISHED', 'precheck', 'published-human-task')
  const config = HumanTaskNodeConfigSchema.safeParse(JSON.parse(node.config || '{}'))
  const value = HumanTaskValueSchema.parse(input.value)
  if (!config.success || value.kind !== config.data.outputType)
    throw new AccessFailure('INVALID_INPUT', 'precheck', 'human-task-output-type-mismatch')
  const validateOwnedMedia = (): void => {
    if (value.kind !== 'image' && value.kind !== 'video') return
    const asset = getMediaAsset(value.mediaId)
    if (asset?.kind !== value.kind || !asset.path.startsWith(`projects/${existing.projectId}/media/`))
      throw new AccessFailure('INVALID_INPUT', 'precheck', 'human-task-project-media-required')
  }
  validateOwnedMedia()
  const headless = existing.instanceNodeId === null && existing.parentRunId === null
  const decision = await requestHumanDecision({
    operation: 'composite.run.submitHuman',
    desktop: ctx.desktop,
    projectId: existing.projectId,
    activeProjectId: ctx.activeProjectId(),
    headless,
    prompt: {
      title: '外部 Agent 请求代你提交节点流人工结果',
      message: `外部 Agent 想为节点流「${version.manifest.name}」的运行 ${runId} 提交人工节点「${node.title}」的结果。只有你点「允许提交」才会生效。\\n\\n内容：${previewValue(value)}`,
      confirmText: '允许提交'
    },
    diagnostics
  })
  if (!decision.ok) throw new AccessFailure(decision.code, 'human-decision', decision.detail)
  if (!headless && ctx.activeProjectId() !== existing.projectId)
    throw new AccessFailure('ACTIVE_PROJECT_REQUIRED', 'precheck', 'approval no longer refers to the active project')

  const satisfied = getDb().transaction(() => {
    const current = getCompositeRun(runId)?.run
    if (!current || current.status !== 'waiting-input' || compositeCommandOwnerStopped(current))
      throw new AccessFailure('WAIT_CLOSED', 'precheck', 'run or parent is no longer waiting')
    validateOwnedMedia()
    // Deferred human approval cannot satisfy a superseded revision or a revoked wait.
    return satisfyCompositeRunWait({
      requestId: wait.requestId,
      revision: wait.revision,
      value,
      submittedBy: 'external'
    })
  }).immediate()
  if (!satisfied.ok)
    throw new AccessFailure(satisfied.reason ?? 'HUMAN_WAIT_REJECTED', 'precheck', 'wait')
  return { runId, nodeId, satisfied: true }
}

export async function executeCompositeRunResumeOp(
  ctx: CompositeRunOpsContext,
  input: Record<string, unknown>
): Promise<unknown> {
  const desktop = await requireCompositeWorkbench(ctx)
  const runId = String(input.runId ?? '')
  const existing = getCompositeRun(runId)?.run
  if (!existing) throw new AccessFailure('NOT_FOUND', 'read', 'composite-run')
  if (existing.status !== 'waiting-input' && existing.status !== 'interrupted')
    throw new AccessFailure('RUN_NOT_WAITING', 'precheck', `status:${existing.status}`)
  if (
    existing.parentRunId &&
    getDb()
      .prepare(
        'SELECT 1 FROM flow_commands WHERE run_id = ? AND project_id = ? AND target_node_id = ?'
      )
      .get(existing.parentRunId, existing.projectId, existing.instanceNodeId)
  )
    throw new AccessFailure('PARENT_RESUME_REQUIRED', 'precheck', 'continue the parent Agent Flow')
  if (existing.status === 'interrupted' && existing.errorCode !== 'HOST_RESTARTED')
    throw new AccessFailure(
      'RUN_RECOVERY_REQUIRES_RECONCILIATION', 'precheck', 'run has unresolved effects'
    )
  const record = getVerifiedCompositeVersion(existing.capabilityId, existing.capabilityVersion)
  if (!record || record.contentHash !== existing.contentHash)
    throw new AccessFailure('VERSION_NOT_PUBLISHED', 'precheck', 'published-version')
  if (!validateStoredCompositeRuntime(record)) throw new AccessFailure('STORAGE_INCONSISTENT', 'read', 'manifest-invalid')
  const wait = getLatestCompositeRunWait(runId)
  if (!wait || wait.state !== 'satisfied')
    throw new AccessFailure(
      existing.status === 'interrupted' ? 'RUN_RECOVERY_REQUIRES_RECONCILIATION' : 'RUN_NOT_WAITING',
      'precheck',
      'human wait is not satisfied'
    )
  const steps = getCompositeRun(runId)?.steps ?? []
  if (steps.some((step) => !['completed', 'skipped'].includes(step.status)) &&
      !recoverableWaitFailures(runId, wait.stepKey ?? '')?.length)
    throw new AccessFailure(
      'RUN_RECOVERY_REQUIRES_RECONCILIATION', 'precheck', 'unresolved composite step'
    )
  const stepOutputs = getCompositeStepOutputs(runId)
  const completedSteps = steps
    .filter(
      (step) => step.status === 'completed' || (step.status === 'skipped' && stepOutputs[step.stepKey])
    )
    .map((step) => step.stepKey)
  const humanSubmissions = getSatisfiedHumanSubmissions(runId)
  if (wait.kind === 'human' && (!wait.stepKey || !Object.hasOwn(humanSubmissions, wait.stepKey)))
    throw new AccessFailure(
      'RUN_RECOVERY_REQUIRES_RECONCILIATION', 'precheck', 'human submission is not recoverable'
    )
  const {entries: resolvedInputs} = restoreCompositeInputs(readCompositeInputReceipt(runId), record.manifest)
  const canvasResume = Boolean(existing.instanceNodeId)
  // The renderer claims the exact wait revision in one CAS. No intermediate waiting state.
  ctx.bindReservation?.(runId, () => 0)
  try {
    if(!canvasResume && existing.projectId==='headless-'+runId)bindHeadlessImageInputs(runId,record.contentHash,record.manifest,resolvedInputs)
    await desktop.run({
      action: canvasResume ? 'resume-composite-canvas' : 'execute-composite-headless',
      projectId: existing.projectId,
      ...(canvasResume
        ? {
            nodeId: existing.instanceNodeId ?? undefined,
            compositeResumeInputValues: resolvedInputs
          }
        : {
            compositeManifest: record.manifest,
            compositeInputs: resolvedInputs,
            ownRunId: runId
          }),
      compositeResumeRunId: runId,
      compositeResumeWaitRevision: wait.revision,
      compositeHumanSubmissions: humanSubmissions,
      compositeCompletedSteps: completedSteps,
      compositeStepOutputs: stepOutputs
    })
  } catch (error) {
    if (error instanceof DesktopAccessError && !error.unknownOutcome)
      throw new AccessFailure(error.code, 'execute-handshake', error.detail)
    throw error
  }
  return {
    runId,
    capabilityId: existing.capabilityId,
    version: existing.capabilityVersion,
    status: 'running'
  }
}

export async function executeCompositeRunResubmitOp(
  ctx: CompositeRunOpsContext,
  input: Record<string, unknown>,
  diagnostics: AccessDiagnosticsContext
): Promise<unknown> {
  const runId = String(input.runId ?? '')
  const existing = getCompositeRun(runId)?.run
  if (!existing) throw new AccessFailure('NOT_FOUND', 'read', 'composite-run')
  if (existing.status !== 'failed' && existing.status !== 'interrupted')
    throw new AccessFailure('RUN_NOT_RESUBMITTABLE', 'precheck', `status:${existing.status}`)
  if (compositeCommandOwnerStopped(existing))
    throw new AccessFailure('WAIT_CLOSED', 'precheck', 'parent run has ended')
  const expected = compositeTerminalSnapshot(runId)
  if (!expected) throw new AccessFailure('RUN_NOT_RESUBMITTABLE', 'precheck', 'state-race')
  const record = getVerifiedCompositeVersion(existing.capabilityId, existing.capabilityVersion)
  if (!record || record.contentHash !== existing.contentHash)
    throw new AccessFailure('VERSION_NOT_PUBLISHED', 'precheck', 'published-version')
  const outputs = (
    (input.outputs ?? []) as Array<{
      portId: string
      value: { kind: 'text' | 'markdown' | 'json'; text?: string; data?: unknown }
    }>
  ).map((entry) => ({
    ...entry,
    portId: normalizeCompositeOutputPortId(record.manifest, String(entry.portId ?? '')).id
  }))
  const declared = record.manifest.outputs
  const submittedIds = outputs.map((entry) => entry.portId)
  if (
    submittedIds.some((portId) => !portId) ||
    new Set(submittedIds).size !== submittedIds.length ||
    submittedIds.length !== declared.length ||
    declared.some((port) => !submittedIds.includes(port.id))
  )
    throw new AccessFailure(
      'OUTPUT_PORTS_MISMATCH',
      'precheck',
      'all public outputs required exactly once'
    )
  const outputValues: Record<string, unknown> = {}
  for (const entry of outputs) {
    const port = declared.find((item) => item.id === entry.portId)!
    const kind = entry.value.kind
    const compatible =
      port.type === 'any' || port.type === kind || (port.type === 'text' && kind === 'markdown')
    if (!compatible)
      throw new AccessFailure('OUTPUT_TYPE_INVALID', 'precheck', `${entry.portId}:${port.type}`)
    if (kind === 'json' && !validCompositeJson(port, entry.value.data))
      throw new AccessFailure('OUTPUT_VALUE_INVALID', 'precheck', entry.portId + ':schema')
    outputValues[entry.portId] = entry.value
  }
  const headless = existing.instanceNodeId === null && existing.parentRunId === null
  const decision = await requestHumanDecision({
    operation: 'composite.run.resubmit',
    desktop: ctx.desktop,
    projectId: existing.projectId,
    activeProjectId: ctx.activeProjectId(),
    headless,
    prompt: {
      title: '外部 Agent 请求补交节点流输出',
      message: `外部 Agent 想为节点流「${record.manifest.name}」的运行 ${runId} 补交正式输出。只有你点「允许补交」才会生效。\\n\\n输出：${previewValue(outputValues)}`,
      confirmText: '允许补交'
    },
    diagnostics
  })
  if (!decision.ok) throw new AccessFailure(decision.code, 'human-decision', decision.detail)
  if (!headless && ctx.activeProjectId() !== existing.projectId)
    throw new AccessFailure('ACTIVE_PROJECT_REQUIRED', 'precheck', 'approval no longer refers to the active project')
  const changed = getDb().transaction(() => {
    if (compositeCommandOwnerStopped(existing))
      throw new AccessFailure('WAIT_CLOSED', 'precheck', 'parent run has ended')
    return resubmitCompositeRun({
      runId,
      expected,
      outputPorts: declared.map((port) => ({
        portId: port.id,
        kind: outputValues[port.id] ? (outputValues[port.id] as { kind: string }).kind : 'text'
      })),
      outputValues
    })
  }).immediate()
  if (!changed) throw new AccessFailure('RUN_NOT_RESUBMITTABLE', 'precheck', 'state-race')
  return {
    runId,
    status: 'completed',
    manualSubmission: true,
    outputPorts: submittedIds.map((id) => `out-${id}`)
  }
}
