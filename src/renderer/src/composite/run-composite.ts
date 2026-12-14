import {
  createShapeId,
  createTLStore,
  defaultBindingUtils,
  defaultTools,
  Editor,
  type TLShapeId
} from 'tldraw'
import type { CompositeManifest } from '@shared/composite/manifest'
import { compositeRuntimeVersion } from '@shared/composite/manifest'
import {
  compositeNestedCandidates,
  findNestedCompositeManualGate,
  type CompositeNestedCapabilityRef
} from '@shared/composite/manual-gate'
import type {
  CompositeRunFailure,
  CompositeRunOutcome,
  CompositeRunRequest
} from '@shared/engine/composite-run-contract'
import { parseMediaResultCollection } from '@shared/engine/values'
import { compositeContentHash } from '@shared/composite/manifest'
import {
  checkCompositeRunBudget,
  collectCompositeOutputs,
  compositeOutputSummary,
  planCompositeInputBindings,
  preflightCompositeRequiredInputs
} from '@shared/composite/runtime'
import {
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
import { projectNodeOutputs } from '../nodes/nodeValues'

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
  issues: ReadonlyArray<{ code: string; phase: string; nodeId?: string; portId?: string }>
): CompositeRunFailure {
  const first = issues[0]
  return {
    code: first?.code ?? 'COMPOSITE_RUN_FAILED',
    phase: (first?.phase as CompositeRunFailure['phase']) ?? 'runtime',
    ...(first?.nodeId ? { nodeId: first.nodeId } : {}),
    ...(first?.portId ? { portId: first.portId } : {})
  }
}

