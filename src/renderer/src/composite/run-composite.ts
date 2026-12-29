import { useSaveCoordinator, waitForCanvasCommit } from '../stores/save-coordinator'
import { currentCanvasOutputs, prepareTaskRead, relocatedCompositeInputFingerprint } from '../engine/resultFreshness'
import { checksPublishedInputFingerprint } from '@shared/engine/output-visibility'
import { readNodeRunRecord } from '../engine/runRecord'
import { historicalPortGraphs, validateRecoveredPortBoundary } from '@shared/composite/historical-ports'
import { effectiveCompositeInputIssues } from '@shared/composite/effective-inputs'
import {
  createShapeId,
  createTLStore,
  defaultBindingUtils,
  defaultTools,
  Editor,
  type TLShapeId
} from 'tldraw'
import { compositeContentHash, compositeRuntimeVersion, type CompositeManifest } from '@shared/composite/manifest'
import { compositeVersionKey, preflightCompositeExpansion } from '@shared/composite/expansion'
import type {
  CompositeRunContext,
  CompositeRunFailure,
  CompositeRunOutcome,
  CompositeRunReceiptRead,
  CompositeRunRequest
} from '@shared/engine/composite-run-contract'
import { canonicalFlowJson } from '@shared/agent-flow/semantic-revision'
import { flowDeclaredOutputPort } from '@shared/agent-flow/video-adapter'
import { parseMediaResultCollection } from '@shared/engine/values'
import {
  collectCompositeOutputs,
  compositeOutputSummary,
  planCompositeInputBindings,
  preflightCompositeRequiredInputs
} from '@shared/composite/runtime'
import { compositeFanInRanks } from '@shared/composite/fan-in-order'
import { verifyCompositeSnapshotTree } from '@shared/composite/node-snapshot'
import {
  allowsIndependentFailureWait,
  compositeDownstreamOf,
  compositePredecessors,
  nextSchedulableNodes,
  resolveCompositeExecutionPolicy
} from '@shared/composite/policy'
import type { ProviderSummary } from '@shared/types'
import { NodeCardUtil, type NodeCardShape } from '../canvas/NodeCardShape'
import { CarrierArrowUtil } from '../canvas/CarrierArrowUtil'
import { BackdropShapeUtil } from '../canvas/BackdropShape'
import { createEdge } from '../canvas/graph'
import { runNodeManually } from '../engine/executor'
import { mountIsolatedCompositeTopology } from '../engine/isolated-composite-topology'
import { OPTIONAL_BRANCH_WAIT, OPTIONAL_BRANCH_WAIT_MESSAGE, PARTIAL_BRANCH_FAILURE } from '@shared/engine/composite-run-contract'
import { COMPOSITE_DISPATCH_STOPPED, createCompositeDispatchGate } from './dispatch-gate'
import { readStoredNodeRunStatus } from '@shared/engine/run-status'

/**
 * 节点流隔离执行：每次调用创建一个独立 tldraw store/editor，内部节点只写这份快照。
 * 不切换用户当前页、不共享 editor 状态；两个节点流并发时各自 shape/meta/产物互不覆盖。
 *
 * 运行语义按 manifest.runtimeVersion 分支：
 * - 2（W1 起）：输入包作为虚拟上游接入契约声明的内部端口，文本由普通文本节点合并；
 *   公开输出按本次运行的显式映射收集，缺失必需输出返回可定位失败。
 * - 1（历史版本）：保留旧的文本替换与“首个媒体结果”行为，旧发布版本与实例不变。
 */
export function runCompositeIsolated(
  _hostEditor: Editor,
  projectId: string,
  providers: ProviderSummary[],
  request: CompositeRunRequest
): Promise<CompositeRunOutcome> {
  return execute(projectId, providers, request)
}

function findRunFailure(
  issues: ReadonlyArray<{ code: string; phase: string; nodeId?: string; portId?: string; publicPortId?: string }>
): CompositeRunFailure {
  const first = issues[0]
  return {
    code: first?.code ?? 'COMPOSITE_RUN_FAILED',
    phase: (first?.phase as CompositeRunFailure['phase']) ?? 'runtime',
    ...(first?.nodeId ? { nodeId: first.nodeId } : {}),
    ...(first?.portId ? { portId: first.portId } : {}),
    ...(first?.publicPortId ? { publicPortId: first.publicPortId } : {})
  }
}

async function execute(
  projectId: string,
  providers: ProviderSummary[],
  request: CompositeRunRequest
): Promise<CompositeRunOutcome> {
  const { manifest } = request
  // 每次调用独立运行 ID；request.ownRunId 由 headless 外部入口预分配（供台账轮询）；
  // 只有真实祖先组合或已准入的 Agent Flow 命令拥有父关联；普通画布执行没有父记录。
  const resuming = Boolean(request.resumeRunId)
  const runId = request.resumeRunId ?? request.ownRunId ?? crypto.randomUUID()
  const attemptId = crypto.randomUUID()
  if (request.signal?.cancelled) return { runId, status: 'failed', reason: '节点流运行已取消' }
  const headless = request.headless ?? request.parentContext?.headless ?? false
  const runEditor = createRunEditor()
  let disposeTopology: (() => void) | undefined
  const dispatch = createCompositeDispatchGate(request.parentContext?.dispatchGate)
  const parentRunId = request.parentContext?.compositeRunId ?? request.parentCommandRunId
  const completedSteps = new Set(request.completedSteps ?? [])
  const runtimeVersion = compositeRuntimeVersion(manifest)
  let claimSent = false
  let ledgerFinished = false
  let restoredFailures: string[] = []
  let successfulSteps = 0
  let failure: CompositeRunFailure | undefined
  // 记录因缺少输入等被跳过的内部节点，输出缺失时给出可定位的原因。
  const skippedNotes: string[] = []
  const readReceipt = async (stepKey?: string): Promise<CompositeRunReceiptRead | null> => {
    try {
      const response = await window.api.composite.runGet?.({ runId, attemptId, ...(stepKey ? { stepKey } : {}) })
      return response?.ok ? response.data as CompositeRunReceiptRead | null : null
    } catch {
      return null
    }
  }
  const confirm = async (
    operation: () => Promise<{ ok: boolean; data?: unknown }>,
    code: string,
    verify?: (proof: CompositeRunReceiptRead) => boolean,
    stepKey?: string
  ): Promise<void> => {
    const receipt = await operation().catch(() => null)
    if (receipt?.ok && receipt.data === true) return
    // A definitive refusal isn't a lost reply; do not reclaim or override a step.
    if ((!receipt || !receipt.ok) && verify) {
      const proof = await readReceipt(stepKey)
      if (proof?.run.id === runId && verify(proof)) return
    }
    throw new Error(code)
  }
  const finish = async (
    status: 'completed' | 'failed' | 'cancelled',
    options: {
      errorCode?: string
      errorMessage?: string
      failurePhase?: string
      outputPorts?: Array<{ portId: string; kind: string }>
      outputValues?: Record<string, unknown>
    } = {}
  ): Promise<void> => {
    if (!claimSent || ledgerFinished) return
    // 终态回执丢失时只核对，不再发起第二次写入，更不能重做节点。
    ledgerFinished = true
    await confirm(() => window.api.composite.runFinish({
      runId,
      attemptId,
      status,
      ...options,
      ...((status === 'failed' || options.errorCode === PARTIAL_BRANCH_FAILURE) && failure?.nodeId ? { failureNodeId: failure.nodeId } : {}),
      ...((status === 'failed' || options.errorCode === PARTIAL_BRANCH_FAILURE) && failure?.portId ? { failurePortId: failure.portId } : {}),
      ...((status === 'failed' || options.errorCode === PARTIAL_BRANCH_FAILURE) && failure?.publicPortId ? { failurePublicPortId: failure.publicPortId } : {})
    }), 'COMPOSITE_FINISH_UNCONFIRMED', ({ run }) =>
      run.status === status && run.errorCode === (options.errorCode ?? null) &&
      (options.outputValues === undefined ||
        canonicalFlowJson(run.outputValues) === canonicalFlowJson(options.outputValues ?? null))
    )
  }

  const shapeByNode = new Map<string, TLShapeId>()
  try {
    // Newly placed or edited root bindings must be on disk before main compares them.
    // Headless and nested virtual canvases keep their own frozen execution contracts.
    // Background work reads its own persisted project, not another project's active saver.
    if (!resuming && request.instanceNodeId && !request.parentContext && !headless &&
        useSaveCoordinator.getState().deps?.projectId === projectId)
      await waitForCanvasCommit(projectId)
    const contentHash = await compositeContentHash(manifest)
    // 领取已落盘但回执丢失时也需按 attemptId 清理，不能留下永远 running 的空壳。
    // 若该行未认领成功或已被其他执行代接管，终态写入会被归属校验拒绝。
    claimSent = true
    if (resuming) {
      const claimed = await window.api.composite.runStart({
        id: runId,
        projectId,
        capabilityId: manifest.capabilityId,
        capabilityVersion: manifest.version,
        contentHash,
        attemptId,
        resumeWaitRevision: request.resumeWaitRevision,
        supportsFailedStepReplay: true,
        resume: true
      })
      if (!claimed.ok || claimed.data === false || claimed.data == null)
        return { runId, status: 'failed', reason: '节点流等待未满足或已被续跑', stepCount: 0 }
      if (claimed.data !== true) {
        const proof = claimed.data as Partial<import('@shared/engine/composite-run-contract').CompositeResumeWithWarnings>
        if (proof.claimed !== true || proof.runId !== runId || proof.attemptId !== attemptId ||
            proof.contentHash !== contentHash || proof.revision !== request.resumeWaitRevision ||
            typeof proof.stepKey !== 'string' || !request.humanSubmissions?.[proof.stepKey] ||
            !Array.isArray(proof.failedSteps) || !proof.failedSteps.every(key => typeof key === 'string') ||
            new Set(proof.failedSteps).size !== proof.failedSteps.length ||
            !allowsIndependentFailureWait(manifest, proof.stepKey, proof.failedSteps))
          throw new Error('COMPOSITE_RESUME_WARNING_UNCONFIRMED')
        restoredFailures = proof.failedSteps
      }
    } else {
      const registered = await window.api.composite.runStart({
          id: runId,
          attemptId,
          projectId,
          capabilityId: manifest.capabilityId,
          capabilityVersion: manifest.version,
          contentHash,
          ...(parentRunId ? { parentRunId } : {}),
          ...(request.instanceNodeId ? { instanceNodeId: request.instanceNodeId } : {}),
          // W4 受控重试：公开输入值/重试链随运行创建原子落盘（仅 headless 入口携带）。
          ...(request.inputValues ? { inputValues: request.inputValues } : {}),
          ...(request.retryOf ? { retryOf: request.retryOf } : {})
        })
      if (!registered.ok ||
        (registered.data !== true && (registered.data as { id?: string } | null)?.id !== runId)) {
        claimSent = false // 明确拒绝，没有取得执行代，不尝试写终态。
        throw new Error('COMPOSITE_START_UNCONFIRMED')
      }
    }
    request.onAdmitted?.()
    // Include admission preflight in the active segment, not time waiting for a human.
    const timeoutMs = manifest.executionPolicy?.timeoutMs
    const ownDeadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs
    const inheritedDeadline = request.parentContext?.deadlineAt
    const deadlineAt = ownDeadline === undefined ? inheritedDeadline
      : Math.min(ownDeadline, inheritedDeadline ?? Number.POSITIVE_INFINITY)
    const planned = runtimeVersion === 1
      ? { bindings: [], issues: preflightCompositeRequiredInputs(manifest, request.inputs) }
      : planCompositeInputBindings(manifest, request.inputs)
    if (planned.issues.length > 0) {
      failure = findRunFailure(planned.issues)
      await finish('failed', {
        errorCode: failure.code,
        errorMessage: planned.issues.map((issue) => issue.message).join('；').slice(0, 500),
        failurePhase: failure.phase
      })
      return { runId, status: 'failed', reason: planned.issues[0]!.message, failure, stepCount: 0 }
    }
    // 整棵固定依赖树必须在任一内部步骤开始前准入；已核验版本仅在本次调用链缓存。
    const expansion = await preflightCompositeExpansion(manifest, async ({ capabilityId, version }) => {
      // 已获准的父运行用冻结快照执行，不再逐个子节点重读仓储。
      if (request.parentContext?.preflightVersions) return null
      try {
        const result = await window.api.composite.versionGet({ capabilityId, version })
        if (!result.ok || !result.data ||
          await compositeContentHash(result.data.manifest) !== result.data.contentHash) return null
        return result.data
      } catch {
        return null
      }
    }, {
      ancestors: request.parentContext?.chain,
      versions: request.parentContext?.preflightVersions
    })
    if (!expansion.ok) {
      const { code, phase, nodeId, message } = expansion.issue
      failure = { code, phase, ...(nodeId ? { nodeId } : {}) }
      await finish('failed', { errorCode: code, errorMessage: message, failurePhase: phase })
      return { runId, status: 'failed', reason: message, failure, stepCount: 0 }
    }
    const nestedManifests = expansion.direct
    const cachedCapability = (capabilityId: string, version: string): CompositeManifest | null =>
      expansion.versions.get(compositeVersionKey(capabilityId, version))?.manifest ?? null
    const runContext: CompositeRunContext = {
      compositeRunId: runId,
      dispatchGate: dispatch.gate,
      chain: [...(request.parentContext?.chain ?? []), { capabilityId: manifest.capabilityId, version: manifest.version }],
      preflightVersions: expansion.versions,
      deadlineAt,
      signal: request.signal,
      onRemoteSubmission: request.onRemoteSubmission,
      onKnownOutcome: request.onKnownOutcome,
      ...(headless ? { headless: true } : {})
    }
    // The frozen expansion already bounds/validates dependencies. Check every
    // reachable v2 node contract before a sibling can submit external work.
    // Recover only from proven publications; the in-memory projection never replaces
    // the manifest hashed for ownership nor the original checkpoint/run identity.
    for (const graph of historicalPortGraphs(manifest, cachedCapability)) {
      let intact = false
      try {
        const key = compositeVersionKey(graph.capabilityId, graph.version)
        // Reuse the already verified closure snapshot for a referenced child, even
        // across nested execution. Standalone/inline recovery needs repository proof.
        const stored = expansion.versions.get(key) ?? await window.api.composite.versionGet({
          capabilityId: graph.capabilityId, version: graph.version
        }).then((evidence) => evidence.ok ? evidence.data : null)
        intact = Boolean(stored && stored.manifest.capabilityId === graph.capabilityId &&
          stored.manifest.version === graph.version &&
          stored.contentHash === await compositeContentHash(stored.manifest) &&
          stored.contentHash === await compositeContentHash(graph))
      } catch {
        // Failure to obtain fixed-version evidence is never a reason to guess ports.
      }
      if (!intact || !validateRecoveredPortBoundary(graph, cachedCapability)) {
        failure = { code: 'STORAGE_INCONSISTENT', phase: 'input' }
        const reason = '历史节点流缺少可核实的固定端口快照'
        await finish('failed', { errorCode: failure.code, errorMessage: reason, failurePhase: failure.phase })
        return { runId, status: 'failed', reason, failure, stepCount: 0 }
      }
    }
    const violation = verifyCompositeSnapshotTree(manifest, cachedCapability) ??
      effectiveCompositeInputIssues(manifest, cachedCapability, request.inputs)[0]
    if (violation) {
      failure = {
        code: violation.code, phase: 'input', nodeId: violation.nodeId,
        ...(violation.portId ? { portId: violation.portId } : {})
      }
      await finish('failed', {
        errorCode: violation.code, errorMessage: violation.message, failurePhase: 'input'
      })
      return { runId, status: 'failed', reason: violation.message, failure, stepCount: 0 }
    }
    for (const node of manifest.graph.nodes) {
      const id = createShapeId()
      shapeByNode.set(node.id, id)
      const media = node.mediaRefs?.[0]
      runEditor.createShape({
        id,
        type: 'node-card',
        x: node.dx,
        y: node.dy,
        props: {
          nodeType: node.nodeType as NodeCardShape['props']['nodeType'],
          title: node.title,
          w: node.w,
          h: node.h,
          text: node.text ?? '',
          config: node.config ?? '',
          mediaId: media?.mediaId ?? '',
          mediaPath: media?.mediaPath ?? '',
          mediaMime: media?.mime ?? ''
        },
        ...(nestedManifests.has(node.id)
          ? { meta: { compositeManifest: nestedManifests.get(node.id) } }
          : {})
      } as never)
    }

    const fanInRanks = compositeFanInRanks(manifest.graph.edges, planned.bindings.map((binding) => ({
      to: binding.target, order: binding.order, afterInternal: binding.target.afterInternal
    })))
    if (runtimeVersion === 1) {
      const legacy = applyLegacyInputs(runEditor, manifest, request, shapeByNode)
      if (legacy) {
        failure = { code: 'INPUT_VALUE_INVALID', phase: 'input' }
        await finish('failed', {
          errorCode: failure.code,
          errorMessage: legacy,
          failurePhase: failure.phase
        })
        return { runId, status: 'failed', reason: legacy, failure, stepCount: 0 }
      }
    } else {
      for (const [index, binding] of planned.bindings.entries()) {
        const targetId = shapeByNode.get(binding.target.nodeId)
        const targetShape = targetId ? runEditor.getShape<NodeCardShape>(targetId) : undefined
        if (!targetShape) {
          failure = {
            code: 'INPUT_TARGET_MISSING',
            phase: 'input',
            nodeId: binding.target.nodeId,
            portId: binding.target.portId
          }
          const reason = `输入「${binding.label}」的目标 ${binding.target.nodeId}.${binding.target.portId} 不存在`
          await finish('failed', {
            errorCode: failure.code,
            errorMessage: reason,
            failurePhase: 'input'
          })
          return { runId, status: 'failed', reason, failure, stepCount: 0 }
        }
        const sourceId = createVirtualSource(runEditor, binding, targetShape, shapeByNode.size)
        if (
          !sourceId ||
          !createEdge(
            runEditor,
            { shapeId: sourceId, portId: binding.sourcePortId },
            { shapeId: targetShape.id, portId: binding.target.portId },
            false,
            fanInRanks.supplied.get(index) ?? binding.order
          )
        ) {
          failure = {
            code: 'INPUT_TARGET_MISSING',
            phase: 'input',
            nodeId: binding.target.nodeId,
            portId: binding.target.portId
          }
          const reason = `输入「${binding.label}」无法接入 ${binding.target.nodeId}.${binding.target.portId}（端口类型或映射不兼容）`
          await finish('failed', {
            errorCode: failure.code,
            errorMessage: reason,
            failurePhase: 'input'
          })
          return { runId, status: 'failed', reason, failure, stepCount: 0 }
        }
      }
    }

    for (const [index, edge] of manifest.graph.edges.entries()) {
      const from = shapeByNode.get(edge.from.nodeId)
      const to = shapeByNode.get(edge.to.nodeId)
      if (!from || !to) {
        failure = {
          code: 'INTERNAL_EDGE_MISSING',
          phase: 'step',
          nodeId: edge.from.nodeId,
          portId: edge.from.portId
        }
        await finish('failed', { errorCode: failure.code, failurePhase: 'step' })
        return { runId, status: 'failed', reason: '内部连线映射缺失', failure, stepCount: successfulSteps }
      }
      if (
        !createEdge(
          runEditor,
          { shapeId: from, portId: edge.from.portId },
          { shapeId: to, portId: edge.to.portId },
          false,
          fanInRanks.internal.get(index) ?? edge.order
        )
      ) {
        failure = {
          code: 'INTERNAL_EDGE_INVALID',
          phase: 'step',
          nodeId: edge.from.nodeId,
          portId: edge.from.portId
        }
        const reason = `内部连线创建失败：${edge.from.nodeId}.${edge.from.portId} -> ${edge.to.nodeId}.${edge.to.portId}`
        await finish('failed', {
          errorCode: failure.code,
          errorMessage: reason,
          failurePhase: 'step'
        })
        return { runId, status: 'failed', reason, failure, stepCount: successfulSteps }
      }
    }

    // AF-07：续跑回放已完成节点的运行结果到隔离 editor（供下游消费，不重跑）。
    if (resuming && request.stepOutputs) {
      for (const [nodeId, output] of Object.entries(request.stepOutputs)) {
        const shapeId = shapeByNode.get(nodeId)
        if (!shapeId) continue
        runEditor.updateShape({
          id: shapeId,
          type: 'node-card',
          meta: {
            // tldraw meta 不接受显式 undefined；旧 checkpoint 可能只有部分输出字段。
            ...(output.nodeResult !== null ? { nodeResult: output.nodeResult } : {}),
            ...(output.nodeExtra !== undefined ? { nodeExtra: output.nodeExtra } : {}),
            ...(output.humanTask
              ? { humanTask: JSON.stringify({ ...JSON.parse(output.humanTask), nodeId: shapeId }) }
              : {}),
            ...(output.nodeRun !== null && output.nodeRun !== undefined
              ? { nodeRun: JSON.parse(JSON.stringify(output.nodeRun)) }
              : {})
          }
        })
      }
    }

    if (runtimeVersion === 2) {
      disposeTopology = mountIsolatedCompositeTopology(runEditor, projectId, runId, [
        ...manifest.graph.nodes.map((node) => node.nodeType),
        ...planned.bindings.map((binding) => binding.sourceNodeType)
      ])
    }
    const executionPolicy = resolveCompositeExecutionPolicy(manifest.executionPolicy)
    const deadlineReached = (): boolean =>
      runContext.deadlineAt !== undefined && performance.now() >= runContext.deadlineAt
    const nodeOrder = topologicalOrder(manifest)
    const nodeTypeById = new Map(manifest.graph.nodes.map((node) => [node.id, node.nodeType]))
    const predecessors = compositePredecessors(manifest)
    const settled = new Set<string>()
    const succeeded = new Set<string>()
    const blocked = new Set<string>()
    type StepOutcome = 'ok' | 'skipped' | 'failed' | 'waiting' | 'dispatch-stopped' | 'cancelled'
    const running = new Map<string, Promise<{ nodeId: string; outcome: StepOutcome; reason?: string }>>()
    let stopScheduling = false
    let waitingStepKey: string | null = null
    let unconfirmedStep = false
    let unsafeWait = false
    const confirmedFailures = new Set(restoredFailures)
    const first: { failure?: { nodeId: string; reason: string; code: string } } = {}
    const noteFailure = (nodeId: string, reason?: string, cancelled = false): void => {
      first.failure ??= {
        nodeId,
        reason: reason ?? `内部节点${cancelled ? '已取消' : '失败'}：${nodeId}`,
        code: cancelled ? 'COMPOSITE_STEP_CANCELLED' : 'NODE_FAILED'
      }
      const failFast = executionPolicy.onBranchFailure === 'fail-fast'
      if (failFast) {
        stopScheduling = true
        dispatch.stop()
      }
      // If a child is already certain to fail, notify the parent's own admission
      // gate now, not after the child writes its terminal ledger and frees its leaf
      // slot. A continue child with only optional loss must not stop its parent.
      const downstream = !failFast && runtimeVersion !== 1
        ? new Set(compositeDownstreamOf(nodeId, predecessors))
        : null
      if (failFast || runtimeVersion === 1 || manifest.outputs.some((output) =>
        output.required && (output.source.nodeId === nodeId || downstream?.has(output.source.nodeId))
      )) {
        request.parentContext?.onStepFailure?.(reason)
      }
    }

    const runOneNode = async (nodeId: string): Promise<{ outcome: StepOutcome; reason?: string }> => {
      const shapeId = shapeByNode.get(nodeId)
      if (!shapeId) return { outcome: 'ok' }
      const nodeType = nodeTypeById.get(nodeId) ?? ''
      // AF-07：内部纯人工任务节点——停等人工提交（不再 fail-closed）。
      // 已满足的提交值消费为正式输出；否则开放人工等待并停在 waiting-input，
      // 由外部 humanTask.submit 满足后经 composite.run.resume 续跑。
      if (nodeType === 'human-task') {
        const value = request.humanSubmissions?.[nodeId]
        if (!value) return { outcome: 'waiting' }
        runEditor.updateShape({
          id: shapeId,
          type: 'node-card',
          meta: {
            humanTaskPending: JSON.stringify({
              submissionId: crypto.randomUUID(),
              expectedRevision: 1,
              value
            })
          }
        })
      }
      await confirm(() => window.api.composite.runStep({
        runId, attemptId, stepKey: nodeId, nodeType, status: 'running'
      }), 'COMPOSITE_STEP_ADMISSION_UNCONFIRMED',
        // Admission was not seen by this worker. Read only; never dispatch the node on ambiguity.
        () => false, nodeId
      )
      let unresolvedSubmissions = 0
      const result = await runNodeManually(
        runEditor,
        projectId,
        providers,
        shapeId,
        undefined,
        undefined,
        {
          ...runContext,
          onRemoteSubmission: () => { unresolvedSubmissions++; runContext.onRemoteSubmission?.() },
          onKnownOutcome: (code) => {
            // TASK_RECOVERABLE identifies a previous job; its final result is not confirmed.
            if (code && code !== 'TASK_RECOVERABLE') {
              unresolvedSubmissions = Math.max(0, unresolvedSubmissions - 1)
              runContext.onKnownOutcome?.(code)
            }
          },
          onStepFailure: (reason, cancelled) => {
            if (!request.signal?.cancelled) noteFailure(nodeId, reason, cancelled)
          }
        }
      )
      // 续跑回放完成或跳过的事实，避免重跑后改变下游看到的缺席原因。
      if (!request.signal?.cancelled && !result.cancelled && !result.dispatchStopped &&
        result.status !== 'failed') {
        const meta = runEditor.getShape<NodeCardShape>(shapeId)?.meta as
          Record<string, unknown> | undefined
        const checkpoint = {
          nodeResult: typeof meta?.nodeResult === 'string' ? meta.nodeResult : null,
          ...(typeof meta?.nodeExtra === 'string' ? { nodeExtra: meta.nodeExtra } : {}),
          ...(typeof meta?.humanTask === 'string' ? { humanTask: meta.humanTask } : {}),
          nodeRun: meta?.nodeRun ?? null
        }
        await confirm(() => window.api.composite.runStepOutput({
          runId, attemptId, nodeId, ...checkpoint
        }), 'COMPOSITE_STEP_CHECKPOINT_UNCONFIRMED', (proof) =>
          proof.run.status === 'running' && proof.step?.status === 'running' &&
          proof.step.nodeType === nodeType && proof.checkpoint !== null &&
          canonicalFlowJson(proof.checkpoint) === canonicalFlowJson(checkpoint),
        nodeId)
      }
      // W4：skipped 如实记账（此前误记 completed），跳过原因随步骤台账可查。
      const stepStatus = request.signal?.cancelled || result.cancelled ? 'cancelled'
        : result.status === 'failed' ? 'failed' : result.status === 'skipped' ? 'skipped' : 'completed'
      const confirmedFailure = stepStatus === 'failed' && !result.dispatchStopped &&
        !unresolvedSubmissions && nodeType !== 'composite'
      await confirm(() => window.api.composite.runStep({
        runId, attemptId, stepKey: nodeId, nodeType, status: stepStatus,
        ...(confirmedFailure ? { confirmedFailure: true } : {}),
        ...(result.reason ? { reason: result.reason } : {})
      }), 'COMPOSITE_STEP_FINISH_UNCONFIRMED', (proof) =>
        proof.run.status === 'running' && proof.step?.nodeType === nodeType && proof.step.status === stepStatus &&
        (!confirmedFailure || proof.step.confirmedFailure === true),
      nodeId)
      if (result.dispatchStopped) return { outcome: 'dispatch-stopped', reason: result.reason }
      if (result.cancelled) return { outcome: 'cancelled', reason: result.reason }
      if (result.status === 'failed') {
        if (!confirmedFailure) unsafeWait = true
        else confirmedFailures.add(nodeId)
        return { outcome: 'failed', reason: result.reason ?? `内部节点失败：${nodeId}` }
      }
      if (result.status === 'skipped') return { outcome: 'skipped', reason: result.reason }
      return { outcome: 'ok' }
    }

    // The main process returned these exact terminal step keys in the same transaction
    // that claimed the satisfied revision. Never redispatch them or project their output.
    for (const nodeId of restoredFailures) {
      if (!nodeTypeById.has(nodeId) || completedSteps.has(nodeId)) throw new Error('COMPOSITE_RESUME_CONFLICT')
      noteFailure(nodeId, '可选分支在上一执行段失败，未重复执行')
      blocked.add(nodeId)
      for (const child of compositeDownstreamOf(nodeId, predecessors)) blocked.add(child)
    }
    // A newly allocated isolated editor has new shape IDs, including virtual input
    // sources. A completed checkpoint's exact input fingerprint belongs to the old
    // ID namespace. Verify the stored receipt and reconstruct that fingerprint
    // before changing the temporary instance; never whitelist resumed output.
    if (resuming && runtimeVersion === 2) {
      const consumedSources = new Set([
        ...manifest.graph.edges.map(edge => edge.from.nodeId),
        ...manifest.outputs.map(output => output.source.nodeId)
      ])
      for (const nodeId of nodeOrder) {
        const nodeType = nodeTypeById.get(nodeId) ?? ''
        if (!completedSteps.has(nodeId) || !consumedSources.has(nodeId) ||
          !checksPublishedInputFingerprint(nodeType)) continue
        const checkpoint = request.stepOutputs?.[nodeId]
        const id = shapeByNode.get(nodeId)
        const shape = id ? runEditor.getShape<NodeCardShape>(id) : undefined
        const record = shape ? readNodeRunRecord(shape.meta.nodeRun) : null
        const proof = await readReceipt(nodeId)
        const validReceipt = Boolean(checkpoint && proof?.run.id === runId && proof.run.status === 'running' &&
          proof.step?.status === (record?.status === 'skipped' ? 'skipped' : 'completed') &&
          proof.step.nodeType === nodeType && proof.checkpoint != null &&
          canonicalFlowJson(proof.checkpoint) === canonicalFlowJson(checkpoint))
        if (validReceipt && record?.status === 'skipped') continue // Proven skip cannot supply a restored output.
        let relocated: string | null = null
        if (validReceipt && record?.status === 'success' && shape && record.inputFingerprint) {
          const { scope, wait } = prepareTaskRead(runEditor, projectId, [shape.id])
          if (wait) await wait
          relocated = relocatedCompositeInputFingerprint(runEditor, shape, record, scope)
        }
        if (!relocated || !shape || !record) {
          failure = { code: 'COMPOSITE_RESUME_INPUT_UNVERIFIED', phase: 'input', nodeId }
          const reason = '无法核实节点流已完成步骤的原始输入，未重新执行或复用'
          await finish('failed', { errorCode: failure.code, errorMessage: reason, failurePhase: failure.phase })
          return { runId, status: 'failed', reason, failure, stepCount: 0 }
        }
        if (relocated !== record.inputFingerprint)
          runEditor.updateShape({id:shape.id,type:'node-card',meta:{nodeRun:{...record,inputFingerprint:relocated}}} as never)
      }
    }
    // AF-07：续跑跳过已完成步骤（保护已付费任务，不自动重做）。
    for (const nodeId of nodeOrder) {
      const nodeType = nodeTypeById.get(nodeId) ?? ''
      if (
        completedSteps.has(nodeId) &&
        (nodeType !== 'human-task' || request.stepOutputs?.[nodeId]?.humanTask)
      ) {
        settled.add(nodeId)
        if (readStoredNodeRunStatus(request.stepOutputs?.[nodeId]?.nodeRun) !== 'skipped')
          succeeded.add(nodeId)
        successfulSteps += 1
      }
    }

    // NF-8.4 / NF-8.5：按依赖就绪批次调度；maxConcurrency 只作用于互不依赖的节点，
    // fail-fast 关闭尚未执行或提交的任务；已经发送的请求自然结算。
    // continue 阻塞失败节点的传递下游，独立支路继续交付。
    while (true) {
      if (request.signal?.cancelled) {
        await Promise.allSettled([...running.values()])
        await finish('cancelled')
        return { runId, status: 'failed', reason: '节点流运行已取消', stepCount: successfulSteps }
      }
      if (!stopScheduling && !dispatch.gate.stopped && !deadlineReached()) {
        const slots = executionPolicy.maxConcurrency - running.size
        const ready =
          slots > 0
            ? nextSchedulableNodes(nodeOrder, predecessors, {
                settled,
                blocked,
                running: new Set(running.keys()),
                limit: slots
              })
            : []
        // H09：latest-wait 协议同一运行只能跟踪一个未满足人工等待。
        // 每批最多认领一个未提交人工任务；已提交任务和其他普通节点仍可并发。
        const needsSubmission = (nodeId: string): boolean =>
          nodeTypeById.get(nodeId) === 'human-task' && !request.humanSubmissions?.[nodeId]
        let humanTaskClaimed = [...running.keys()].some(needsSubmission)
        const batch = ready.filter((nodeId) => {
          if (!needsSubmission(nodeId)) return true
          if (humanTaskClaimed) return false
          humanTaskClaimed = true
          return true
        })
        for (const nodeId of batch) {
          const task = runOneNode(nodeId)
            .then((result) => ({ nodeId, ...result }))
            .catch((error: unknown) => {
              const unconfirmed = error instanceof Error &&
                /^COMPOSITE_STEP_(ADMISSION|CHECKPOINT|FINISH)_UNCONFIRMED$/.test(error.message)
              unsafeWait = true
              if (unconfirmed) unconfirmedStep = true
              const reason = unconfirmed
                ? '节点流步骤状态未确认，请先核对运行记录，勿重复生成'
                : '内部节点执行异常，请检查运行记录'
              if (!request.signal?.cancelled) noteFailure(nodeId, reason)
              return { nodeId, outcome: 'failed' as StepOutcome, reason }
            })
          running.set(nodeId, task)
        }
      }
      if (running.size === 0) break
      const done = await Promise.race([...running.values()])
      running.delete(done.nodeId)
      if (done.outcome === 'failed' || done.outcome === 'cancelled') {
        if (done.outcome === 'cancelled') unsafeWait = true
        noteFailure(done.nodeId, done.reason, done.outcome === 'cancelled')
        blocked.add(done.nodeId)
        if (executionPolicy.onBranchFailure === 'continue') {
          for (const downstream of compositeDownstreamOf(done.nodeId, predecessors)) blocked.add(downstream)
        }
      } else if (done.outcome === 'dispatch-stopped') {
        blocked.add(done.nodeId)
      } else if (done.outcome === 'waiting') {
        waitingStepKey = done.nodeId
        stopScheduling = true
      } else {
        settled.add(done.nodeId)
        if (done.outcome === 'ok') succeeded.add(done.nodeId)
        if (done.outcome === 'skipped') {
          skippedNotes.push(
            `内部节点「${nodeTypeById.get(done.nodeId) || done.nodeId}」被跳过${done.reason ? `：${done.reason}` : '（缺少必要输入）'}`
          )
        }
        successfulSteps += 1
      }
    }

    if (deadlineReached()) {
      failure = { code: 'COMPOSITE_TIMEOUT', phase: 'runtime' }
      const reason = '节点流已达到本段执行时限；已开始的步骤已结算，请先核对结果，勿重复生成'
      await finish('failed', { errorCode: failure.code, errorMessage: reason, failurePhase: failure.phase })
      return { runId, status: 'failed', reason, failure, stepCount: successfulSteps }
    }

    const firstFailure = first.failure
    const failBranch = async (
      partialOutputs?: Record<string, import('@shared/engine/values').NodeValue>
    ): Promise<CompositeRunOutcome> => {
      const branch = firstFailure!
      failure = { code: branch.code, phase: 'step', nodeId: branch.nodeId }
      const hasPartial = partialOutputs && Object.keys(partialOutputs).length > 0
      await finish('failed', {
        errorCode: branch.code,
        errorMessage: branch.reason,
        failurePhase: 'step',
        ...(hasPartial ? {
          outputPorts: compositeOutputSummary(manifest, partialOutputs),
          outputValues: partialOutputs
        } : {})
      })
      return {
        runId, status: 'failed', reason: branch.reason, failure, stepCount: successfulSteps,
        ...(hasPartial ? { partialOutputs } : {})
      }
    }
    if (firstFailure && (unconfirmedStep || executionPolicy.onBranchFailure === 'fail-fast' || runtimeVersion === 1))
      return await failBranch()
    if (dispatch.gate.stopped && !firstFailure) {
      await finish('cancelled')
      return {
        runId, status: 'failed', reason: COMPOSITE_DISPATCH_STOPPED,
        dispatchStopped: true, stepCount: successfulSteps
      }
    }
    const canCarryWarnings = waitingStepKey && !dispatch.gate.stopped && !unsafeWait &&
      allowsIndependentFailureWait(manifest, waitingStepKey, [...confirmedFailures])
    if (waitingStepKey && (!firstFailure || canCarryWarnings)) {
      // 所有已准入的兄弟都已写完检查点并结算，此时才允许外部提交、领取下一代。
      const stepKey = waitingStepKey
      const node = manifest.graph.nodes.find((item) => item.id === stepKey)
      const port = flowDeclaredOutputPort('human-task', node?.config)
      const type = port?.slice(4)
      if (type !== 'text' && type !== 'json' && type !== 'image' && type !== 'video')
        throw new Error('COMPOSITE_WAIT_CONTRACT_UNRESOLVED')
      await confirm(() => window.api.composite.runWait({
        runId, attemptId, stepKey, nodeType: 'human-task', inlineOutputType: type,
        ...(firstFailure ? { confirmedFailedKeys: [...confirmedFailures] } : {})
      }), 'COMPOSITE_WAIT_UNCONFIRMED', (proof) =>
        proof.run.status === 'waiting-input' && (!firstFailure || proof.run.errorCode === OPTIONAL_BRANCH_WAIT) &&
        proof.wait?.stepKey === stepKey &&
        proof.wait.revision > (request.resumeWaitRevision ?? 0) &&
        (proof.wait.state === 'open' || proof.wait.state === 'satisfied'),
      stepKey)
      return {
        runId,
        status: 'waiting',
        waitingStepKey,
        reason: firstFailure ? OPTIONAL_BRANCH_WAIT_MESSAGE : `节点流等待人工任务「${waitingStepKey}」提交后续跑`,
        stepCount: successfulSteps
      }
    }

    if (runtimeVersion === 1) {
      const legacyOutput = collectLegacyMediaOutput(manifest, runEditor, shapeByNode)
      if (legacyOutput) {
        const outputs = legacyMediaOutputValues(manifest, legacyOutput)
        await finish('completed', {
          outputPorts: compositeOutputSummary(manifest, outputs),
          outputValues: outputs
        })
        // 保持旧 GUI 的返回结构不变；公开输出映射只用于台账和 headless 读取。
        return {
          runId,
          status: 'done',
          media: legacyOutput,
          stepCount: successfulSteps
        }
      }
      failure = { code: 'REQUIRED_OUTPUT_MISSING', phase: 'output' }
      const reason = '节点流没有产生可投影的公开输出'
      await finish('failed', {
        errorCode: 'NO_OUTPUT',
        errorMessage: reason,
        failurePhase: 'output'
      })
      return { runId, status: 'failed', reason, failure, stepCount: successfulSteps }
    }

    const publicSourceIds = manifest.outputs.flatMap(out=>{
      const id=shapeByNode.get(out.source.nodeId)
      return succeeded.has(out.source.nodeId) && id ? [id] : []
    })
    const {scope:publicReadScope,wait}=prepareTaskRead(runEditor,projectId,publicSourceIds)
    if(wait)await wait
    const read = (
      nodeId: string,
      portId: string
    ): import('@shared/engine/values').NodeValue | undefined => {
      // Static text and other deterministic projections can exist before a step
      // runs; they are not a delivered result of a blocked/failed branch.
      if (!succeeded.has(nodeId)) return undefined
      const shapeId = shapeByNode.get(nodeId)
      const shape = shapeId ? runEditor.getShape<NodeCardShape>(shapeId) : undefined
      if (!shape) return undefined
      return currentCanvasOutputs(runEditor,shape,publicReadScope)[portId]
    }
    const collected = collectCompositeOutputs(manifest, read)
    if (firstFailure) {
      // Successful optional/independent outputs are preserved for inspection even
      // when a required output is missing. Only a verified complete required
      // contract is eligible for downstream projection.
      if (waitingStepKey || collected.issues.length > 0 || Object.keys(collected.outputs).length === 0)
        return await failBranch(collected.outputs)
      failure = { code: PARTIAL_BRANCH_FAILURE, phase: 'step', nodeId: firstFailure.nodeId }
      await finish('completed', {
        errorCode: PARTIAL_BRANCH_FAILURE,
        errorMessage: firstFailure.reason,
        failurePhase: 'step',
        outputPorts: compositeOutputSummary(manifest, collected.outputs),
        outputValues: collected.outputs
      })
      return {
        runId,
        status: 'done',
        partial: failure,
        ...(collected.media ? { media: collected.media } : {}),
        outputs: collected.outputs,
        stepCount: successfulSteps
      }
    }
    if (collected.issues.length > 0) {
      failure = findRunFailure(collected.issues)
      const outputReason = collected.issues.map((issue) => issue.message).join('；')
      const reason =
        skippedNotes.length > 0 ? `${skippedNotes.join('；')}。${outputReason}` : outputReason
      await finish('failed', {
        errorCode: failure.code,
        errorMessage: reason,
        failurePhase: failure.phase
      })
      return { runId, status: 'failed', reason, failure, stepCount: successfulSteps }
    }
    await finish('completed', {
      outputPorts: compositeOutputSummary(manifest, collected.outputs),
      outputValues: collected.outputs
    })
    return {
      runId,
      status: 'done',
      ...(collected.media ? { media: collected.media } : {}),
      outputs: collected.outputs,
      stepCount: successfulSteps
    }
  } catch (error) {
    failure = { code: 'COMPOSITE_EXCEPTION', phase: 'runtime' }
    const reason = error instanceof Error && error.message === 'COMPOSITE_FINISH_UNCONFIRMED'
      ? '节点流终态未确认，请先核对运行记录，勿重复生成'
      : '节点流执行异常，请检查运行记录'
    try {
      await finish('failed', {
        errorCode: failure.code,
        errorMessage: reason,
        failurePhase: 'runtime'
      })
    } catch {
      return {
        runId, status: 'failed', failure, stepCount: successfulSteps,
        reason: '节点流终态未确认，请先核对运行记录，勿重复生成'
      }
    }
    return { runId, status: 'failed', reason, failure, stepCount: successfulSteps }
  } finally {
    disposeTopology?.()
    dispatch.dispose()
    if (!runEditor.isDisposed) runEditor.dispose()
  }
}