async function execute(
  projectId: string,
  providers: ProviderSummary[],
  request: CompositeRunRequest
): Promise<CompositeRunOutcome> {
  const { manifest } = request
  // 每次调用独立运行 ID；request.ownRunId 由 headless 外部入口预分配（供台账轮询）；
  // request.runId 是外层（父）运行，用于父子关联。AF-07 续跑复用既有 runId。
  const resuming = Boolean(request.resumeRunId)
  const runId = request.resumeRunId ?? request.ownRunId ?? crypto.randomUUID()
  const attemptId = crypto.randomUUID()
  if (request.signal?.cancelled) return { runId, status: 'failed', reason: '节点流运行已取消' }
  // W3 运行期守卫：递归、嵌套深度与展开预算与发布校验同口径拒绝。
  // 拒绝同样写入运行台账（failurePhase=runtime），保证可定位、可审计。
  const budget = checkCompositeRunBudget(manifest, request.parentContext)
  const headless = request.headless ?? request.parentContext?.headless ?? false
  const runContext = {
    chain: budget.chain,
    expandedNodes: budget.expandedNodes,
    signal: request.signal,
    onRemoteSubmission: request.onRemoteSubmission,
    ...(headless ? { headless: true } : {})
  }
  // request.runId 是外层（父）运行，用于父子关联。
  const parentRunId = request.runId
  const completedSteps = new Set(request.completedSteps ?? [])
  const runtimeVersion = compositeRuntimeVersion(manifest)
  const runEditor = createRunEditor()
  let claimSent = false
  let ledgerFinished = false
  let successfulSteps = 0
  let failure: CompositeRunFailure | undefined
  // 记录因缺少输入等被跳过的内部节点，输出缺失时给出可定位的原因。
  const skippedNotes: string[] = []
  const confirm = async (
    operation: () => Promise<{ ok: boolean; data?: unknown }>,
    code: string
  ): Promise<void> => {
    const receipt = await operation().catch(() => null)
    if (!receipt?.ok || receipt.data !== true) throw new Error(code)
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
    try {
      await confirm(() => window.api.composite.runFinish({
        runId,
        attemptId,
        status,
        ...options,
        ...(status === 'failed' && failure?.nodeId ? { failureNodeId: failure.nodeId } : {}),
        ...(status === 'failed' && failure?.portId ? { failurePortId: failure.portId } : {})
      }), 'COMPOSITE_FINISH_UNCONFIRMED')
    } catch {
      const checked = await window.api.composite.runGet?.(runId).catch(() => null)
      const persisted = checked?.ok
        ? (checked.data as { run?: { id: string; status: string; outputValues?: unknown } } | null)?.run
        : undefined
      if (persisted?.id !== runId || persisted.status !== status ||
        (status === 'completed' &&
          JSON.stringify(persisted.outputValues) !== JSON.stringify(options.outputValues))) {
        throw new Error('COMPOSITE_FINISH_UNCONFIRMED：节点流终态未确认，请先核对运行记录，勿重复生成')
      }
    }
  }
  const rejectNestedManualGate = async (
    nodeId: string,
    nested: CompositeManifest
  ): Promise<CompositeRunOutcome> => {
    failure = { code: 'NESTED_MANUAL_GATE_UNSUPPORTED', phase: 'input', nodeId }
    const reason = `暂不支持嵌套包含人工门的节点流（${nested.capabilityId}@${nested.version}）；请将人工任务放到最外层节点流`
    await finish('failed', {
      errorCode: failure.code,
      errorMessage: reason,
      failurePhase: failure.phase
    })
    return { runId, status: 'failed', reason, failure, stepCount: 0 }
  }
  const shapeByNode = new Map<string, TLShapeId>()
  try {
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
        resume: true
      })
      if (!claimed.ok || claimed.data !== true)
        return { runId, status: 'failed', reason: '节点流等待未满足或已被续跑', stepCount: 0 }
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
    if (budget.issue) {
      failure = { code: budget.issue.code, phase: 'runtime' }
      await finish('failed', {
        errorCode: failure.code,
        errorMessage: budget.issue.message,
        failurePhase: failure.phase
      })
      return {
        runId,
        status: 'failed',
        reason: budget.issue.message,
        failure,
        stepCount: 0
      }
    }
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
    // W3：引用形态的内部组合节点必须先解析固定版本快照并缓存到 meta，
    // 否则 resolvePorts 推导不出公开端口，内部连线与输入绑定会失败。
    // 与主画布 graph.patch 的 meta.compositeManifest 缓存同口径。
    const nestedManifests = new Map<string, CompositeManifest>()
    const resolvedCapabilities = new Map<string, CompositeManifest>()
    const preloadVisited = new Set<string>()
    const preloadNestedCapabilities = async (current: CompositeManifest): Promise<void> => {
      const candidates = compositeNestedCandidates(current)
      for (const inline of candidates.inline) {
        const key = `inline:${inline.capabilityId}@${inline.version}`
        if (preloadVisited.has(key)) continue
        preloadVisited.add(key)
        await preloadNestedCapabilities(inline)
      }
      for (const ref of candidates.references) {
        const key = `ref:${ref.capabilityId}@${ref.version}`
        if (preloadVisited.has(key)) continue
        preloadVisited.add(key)
        try {
          const result = await window.api.composite.versionGet({
            capabilityId: ref.capabilityId,
            version: ref.version
          })
          if (
            !result.ok ||
            !result.data ||
            (ref.contentHash && result.data.contentHash !== ref.contentHash)
          )
            continue
          resolvedCapabilities.set(`${ref.capabilityId}@${ref.version}`, result.data.manifest)
          await preloadNestedCapabilities(result.data.manifest)
        } catch {
          // 直接内部引用仍由下面的既有准入报告精确错误；深层引用在实际执行到该层时报告。
        }
      }
    }
    // H10：与发布校验共用递归候选和人工门查找；预解析只读取固定版本，不执行任何内部节点。
    await preloadNestedCapabilities(manifest)
    const cachedCapability = (capabilityId: string, version: string): CompositeManifest | null =>
      resolvedCapabilities.get(`${capabilityId}@${version}`) ?? null
    for (const node of manifest.graph.nodes) {
      if (node.nodeType !== 'composite') continue
      let parsed: {
        manifest?: CompositeManifest
        ref?: CompositeNestedCapabilityRef
        capabilityId?: string
        version?: string
        contentHash?: string
      }
      try {
        parsed = JSON.parse(node.config || '{}')
      } catch {
        parsed = {}
      }
      if (parsed.manifest) {
        const gate = findNestedCompositeManualGate(parsed.manifest, cachedCapability, {
          includeCurrent: true
        })
        if (gate) return rejectNestedManualGate(node.id, gate)
        continue
      }
      const ref =
        parsed.ref ??
        (parsed.capabilityId
          ? {
              capabilityId: parsed.capabilityId,
              version: parsed.version,
              contentHash: parsed.contentHash
            }
          : undefined)
      if (!ref?.capabilityId || !ref.version) continue
      const result = await window.api.composite.versionGet({
        capabilityId: ref.capabilityId,
        version: ref.version
      })
      if (
        !result.ok ||
        !result.data ||
        (ref.contentHash && result.data.contentHash !== ref.contentHash)
      ) {
        failure = { code: 'COMPOSITE_REF_NOT_RESOLVED', phase: 'input', nodeId: node.id }
        const reason = `内部组合节点固定版本引用无法解析：${ref.capabilityId}@${ref.version}`
        await finish('failed', {
          errorCode: failure.code,
          errorMessage: reason,
          failurePhase: failure.phase
        })
        return { runId, status: 'failed', reason, failure, stepCount: 0 }
      }
      resolvedCapabilities.set(`${ref.capabilityId}@${ref.version}`, result.data.manifest)
      const gate = findNestedCompositeManualGate(result.data.manifest, cachedCapability, {
        includeCurrent: true
      })
      if (gate) return rejectNestedManualGate(node.id, gate)
      nestedManifests.set(node.id, result.data.manifest)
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
      for (const binding of planned.bindings) {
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
            binding.order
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

    for (const edge of manifest.graph.edges) {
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
          edge.order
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

    const executionPolicy = resolveCompositeExecutionPolicy(manifest.executionPolicy)
    const nodeOrder = topologicalOrder(manifest)
    const nodeTypeById = new Map(manifest.graph.nodes.map((node) => [node.id, node.nodeType]))
    const predecessors = compositePredecessors(manifest)
    const settled = new Set<string>()
    const blocked = new Set<string>()
    type StepOutcome = 'ok' | 'skipped' | 'failed' | 'waiting'
    const running = new Map<string, Promise<{ nodeId: string; outcome: StepOutcome; reason?: string }>>()
    let stopScheduling = false
    let waitingStepKey: string | null = null
    let firstFailure: { nodeId: string; reason: string } | null = null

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
      const admitted = await window.api.composite.runStep({ runId, attemptId, stepKey: nodeId, nodeType, status: 'running' })
      if (!admitted.ok || admitted.data !== true)
        throw new Error('COMPOSITE_STEP_ADMISSION_UNCONFIRMED')
      const result = await runNodeManually(
        runEditor,
        projectId,
        providers,
        shapeId,
        undefined,
        undefined,
        runContext
      )
      // 续跑回放完成或跳过的事实，避免重跑后改变下游看到的缺席原因。
      if (!request.signal?.cancelled && result.status !== 'failed') {
        const meta = runEditor.getShape<NodeCardShape>(shapeId)?.meta as
          Record<string, unknown> | undefined
        const checkpoint = await window.api.composite.runStepOutput({
            runId,
            attemptId,
            nodeId,
            nodeResult: typeof meta?.nodeResult === 'string' ? meta.nodeResult : null,
            ...(typeof meta?.nodeExtra === 'string' ? { nodeExtra: meta.nodeExtra } : {}),
            ...(typeof meta?.humanTask === 'string' ? { humanTask: meta.humanTask } : {}),
            nodeRun: meta?.nodeRun ?? null
        }).catch((error) => ({ ok: false as const, error }))
        if (!checkpoint.ok || checkpoint.data !== true) {
          await confirm(() =>
            window.api.composite.runStep({
              runId,
              attemptId,
              stepKey: nodeId,
              nodeType,
              status: 'failed',
              reason: 'COMPOSITE_STEP_CHECKPOINT_FAILED'
            }), 'COMPOSITE_STEP_CHECKPOINT_UNCONFIRMED'
          )
          throw new Error('COMPOSITE_STEP_CHECKPOINT_UNCONFIRMED')
        }
      }
      await confirm(() =>
        window.api.composite.runStep({
          runId,
          attemptId,
          stepKey: nodeId,
          nodeType,
          // W4：skipped 如实记账（此前误记 completed），跳过原因随步骤台账可查。
          status: request.signal?.cancelled
            ? 'cancelled'
            : result.status === 'failed'
              ? 'failed'
              : result.status === 'skipped'
                ? 'skipped'
                : 'completed',
          ...(result.reason ? { reason: result.reason } : {})
        }), 'COMPOSITE_STEP_FINISH_UNCONFIRMED'
      )
      if (result.status === 'failed') {
        return { outcome: 'failed', reason: result.reason ?? `内部节点失败：${nodeId}` }
      }
      if (result.status === 'skipped') return { outcome: 'skipped', reason: result.reason }
      return { outcome: 'ok' }
    }

    // AF-07：续跑跳过已完成步骤（保护已付费任务，不自动重做）。
    for (const nodeId of nodeOrder) {
      const nodeType = nodeTypeById.get(nodeId) ?? ''
      if (
        completedSteps.has(nodeId) &&
        (nodeType !== 'human-task' || request.stepOutputs?.[nodeId]?.humanTask)
      ) {
        settled.add(nodeId)
        successfulSteps += 1
      }
    }

    // NF-8.4 / NF-8.5：按依赖就绪批次调度；maxConcurrency 只作用于互不依赖的节点，
    // fail-fast 在首个失败后不再认领新节点（已在运行的节点自然结束），
    // continue 只阻塞失败节点的传递下游，无关分支继续执行，整体仍以失败结束。
    while (true) {
      if (request.signal?.cancelled) {
        await Promise.allSettled([...running.values()])
        await finish('cancelled')
        return { runId, status: 'failed', reason: '节点流运行已取消', stepCount: successfulSteps }
      }
      if (!stopScheduling) {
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
            .catch((error: unknown) => ({
              nodeId,
              outcome: 'failed' as StepOutcome,
              reason: `节点流隔离执行异常：${error instanceof Error ? error.message : String(error)}`
            }))
          running.set(nodeId, task)
        }
      }
      if (running.size === 0) break
      const done = await Promise.race([...running.values()])
      running.delete(done.nodeId)
      if (done.outcome === 'failed') {
        firstFailure ??= { nodeId: done.nodeId, reason: done.reason ?? `内部节点失败：${done.nodeId}` }
        failure = { code: 'NODE_FAILED', phase: 'step', nodeId: done.nodeId }
        // H01：失败也是本次运行的认领终态；continue 只重试无关分支，绝不重跑失败节点。
        blocked.add(done.nodeId)
        if (executionPolicy.onBranchFailure === 'fail-fast') stopScheduling = true
        else {
          for (const downstream of compositeDownstreamOf(done.nodeId, predecessors)) blocked.add(downstream)
        }
      } else if (done.outcome === 'waiting') {
        waitingStepKey = done.nodeId
        stopScheduling = true
      } else {
        settled.add(done.nodeId)
        if (done.outcome === 'skipped') {
          skippedNotes.push(
            `内部节点「${nodeTypeById.get(done.nodeId) || done.nodeId}」被跳过${done.reason ? `：${done.reason}` : '（缺少必要输入）'}`
          )
        }
        successfulSteps += 1
      }
    }

    if (firstFailure) {
      failure = { code: 'NODE_FAILED', phase: 'step', nodeId: firstFailure.nodeId }
      await finish('failed', {
        errorCode: 'NODE_FAILED',
        errorMessage: firstFailure.reason,
        failurePhase: 'step'
      })
      return { runId, status: 'failed', reason: firstFailure.reason, failure, stepCount: successfulSteps }
    }
    if (waitingStepKey) {
      // 所有已准入的兄弟都已写完检查点并结算，此时才允许外部提交、领取下一代。
      const stepKey = waitingStepKey
      await confirm(() => window.api.composite.runWait({
        runId, attemptId, stepKey, nodeType: 'human-task'
      }), 'COMPOSITE_WAIT_UNCONFIRMED')
      return {
        runId,
        status: 'waiting',
        waitingStepKey,
        reason: `节点流等待人工任务「${waitingStepKey}」提交后续跑`,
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

    const read = (
      nodeId: string,
      portId: string
    ): import('@shared/engine/values').NodeValue | undefined => {
      const shapeId = shapeByNode.get(nodeId)
      const shape = shapeId ? runEditor.getShape<NodeCardShape>(shapeId) : undefined
      if (!shape) return undefined
      return projectNodeOutputs(shape)[portId]
    }
    const collected = collectCompositeOutputs(manifest, read)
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
    const reason = `节点流隔离执行异常：${error instanceof Error ? error.message : String(error)}`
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