/** 历史语义：文本输入直接替换目标文本节点正文；非文本不接入（旧执行器实际行为）。 */
function applyLegacyInputs(
  editor: Editor,
  manifest: CompositeManifest,
  request: CompositeRunRequest,
  shapeByNode: Map<string, TLShapeId>
): string | null {
  for (const input of manifest.inputs) {
    const packet = request.inputs.get(`in-${input.id}`)?.[0]
    const value = packet?.value
    if (!value || value.kind !== 'text') continue
    const target = input.targets[0]
    if (!target) continue
    const targetId = shapeByNode.get(target.nodeId)
    const targetShape = targetId ? editor.getShape<NodeCardShape>(targetId) : undefined
    if (!targetShape) return `输入「${input.label}」的目标 ${target.nodeId}.${target.portId} 不存在`
    if (targetShape.props.nodeType === 'text' && target.portId === 'in-text') {
      editor.updateShape({ id: targetShape.id, type: 'node-card', props: { text: value.text } })
      continue
    }
    // 历史执行器对非文本节点会创建一个临时文本上游再连线；保留这一行为。
    const sourceId = createShapeId()
    editor.createShape({
      id: sourceId,
      type: 'node-card',
      x: targetShape.x - 380,
      y: targetShape.y,
      props: {
        nodeType: 'text',
        title: `${input.label}（组合输入）`,
        text: value.text,
        w: 340,
        h: 260
      }
    })
    if (
      !createEdge(
        editor,
        { shapeId: sourceId, portId: 'out-text' },
        { shapeId: targetShape.id, portId: target.portId },
        false
      )
    )
      return `输入「${input.label}」无法接入 ${target.nodeId}.${target.portId}`
  }
  return null
}

function collectLegacyMediaOutput(
  manifest: CompositeManifest,
  editor: Editor,
  shapeByNode: Map<string, TLShapeId>
): { mediaId: string; mediaPath: string; mime: string } | null {
  for (const output of manifest.outputs) {
    const shapeId = shapeByNode.get(output.source.nodeId)
    const shape = shapeId ? editor.getShape<NodeCardShape>(shapeId) : undefined
    const collection = parseMediaResultCollection(String(shape?.meta?.nodeResult ?? ''))
    const item =
      collection?.results.find((entry) => entry.mediaId === collection.selectedMediaId) ??
      collection?.results.at(-1)
    if (item) {
      return { mediaId: item.mediaId, mediaPath: item.mediaPath, mime: item.mime }
    }
    if (shape?.props.mediaId && shape.props.mediaPath) {
      return {
        mediaId: shape.props.mediaId,
        mediaPath: shape.props.mediaPath,
        mime: shape.props.mediaMime || 'image/png'
      }
    }
  }
  return null
}

/** 与历史 projectCompositeOutputs 一致：每个已声明媒体输出共享本次首个媒体结果。 */
function legacyMediaOutputValues(
  manifest: CompositeManifest,
  media: { mediaId: string; mediaPath: string; mime: string }
): Record<string, import('@shared/engine/values').NodeValue> {
  const outputs: Record<string, import('@shared/engine/values').NodeValue> = {}
  for (const output of manifest.outputs) {
    if (
      output.type === 'image' ||
      output.type === 'video' ||
      output.type === 'audio' ||
      output.type === 'file'
    ) {
      outputs[output.id] = { kind: output.type, ...media }
    }
  }
  return outputs
}

function createVirtualSource(
  editor: Editor,
  binding: import('@shared/composite/runtime').CompositeInputBinding,
  target: NodeCardShape,
  index: number
): TLShapeId | null {
  const id = createShapeId()
  const media = binding.value
  editor.createShape({
    id,
    type: 'node-card',
    x: target.x - 380,
    y: target.y + index * 40,
    props: {
      nodeType: binding.sourceNodeType,
      title: `${binding.label}（节点流输入）`,
      w: 340,
      h: 260,
      ...(media.kind === 'text' || media.kind === 'markdown' ? { text: media.text } : {}),
      ...(media.kind === 'json' ? { text: JSON.stringify(media.data, null, 2) } : {}),
      ...(media.kind === 'image' ||
      media.kind === 'video' ||
      media.kind === 'audio' ||
      media.kind === 'file'
        ? {
            mediaId: media.mediaId,
            mediaPath: media.mediaPath,
            mediaMime: media.mime
          }
        : {})
    }
  })
  return id
}

function createRunEditor(): Editor {
  const shapeUtils = [NodeCardUtil, CarrierArrowUtil, BackdropShapeUtil]
  const store = createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils })
  return new Editor({
    store,
    shapeUtils,
    bindingUtils: defaultBindingUtils,
    tools: defaultTools,
    getContainer: () => document.createElement('div')
  })
}

function topologicalOrder(manifest: CompositeManifest): string[] {
  const indegree = new Map(manifest.graph.nodes.map((node) => [node.id, 0]))
  const outgoing = new Map<string, string[]>()
  for (const node of manifest.graph.nodes) outgoing.set(node.id, [])
  for (const edge of manifest.graph.edges) {
    outgoing.get(edge.from.nodeId)?.push(edge.to.nodeId)
    indegree.set(edge.to.nodeId, (indegree.get(edge.to.nodeId) ?? 0) + 1)
  }
  const queue = [...indegree.entries()].filter(([, degree]) => degree === 0).map(([id]) => id)
  const order: string[] = []
  while (queue.length > 0) {
    const id = queue.shift()!
    order.push(id)
    for (const next of outgoing.get(id) ?? []) {
      const degree = (indegree.get(next) ?? 1) - 1
      indegree.set(next, degree)
      if (degree === 0) queue.push(next)
    }
  }
  return order.length === manifest.graph.nodes.length ? order : []
}
