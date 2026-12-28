import { compositeDefaultInputValue } from '../../shared/composite/public-values'
import { getCompositeStepOutputs } from '../store/composite-run.repo'
import { getSatisfiedHumanSubmissions } from '../store/composite-run-wait.repo'
import { planCompositeInputBindings } from '../../shared/composite/runtime'
import { findCompositeCommandWait, resolveCompositeTarget } from './composite-target'
import type Database from 'better-sqlite3'
import { randomUUID, createHash } from 'node:crypto'
import type { ProjectFile, PortDecl } from '../../shared/types'
import type { NodeShape } from '../../shared/engine/executor-types'
import { aiProcessPolicy } from '../../shared/engine/ai-process-policy'
import {
  codeFlowSingleOutputConfig,
  humanTaskFlowConfigValid,
  cropFlowConfigValid,
  flowTargetContract,
  splitFlowConfigValid,
  flowTargetPorts,
  videoFlowAssetValid,
  imageGenFlowInputsValid,
  imageGenFlowConfigValid,
  imageEditFlowInputsValid,
  imageEditFlowConfigValid,
  speechFlowInputsValid,
  speechFlowConfigValid,
  ttsFlowInputsValid,
  ttsFlowConfigValid
} from '../../shared/agent-flow/video-adapter'
import { flowLocalMediaInputIssue, isFlowLocalMediaNode } from '../../shared/agent-flow/local-media-target'
import { readStoredNodeRunStatus } from '../../shared/engine/run-status'
import { computeInputFingerprint, packetFingerprintSources } from '../../shared/engine/input-fingerprint'
import {
  commandInputMap,
  effectiveInputGrantMatches,
  effectiveInputGrantPayload,
  packetInputSources,
  SCOPED_LEASE_PREFIX
} from '../../shared/agent-flow/command-inputs'
import {
  boundVideoRecoveryTask,
  isScopedVideoRecovery,
  newVideoRecoveryLease
} from './scoped-video-recovery'
import { readCommandInputPlan, scopedCommandInputs } from './command-input-plan'
import { legacyHumanInputManifest } from './command-human-manifest'
import type { HostedEffectiveInputPlanReceipt } from './host-effective-input-plan'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { readPinnedOutputs } from '../../shared/engine/deterministic-projections'
import { AgentFlowAssetRefSchema, HumanTaskInstanceSchema } from '../../shared/agent-flow/node-contracts'
import {
  AgentNodeConfigSchema,
  ReviewNodeConfigSchema
} from '../../shared/agent-flow/node-contracts'
import {
  NodeExecuteCommandSchema,
  CommandLookupSchema,
  CommandLeaseSchema,
  FlowCommandError,
  type NodeExecuteCommand,
  type CommandLookup,
  type CommandLease,
  type FlowCommandReceipt,
  type FlowCommandPrepareResult,
  type FlowCommandGrant
} from '../../shared/agent-flow/commands'
import { nodeCommandIntentSignature, projectSemanticRevision, commandSettlementRevision } from './command-intent'
import { FlowAssetStore } from './asset-store'
import { admittedVideoFlowInputs } from './video-input-policy'
import { assertFlowMediaInputLimit } from './image-assets'
import { FlowAssetError } from '../../shared/agent-flow/assets'
import { FlowReviewStore } from './review-store'
import { controlledReview } from './coordination-store'
import { AgentTaskSnapshotSchema } from '../../shared/agent-flow/runtime-contracts'

interface Row {
  project_id: string
  command_id: string
  target_node_id: string
  task_id: string
  command_json: string
  signature: string
  lease_id: string
  owner_session: string
  run_id: string
  state: FlowCommandReceipt['state']
  receipt_json: string
  admitted: number
  ever_admitted: number
  settlement_revision: string | null
  /** M24：调用主体。既有行与所有内部调用默认 'internal'；外部端口创建的命令为 'external'。 */
  principal: 'internal' | 'external'
}
type SavedShape = NodeShape & { id: string; type: string; meta?: Record<string, unknown> }
function fail(code: string, phase: string): never {
  throw new FlowCommandError(code, phase)
}
function digest(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}
function grantProof(
  grant: FlowCommandGrant,
  resumeDigest = grant.compositeResume ? digest(canonicalFlowJson(grant.compositeResume)) : undefined
): { effectiveInputGrantDigest: string; effectiveInputResumeDigest?: string } {
  return {
    effectiveInputGrantDigest: digest(effectiveInputGrantPayload(grant, resumeDigest)),
    ...(resumeDigest ? { effectiveInputResumeDigest: resumeDigest } : {})
  }
}
function savedShape(project: ProjectFile, id: string): SavedShape {
  const snapshot = project.tldrawSnapshot as { store?: Record<string, SavedShape> } | undefined
  const shape = snapshot?.store?.[id]
  if (shape?.id !== id || shape.type !== 'node-card') return fail('FLOW_NODE_MISSING', 'scope')
  return shape
}
function portIdentity(ports: PortDecl[]): string {
  return JSON.stringify(
    [...ports]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((port) => [
        port.id,
        port.dir,
        port.type,
        port.required,
        port.cardinality,
        port.schema ?? null,
        port.exclusiveGroup ?? null
      ])
  )
}

/** Durable desktop command authority. No business execution occurs in main. */
export class FlowCommandLedger {
  readonly sessionId = randomUUID()
  private readonly assets: FlowAssetStore
  constructor(
    private readonly db: Database.Database,
    private readonly project: (id: string) => ProjectFile | null
  ) {
    this.assets = new FlowAssetStore(db, project)
  }

  /** Only a never-admitted internal lease is provably unstarted after restart.
   * resumeVideo resets admitted, so also fence on historical admission and on
   * bound provider records from databases upgraded from an earlier version.
   */
  recoverAbandoned(): FlowCommandReceipt[] {
    return this.db.transaction(() => {
      const rows = this.db.prepare(`
        SELECT c.*, CASE WHEN principal = 'internal' AND admitted = 0 AND ever_admitted = 0
          AND NOT EXISTS (
            SELECT 1 FROM tasks t WHERE t.project_id=c.project_id AND t.node_id=c.target_node_id
            AND CASE WHEN json_valid(t.input) THEN json_extract(t.input,'$.flowCommandId')=c.command_id
                     ELSE 1 END
          ) THEN 1 ELSE 0 END AS unstarted
        FROM flow_commands c
        WHERE c.owner_session != ? AND (c.state='pending' OR (
          c.state='unknown' AND principal='internal' AND admitted=0 AND ever_admitted=0
        ))
      `).all(this.sessionId) as Array<Row & { unstarted: number }>
      return rows
        .filter((row) => row.state === 'pending' || row.unstarted)
        .map((row) =>
          this.update(row, {
            ...JSON.parse(row.receipt_json),
            state: row.unstarted ? 'skipped' : 'unknown',
            code: row.unstarted ? 'FLOW_NOT_STARTED' : 'FLOW_SESSION_LOST'
          })
        )
    }).immediate()
  }
  /** A timer may outlive its renderer, project or original lease. */
  pendingPhase(input: CommandLease): 'admission' | 'execution' | null {
    const row = this.db.prepare(
      "SELECT admitted FROM flow_commands WHERE project_id=? AND command_id=? AND lease_id=? AND owner_session=? AND state='pending'"
    ).get(input.projectId, input.commandId, input.leaseId, this.sessionId) as
      | { admitted: number }
      | undefined
    return row ? (row.admitted ? 'execution' : 'admission') : null
  }
  loseRenderer(): FlowCommandReceipt[] {
    return this.db.transaction(() => {
      const rows = this.db
        .prepare("SELECT * FROM flow_commands WHERE state = 'pending' AND owner_session = ?")
        .all(this.sessionId) as Row[]
      return rows.map((row) =>
        this.update(row, {
          ...JSON.parse(row.receipt_json),
          state: 'unknown',
          code: 'FLOW_RENDERER_LOST'
        })
      )
    })()
  }
  private file(projectId: string): ProjectFile {
    return this.project(projectId) ?? fail('FLOW_PROJECT_MISSING', 'project-read')
  }
  private row(input: CommandLookup): Row {
    this.file(input.projectId)
    return (
      (this.db
        .prepare('SELECT * FROM flow_commands WHERE project_id = ? AND command_id = ?')
        .get(input.projectId, input.commandId) as Row | undefined) ??
      fail('FLOW_COMMAND_MISSING', 'receipt-read')
    )
  }
  private taskStopped(
    projectId: string,
    taskId: string,
    parentCoordinatorTaskId?: string
  ): boolean {
    const agent = this.db
      .prepare('SELECT state FROM flow_agent_tasks WHERE project_id=? AND task_id=?')
      .get(projectId, taskId) as { state: string } | undefined
    if (agent && ['cancelled', 'failed'].includes(agent.state)) return true
    const coordination = this.db
      .prepare('SELECT body_json FROM flow_coordination_runs WHERE project_id=? AND task_id=?')
      .get(projectId, parentCoordinatorTaskId ?? taskId) as { body_json: string } | undefined
    if (!coordination) return false
    try {
      const state = (JSON.parse(coordination.body_json) as { state?: unknown }).state
      return state === 'cancelled' || state === 'failed'
    } catch {
      return false
    }
  }
  private update(row: Row, receipt: FlowCommandReceipt): FlowCommandReceipt {
    this.db
      .prepare(
        'UPDATE flow_commands SET state = ?, receipt_json = ? WHERE project_id = ? AND command_id = ?'
      )
      .run(receipt.state, JSON.stringify(receipt), row.project_id, row.command_id)
    return receipt
  }
  lookup(raw: CommandLookup): FlowCommandReceipt {
    const row = this.row(CommandLookupSchema.parse(raw))
    return JSON.parse(row.receipt_json)
  }
  assertNodeAvailable(input: {
    projectId: string
    nodeId: string
    controlledRequestId?: string
  }): void {
    if (
      this.file(input.projectId).nodes.find((n) => n.id === input.nodeId)?.type !== 'agent' &&
      !(
        input.controlledRequestId &&
        controlledReview(this.db, input.projectId, input.nodeId, input.controlledRequestId)
      ) &&
      this.db
        .prepare('SELECT 1 FROM flow_coordination_scope WHERE project_id=? AND node_id=?')
        .get(input.projectId, input.nodeId)
    )
      fail('FLOW_CONTROL_OCCUPIED', 'occupancy')
    this.assertReviewReady(this.file(input.projectId), input.nodeId)
    if (
      this.db
        .prepare(
          "SELECT 1 FROM flow_commands WHERE project_id = ? AND target_node_id = ? AND state IN ('pending', 'unknown')"
        )
        .get(input.projectId, input.nodeId)
    )
      fail('FLOW_NODE_OCCUPIED', 'occupancy')
  }
  diagnostics(
    input: CommandLookup
  ): NodeExecuteCommand & { runId: string; nodeExecutionId?: string } {
    const row = this.row(input)
    const receipt = JSON.parse(row.receipt_json) as FlowCommandReceipt
    return {
      ...JSON.parse(row.command_json),
      runId: row.run_id,
      nodeExecutionId: receipt.nodeExecutionId
    }
  }

  private assertReviewReady(
    project: ProjectFile,
    targetNodeId: string,
    manifest?: NodeExecuteCommand['inputs']
  ): void {
    // First slice never bypasses a declared review gate. Its runtime is a later package.
    for (const review of project.nodes.filter((item) => item.type === 'ai-review')) {
      let raw: unknown
      try {
        raw = JSON.parse(savedShape(project, review.id).props.config)
      } catch {
        fail('FLOW_REVIEW_NOT_READY', 'review')
      }
      const rule = ReviewNodeConfigSchema.safeParse(raw)
      if (!rule.success) fail('FLOW_REVIEW_NOT_READY', 'review')
      if (rule.data.gatedNodeIds.includes(targetNodeId)) {
        const approval = new FlowReviewStore(this.db).approval(project, review.id)
        if (!approval) fail('FLOW_REVIEW_NOT_READY', 'review')
        if (manifest) {
          for (const [index, ref] of approval.decision.subjects.entries()) {
            const source = rule.data.subjectSources[index]
            const edge = project.edges.find(
              (e) =>
                e.to.nodeId === targetNodeId &&
                e.from.nodeId === source.nodeId &&
                e.from.portId === source.portId
            )
            if (
              edge &&
              !manifest.some(
                (entry) =>
                  entry.targetPortId === edge.to.portId &&
                  entry.assets.some((asset) => canonicalFlowJson(asset) === canonicalFlowJson(ref))
              )
            )
              fail('FLOW_REVIEW_NOT_READY', 'review')
          }
        }
      }
    }
  }
  private authorize(
    command: NodeExecuteCommand,
    project: ProjectFile
  ): HostedEffectiveInputPlanReceipt | undefined {
    if (projectSemanticRevision(project) !== command.expectedSemanticRevision)
      fail('FLOW_REVISION_CONFLICT', 'revision')
    const agent = savedShape(project, command.agentNodeId)
    let config: unknown
    try {
      config = JSON.parse(agent.props.config)
    } catch {
      fail('FLOW_AGENT_CONFIG_INVALID', 'scope')
    }
    const parsed = AgentNodeConfigSchema.safeParse(config)
    if (agent.props.nodeType !== 'agent' || !parsed.success)
      fail('FLOW_AGENT_CONFIG_INVALID', 'scope')
    if (!parsed.data.allowedNodeIds.includes(command.targetNodeId))
      fail('FLOW_SCOPE_REJECTED', 'scope')
    const scopeOwner = (nodeId: string): string | undefined =>
      (
        this.db
          .prepare('SELECT task_id FROM flow_coordination_scope WHERE project_id=? AND node_id=?')
          .get(command.projectId, nodeId) as { task_id: string } | undefined
      )?.task_id
    if (
      scopeOwner(command.targetNodeId) &&
      scopeOwner(command.targetNodeId) !== scopeOwner(command.agentNodeId)
    )
      fail('FLOW_CONTROL_OCCUPIED', 'scope')
    const target = savedShape(project, command.targetNodeId)
    const node = project.nodes.find((item) => item.id === command.targetNodeId)
    if (node?.type === 'chat' && target.props.nodeType === 'chat')
      fail('FLOW_CHAT_TARGET_UNSUPPORTED', 'contract')
    if (node?.type === 'ai-process' && node.contractVersion === 1 && target.props.nodeType === node.type) {
      // Check the saved executor configuration before the derived adapter can mask the reason.
      for (const config of [target.props.config, node.params.config]) {
        const policy = aiProcessPolicy(config, 'flow')
        if (!policy.ok) fail(policy.code, 'ai-process-config')
      }
    }
    const composite =
      node?.type === 'composite' && node.contractVersion === 1
        ? resolveCompositeTarget(this.db, target.props.config, target.meta)
        : null
    const inputIds =
      composite?.inputs.map((port) => port.id) ?? (node && flowTargetContract(node)?.inputs)
    const ports = composite
      ? [...composite.inputs, ...composite.outputs]
      : node
        ? flowTargetPorts(node)
        : []
    if (!node || !inputIds || target.props.nodeType !== node.type)
      fail('FLOW_TYPE_UNSUPPORTED', 'contract')
    if (
      node.type === 'video' &&
      !['text', 'first-frame', 'first-last-frame', 'reference'].includes(
        JSON.parse(target.props.config || '{}').mode
      )
    )
      fail('FLOW_TYPE_UNSUPPORTED', 'video-mode')
    let targetConfig: unknown = {}
    try {
      targetConfig = JSON.parse(String(target.props.config || '{}'))
    } catch {
      fail('FLOW_INPUT_CONTRACT_INVALID', 'input')
    }
    if (node.type === 'image-gen' && !imageGenFlowConfigValid(targetConfig))
      fail('FLOW_INPUT_CONTRACT_INVALID', 'image-config')
    if (node.type === 'image-edit' && !imageEditFlowConfigValid(targetConfig))
      fail('FLOW_INPUT_CONTRACT_INVALID', 'image-edit-config')
    if (node.type === 'speech' && !speechFlowConfigValid(targetConfig))
      fail('FLOW_INPUT_CONTRACT_INVALID', 'speech-config')
    if (node.type === 'tts' && !ttsFlowConfigValid(targetConfig))
      fail('FLOW_INPUT_CONTRACT_INVALID', 'tts-config')
    if (node.type === 'image-crop' && !cropFlowConfigValid(targetConfig))
      fail('FLOW_INPUT_CONTRACT_INVALID', 'crop-config')
    if (node.type === 'image-split' && !splitFlowConfigValid(targetConfig))
      fail('FLOW_INPUT_CONTRACT_INVALID', 'split-config')
    if (node.type === 'code' && !codeFlowSingleOutputConfig(targetConfig))
      fail('FLOW_INPUT_CONTRACT_INVALID', 'code-config')
    if (node.type === 'human-task' && !humanTaskFlowConfigValid(targetConfig))
      fail('FLOW_INPUT_CONTRACT_INVALID', 'human-task-config')
    if (
      command.contractVersion !== node.contractVersion ||
      portIdentity(node.ports) !== portIdentity(ports) ||
      target.meta?.pinnedOutput !== undefined
    )
      fail('FLOW_CONTRACT_MISMATCH', 'contract')
    if (
      composite &&
      target.meta?.compositeManifest !== undefined &&
      canonicalFlowJson(target.meta.compositeManifest) !== canonicalFlowJson(composite.manifest)
    )
      fail('FLOW_CONTRACT_MISMATCH', 'composite-version')
    const hosted = readCommandInputPlan(this.db, project, command)
    this.assertReviewReady(project, command.targetNodeId, command.inputs)
    const incoming = project.edges.filter((edge) => edge.to.nodeId === command.targetNodeId)
    const routedInputEdgeIds = command.routedInputEdgeIds
      ? new Set(command.routedInputEdgeIds)
      : undefined
    if (
      routedInputEdgeIds &&
      command.routedInputEdgeIds!.some(
        (edgeId) => !incoming.some((edge) => edge.id === edgeId)
      )
    )
      fail('FLOW_INPUT_MANIFEST_INCOMPLETE', 'input')
    const activeIncoming = routedInputEdgeIds
      ? incoming.filter((edge) => routedInputEdgeIds.has(edge.id))
      : incoming
    const defaultedInputPorts = new Set(
      composite?.manifest.inputs
        .filter((port) => compositeDefaultInputValue(port) !== null)
        .map((port) => `in-${port.id}`) ?? []
    )
    const requiredInputPorts = ports.filter(
      (port) =>
        port.dir === 'in' &&
        inputIds.includes(port.id) &&
        port.required &&
        !defaultedInputPorts.has(port.id)
    )
    // BL-40：人工补料端口由 contextMaterial 提供文本值，不再要求固定资产引用。
    const materialPortId = command.contextMaterial?.targetPortId
    const missingRequiredInput = routedInputEdgeIds !== undefined && requiredInputPorts.some(
      (port) =>
        port.id !== materialPortId &&
        !activeIncoming.some((edge) => edge.to.portId === port.id)
    )
    const unboundInput = command.inputs.some((input) => {
      if (input.targetPortId === materialPortId) return true
      const edges = activeIncoming.filter((edge) => edge.to.portId === input.targetPortId)
      // v2 validates the exact ordered entries against the receipt. One approved edge may
      // project several distinct fields into a many-value port, never a one-value port.
      if (hosted) return edges.length === 0
      if (routedInputEdgeIds !== undefined)
        return edges.length === 0 || edges.length !== input.assets.length
      return edges.length > 0 && edges.length !== input.assets.length
    })
    if (
      missingRequiredInput ||
      unboundInput ||
      activeIncoming.some((edge) => {
        const port = ports.find((item) => item.id === edge.to.portId)
        return (
          !port ||
          (port.cardinality === 'one' &&
            activeIncoming.filter((item) => item.to.portId === edge.to.portId).length > 1)
        )
      }) ||
      activeIncoming.some((edge) => !inputIds.includes(edge.to.portId)) ||
      activeIncoming.some(
        (edge) =>
          edge.to.portId !== materialPortId &&
          !command.inputs.some((input) => input.targetPortId === edge.to.portId)
      )
    )
      fail('FLOW_INPUT_MANIFEST_INCOMPLETE', 'input')
    for (const input of command.inputs) {
      const port = ports.find(
        (item) => item.id === input.targetPortId && item.dir === 'in' && inputIds.includes(item.id)
      )
      if (!port || (port.cardinality === 'one' && input.assets.length > 1))
        fail('FLOW_INPUT_CONTRACT_INVALID', 'input')
    }
    return hosted
  }
  private resolveInputs(
    command: NodeExecuteCommand,
    project: ProjectFile,
    hosted: HostedEffectiveInputPlanReceipt | undefined,
    originalGrant = false
  ): FlowCommandGrant['inputs'] {
    const shape = savedShape(project, command.targetNodeId)
    // Resolve each input once: the video mode precheck and the per-input checks
    // below share one resolution pass instead of re-freezing every media asset.
    const effective: FlowCommandGrant['inputs'] = hosted
      ? scopedCommandInputs(this.assets, project, command, hosted)
      : command.inputs.map((input) => ({
          targetPortId: input.targetPortId,
          versions: this.assets.resolveInputs(command.projectId, input.assets)
        }))
    const resolved = effective.map(({ versions, sources }, index) => ({
      input: command.inputs[index], versions, sources
    }))
    if (shape.props.nodeType === 'composite') {
      const composite = resolveCompositeTarget(this.db, shape.props.config, shape.meta)
      if (!composite) fail('FLOW_TYPE_UNSUPPORTED', 'contract')
      const bindings = commandInputMap({ command, inputs: effective, runId: command.commandId })
      const { issues } = planCompositeInputBindings(composite.manifest, bindings)
      if (issues.length) fail(issues[0].code, 'input')
    }
    if (shape.props.nodeType === 'video') {
      let config: unknown = {}
      try {
        config = JSON.parse(String(shape.props.config || '{}'))
      } catch {
        fail('FLOW_INPUT_CONTRACT_INVALID', 'input')
      }
      if (
        !admittedVideoFlowInputs(
          this.db,
          config,
          shape.props.text,
          resolved.map(({ input, versions }) => ({
            targetPortId: input.targetPortId,
            values: versions.map((version) => version.value)
          })),
          command.contextMaterial,
          originalGrant
        )
      )
        fail('FLOW_INPUT_CONTRACT_INVALID', 'video-input')
    }
    const resolvedInputs = resolved.map(({ input, versions, sources: approvedSources }) => {
      if (shape.props.nodeType === 'video') {
        if (versions.some((version) => !videoFlowAssetValid(input.targetPortId, version.value)))
          fail('FLOW_INPUT_CONTRACT_INVALID', 'video-input')
        if (
          ['in-reference-video', 'in-reference-audio'].includes(input.targetPortId) &&
          versions.some(
            (version) =>
              !['video', 'audio'].includes(version.value.kind) ||
              !('contentSha256' in version.value) ||
              !version.value.contentSha256
          )
        )
          fail('FLOW_INPUT_CONTRACT_INVALID', 'video-input')
        if (['in-reference-video', 'in-reference-audio'].includes(input.targetPortId))
          for (const version of versions)
            if (version.value.kind === 'video' || version.value.kind === 'audio')
              assertFlowMediaInputLimit(this.db, version.value)
        if (
          input.targetPortId === 'in-images' &&
          new Set(
            versions.map((version) =>
              version.value.kind === 'image' ? version.value.mediaId : null
            )
          ).size !== versions.length
        )
          fail('FLOW_INPUT_CONTRACT_INVALID', 'video-input')
      }
      if (hosted) return { targetPortId: input.targetPortId, versions, sources: approvedSources }
      const edges = project.edges.filter(
        (edge) =>
          edge.to.nodeId === command.targetNodeId &&
          edge.to.portId === input.targetPortId &&
          (!command.routedInputEdgeIds || command.routedInputEdgeIds.includes(edge.id))
      )
      const sources = versions.map((version, index) => {
        const edge = edges[index]
        if (!edge) return { nodeId: version.ref.sourceNodeId, portId: version.ref.sourcePortId }
        if (
          edge.from.nodeId === version.ref.sourceNodeId &&
          edge.from.portId === version.ref.sourcePortId
        )
          return edge.from
        const source = savedShape(project, edge.from.nodeId)
        if (source.props.nodeType === 'agent' && !source.meta?.flowAssetRef) {
          try {
            const original = this.assets.publishedAgentPortVersion(project, edge.from.nodeId, edge.from.portId)
            if (canonicalFlowJson(original.ref) === canonicalFlowJson(version.ref)) return edge.from
          } catch { /* invalid, stale, aggregate or unverifiable publication: reject below */ }
          fail('FLOW_INPUT_SOURCE_MISMATCH', 'input')
        }
        let ref: unknown
        try {
          ref = JSON.parse(String(source.meta?.flowAssetRef ?? ''))
        } catch {
          fail('FLOW_INPUT_SOURCE_MISMATCH', 'input')
        }
        const parsed = AgentFlowAssetRefSchema.safeParse(ref)
        const pinned = readPinnedOutputs(source.meta?.pinnedOutput)?.[edge.from.portId]
        if (
          !parsed.success ||
          parsed.data.assetId !== version.ref.assetId ||
          parsed.data.versionId !== version.ref.versionId ||
          parsed.data.sourceNodeId !== version.ref.sourceNodeId ||
          parsed.data.sourcePortId !== version.ref.sourcePortId ||
          JSON.stringify(pinned) !== JSON.stringify(version.value)
        )
          fail('FLOW_INPUT_SOURCE_MISMATCH', 'input')
        return edge.from
      })
      return { targetPortId: input.targetPortId, versions, sources }
    })
    if (shape.props.nodeType === 'image-gen') {
      let config: unknown
      try {
        config = JSON.parse(String(shape.props.config || '{}'))
      } catch {
        fail('FLOW_INPUT_CONTRACT_INVALID', 'image-config')
      }
      if (
        !imageGenFlowConfigValid(config) ||
        !imageGenFlowInputsValid(
          resolvedInputs.map((input) => ({
            targetPortId: input.targetPortId,
            values: input.versions.map((version) => version.value)
          }))
        )
      )
        fail('FLOW_INPUT_CONTRACT_INVALID', 'image-input')
    }
    if (shape.props.nodeType === 'speech') {
      let config: unknown
      try {
        config = JSON.parse(String(shape.props.config || '{}'))
      } catch {
        fail('FLOW_INPUT_CONTRACT_INVALID', 'speech-config')
      }
      if (
        !speechFlowInputsValid(
          config,
          resolvedInputs.map((input) => ({
            targetPortId: input.targetPortId,
            values: input.versions.map((version) => version.value)
          }))
        )
      )
        fail('FLOW_INPUT_CONTRACT_INVALID', 'speech-input')
    }
    if (shape.props.nodeType === 'image-edit') {
      let config: unknown
      try {
        config = JSON.parse(String(shape.props.config || '{}'))
      } catch {
        fail('FLOW_INPUT_CONTRACT_INVALID', 'image-edit-config')
      }
      if (
        !imageEditFlowConfigValid(config) ||
        !imageEditFlowInputsValid(
          resolvedInputs.map((input) => ({
            targetPortId: input.targetPortId,
            values: input.versions.map((version) => version.value)
          }))
        )
      )
        fail('FLOW_INPUT_CONTRACT_INVALID', 'image-edit-input')
    }
    if (shape.props.nodeType === 'tts') {
      let config: unknown
      try {
        config = JSON.parse(String(shape.props.config || '{}'))
      } catch {
        fail('FLOW_INPUT_CONTRACT_INVALID', 'tts-config')
      }
      if (
        !ttsFlowConfigValid(config) ||
        !ttsFlowInputsValid(
          config,
          resolvedInputs.map((input) => ({
            targetPortId: input.targetPortId,
            values: input.versions.map((version) => version.value)
          }))
        )
      )
        fail('FLOW_INPUT_CONTRACT_INVALID', 'tts-input')
    }
    if (isFlowLocalMediaNode(shape.props.nodeType)) {
      const target = project.nodes.find((node) => node.id === command.targetNodeId)
      if (!target) fail('FLOW_TYPE_UNSUPPORTED', 'contract')
      const issue = flowLocalMediaInputIssue(
        target,
        shape.props.text,
        resolvedInputs.map(({ targetPortId, versions }) => ({
          targetPortId,
          values: versions.map((version) => version.value)
        })),
        command.contextMaterial
      )
      if (issue) fail(issue, 'local-media-input')
    }
    return resolvedInputs
  }
  private compositeResume(
    project: ProjectFile,
    command: NodeExecuteCommand
  ): FlowCommandGrant['compositeResume'] {
    if (savedShape(project, command.targetNodeId).props.nodeType !== 'composite') return undefined
    const wait = findCompositeCommandWait(
      this.db, command.projectId, command.taskId, command.targetNodeId
    )
    if (!wait) return undefined
    if (wait.state !== 'satisfied') fail('HUMAN_WAIT_NOT_SATISFIED', 'composite-resume')
    const stepOutputs = getCompositeStepOutputs(wait.runId, this.db)
    const humanSubmissions = getSatisfiedHumanSubmissions(wait.runId, this.db)
    if (!humanSubmissions[wait.stepKey]) fail('HUMAN_WAIT_SUBMISSION_INVALID', 'composite-resume')
    return {
      resumeRunId: wait.runId,
      resumeWaitRevision: wait.revision,
      completedSteps: Object.keys(stepOutputs),
      stepOutputs,
      humanSubmissions
    }
  }

  /** Reconstruct the grant from authoritative rows, not the renderer's proof or values.
   * A settled composite may have consumed its wait; only its already admitted digest survives. */
  private verifyScopedGrant(
    row: Row,
    project: ProjectFile,
    command: NodeExecuteCommand,
    inputs: FlowCommandGrant['inputs'],
    settlement = false
  ): void {
    const receipt = JSON.parse(row.receipt_json) as FlowCommandReceipt
    const grant = { command, inputs, leaseId: row.lease_id, runId: row.run_id }
    const proof = settlement
      ? grantProof(grant, receipt.effectiveInputResumeDigest)
      : grantProof({ ...grant, compositeResume: this.compositeResume(project, command) })
    if (
      row.principal !== 'internal' ||
      row.project_id !== command.projectId ||
      row.command_id !== command.commandId ||
      row.task_id !== command.taskId ||
      row.target_node_id !== command.targetNodeId ||
      row.signature !== nodeCommandIntentSignature(command) ||
      !effectiveInputGrantMatches(
        receipt, grant, proof.effectiveInputGrantDigest, proof.effectiveInputResumeDigest, row.state
      )
    )
      fail('FLOW_INPUT_PLAN_INTEGRITY_INVALID', 'effective-input')
  }

  prepare(
    raw: NodeExecuteCommand,
    principal: 'internal' | 'external' = 'internal'
  ): FlowCommandPrepareResult {
    const command = NodeExecuteCommandSchema.parse(raw)
    const signature = nodeCommandIntentSignature(command)
    return this.db.transaction(() => {
      const project = this.file(command.projectId)
      const previous = this.db
        .prepare('SELECT * FROM flow_commands WHERE project_id = ? AND command_id = ?')
        .get(command.projectId, command.commandId) as Row | undefined
      if (previous) {
        if (previous.signature !== signature || previous.principal !== principal)
          fail('FLOW_COMMAND_CONFLICT', 'dedupe')
        return {
          state: previous.state,
          receipt: JSON.parse(previous.receipt_json)
        } as FlowCommandPrepareResult
      }
      const hosted = this.authorize(command, project)
      if (hosted && principal !== 'internal') fail('FLOW_SCOPE_REJECTED', 'effective-input')
      const taskSnapshot = this.db
        .prepare('SELECT snapshot_json FROM flow_agent_tasks WHERE project_id=? AND task_id=?')
        .get(command.projectId, command.taskId) as { snapshot_json: string } | undefined
      const rework =
        taskSnapshot && AgentTaskSnapshotSchema.parse(JSON.parse(taskSnapshot.snapshot_json)).rework
      const expectedRework =
        rework?.videoTargetNodeId === command.targetNodeId
          ? { reviewId: rework.reviewId, round: rework.round }
          : undefined
      if (
        canonicalFlowJson(
          command.videoRework
            ? { reviewId: command.videoRework.reviewId, round: command.videoRework.round }
            : null
        ) !== canonicalFlowJson(expectedRework ?? null)
      )
        fail('FLOW_VIDEO_REWORK_INVALID', 'video-rework')
      if (
        expectedRework &&
        this.db
          .prepare(
            'SELECT 1 FROM flow_commands WHERE project_id=? AND task_id=? AND target_node_id=?'
          )
          .get(command.projectId, command.taskId, command.targetNodeId)
      )
        fail('FLOW_VIDEO_REWORK_BUDGET_EXHAUSTED', 'video-rework')
      const humanTaskInputManifest = legacyHumanInputManifest(this.db, project, command)
      const inputs = this.resolveInputs(command, project, hosted)
      const agentConfig = AgentNodeConfigSchema.parse(
        JSON.parse(savedShape(project, command.agentNodeId).props.config)
      )
      const task = this.db
        .prepare(
          'SELECT agent_node_id, max_steps FROM flow_command_tasks WHERE project_id = ? AND task_id = ?'
        )
        .get(command.projectId, command.taskId) as
        { agent_node_id: string; max_steps: number } | undefined
      if (task && task.agent_node_id !== command.agentNodeId) fail('FLOW_TASK_CONFLICT', 'task')
      const count = (
        this.db
          .prepare('SELECT COUNT(*) AS n FROM flow_commands WHERE project_id = ? AND task_id = ?')
          .get(command.projectId, command.taskId) as { n: number }
      ).n
      if (count >= Math.min(task?.max_steps ?? agentConfig.maxSteps, agentConfig.maxSteps))
        fail('FLOW_TASK_BUDGET_EXHAUSTED', 'task')
      if (
        this.db
          .prepare(
            "SELECT 1 FROM flow_commands WHERE project_id = ? AND target_node_id = ? AND state IN ('pending', 'unknown')"
          )
          .get(command.projectId, command.targetNodeId)
      )
        fail('FLOW_NODE_OCCUPIED', 'occupancy')
      if (!task)
        this.db
          .prepare('INSERT INTO flow_command_tasks VALUES (?, ?, ?, ?)')
          .run(command.taskId, command.projectId, command.agentNodeId, agentConfig.maxSteps)
      const leaseId = (hosted ? SCOPED_LEASE_PREFIX : '') + randomUUID(),
        runId = randomUUID()
      const grant: FlowCommandGrant = { command, leaseId, runId, inputs }
      if (humanTaskInputManifest) grant.humanTaskInputManifest = humanTaskInputManifest
      const resume = this.compositeResume(project, command)
      if (resume) grant.compositeResume = resume
      const receipt: FlowCommandReceipt = {
        commandId: command.commandId,
        projectId: command.projectId,
        taskId: command.taskId,
        targetNodeId: command.targetNodeId,
        state: 'pending',
        runId,
        inputs: command.inputs,
        ...(hosted ? { effectiveInputPlanHash: hosted.hash, ...grantProof(grant) } : {}),
        ...(humanTaskInputManifest ? { humanTaskInputManifestHash: humanTaskInputManifest.manifestHash } : {}),
        outputRefs: []
      }
      this.db
        .prepare(
          'INSERT INTO flow_commands(project_id, command_id, signature, command_json, target_node_id, task_id, lease_id, owner_session, run_id, state, receipt_json, created_at, principal, settlement_revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          command.projectId,
          command.commandId,
          signature,
          JSON.stringify(command),
          command.targetNodeId,
          command.taskId,
          leaseId,
          this.sessionId,
          runId,
          'pending',
          JSON.stringify(receipt),
          Date.now(),
          principal,
          commandSettlementRevision(project, command)
        )
      return { state: 'ready', grant } as const
    })()
  }
  /** Reconcile a prior supplier task, never use lost intent as evidence to submit again. */
  resumeVideo(raw: NodeExecuteCommand): FlowCommandGrant | null {
    const command = NodeExecuteCommandSchema.parse(raw)
    return this.db.transaction(() => {
      const row = this.row(command)
      if (row.signature !== nodeCommandIntentSignature(command))
        fail('FLOW_COMMAND_CONFLICT', 'dedupe')
      if (!['pending', 'unknown'].includes(row.state)) return null
      const project = this.file(command.projectId)
      if (savedShape(project, command.targetNodeId).props.nodeType !== 'video') return null
      const hosted = this.authorize(command, project)
      if (hosted) {
        if (row.state !== 'unknown' || row.ever_admitted !== 1) return null
        const supplierTaskId = boundVideoRecoveryTask(this.db, command, row.lease_id)
        if (!supplierTaskId) return null
        // The replay may carry new diagnostics or reorder port groups. Recover exactly
        // what was saved, with a new lease, but the original execution and fixed versions.
        const stored = NodeExecuteCommandSchema.parse(JSON.parse(row.command_json))
        const inputs = this.resolveInputs(stored, project, hosted, true)
        this.verifyScopedGrant(row, project, stored, inputs)
        const grant = {
          command: stored,
          leaseId: newVideoRecoveryLease(supplierTaskId),
          runId: row.run_id,
          inputs
        }
        const receipt: FlowCommandReceipt = {
          ...JSON.parse(row.receipt_json),
          ...grantProof(grant),
          state: 'pending',
          code: undefined
        }
        const changed = this.db.prepare(
          `UPDATE flow_commands SET state='pending',admitted=0,owner_session=?,lease_id=?,receipt_json=?
           WHERE project_id=? AND command_id=? AND lease_id=? AND state='unknown' AND ever_admitted=1`
        ).run(
          this.sessionId, grant.leaseId, JSON.stringify(receipt),
          command.projectId, command.commandId, row.lease_id
        )
        if (changed.changes !== 1) fail('FLOW_LEASE_REJECTED', 'lease')
        return grant
      }
      const task = this.db
        .prepare(
          "SELECT status FROM tasks WHERE project_id=? AND node_id=? AND kind='video' AND json_extract(input,'$.flowCommandId')=?"
        )
        .get(command.projectId, command.targetNodeId, command.commandId) as
        { status: string } | undefined
      // No bound supplier task means a lost pre-submit fact. Never manufacture a retry.
      if (!task || ['submitted', 'running'].includes(task.status)) return null
      this.db
        .prepare(
          "UPDATE flow_commands SET state='pending',admitted=0,ever_admitted=1,owner_session=? WHERE project_id=? AND command_id=?"
        )
        .run(this.sessionId, command.projectId, command.commandId)
      this.update(row, { ...JSON.parse(row.receipt_json), state: 'pending', code: undefined })
      return {
        command,
        leaseId: row.lease_id,
        runId: row.run_id,
        inputs: this.resolveInputs(command, project, hosted, true)
      }
    })()
  }
  /** Called after renderer resource admission, immediately before any executor invocation. */
  check(raw: CommandLease): void {
    const input = CommandLeaseSchema.parse(raw),
      row = this.row(input)
    if (
      row.lease_id !== input.leaseId ||
      row.owner_session !== this.sessionId ||
      row.state !== 'pending' ||
      row.admitted !== 0
    )
      fail('FLOW_LEASE_REJECTED', 'lease')
    const command = JSON.parse(row.command_json) as NodeExecuteCommand
    if (this.taskStopped(input.projectId, command.taskId, command.parentCoordinatorTaskId))
      fail('FLOW_TASK_STOPPED', 'admission')
    if (command.parentDeadlineAt !== undefined && Date.now() >= command.parentDeadlineAt)
      fail('FLOW_TASK_BUDGET_EXHAUSTED', 'admission')
    const project = this.file(input.projectId)
    const hosted = this.authorize(command, project)
    const manifest = legacyHumanInputManifest(this.db, project, command)
    if (manifest?.manifestHash !== (JSON.parse(row.receipt_json) as FlowCommandReceipt).humanTaskInputManifestHash)
      fail('FLOW_INPUT_PLAN_INTEGRITY_INVALID', 'human-input')
    if (hosted) {
      const inputs = this.resolveInputs(command, project, hosted, true)
      this.verifyScopedGrant(row, project, command, inputs)
      if (
        isScopedVideoRecovery(row.lease_id) &&
        !boundVideoRecoveryTask(this.db, command, row.lease_id)
      )
        fail('FLOW_LEASE_REJECTED', 'lease')
    } else {
      if (row.lease_id.startsWith(SCOPED_LEASE_PREFIX))
        fail('FLOW_INPUT_PLAN_INTEGRITY_INVALID', 'effective-input')
      for (const entry of command.inputs) this.assets.resolveInputs(command.projectId, entry.assets)
    }
    const admission = this.db.prepare(
      `UPDATE flow_commands SET admitted=1, ever_admitted=1 WHERE project_id=? AND command_id=?
       AND owner_session=? AND lease_id=? AND state='pending' AND admitted=0
       AND command_json=? AND receipt_json=?`
    ).run(
      input.projectId, input.commandId, this.sessionId, input.leaseId, row.command_json, row.receipt_json
    )
    if (admission.changes !== 1) fail('FLOW_LEASE_REJECTED', 'lease')
  }
  abortUnstarted(raw: CommandLease): FlowCommandReceipt {
    const input = CommandLeaseSchema.parse(raw),
      row = this.row(input)
    if (
      row.lease_id !== input.leaseId ||
      row.owner_session !== this.sessionId ||
      row.admitted !== 0 ||
      row.state !== 'pending'
    )
      fail('FLOW_LEASE_REJECTED', 'lease')
    // Failure to deliver a recovery grant does not erase an earlier supplier effect.
    if (isScopedVideoRecovery(row.lease_id)) return this.unknown(input)
    return this.update(row, {
      ...JSON.parse(row.receipt_json),
      state: 'skipped',
      code: 'FLOW_NOT_STARTED'
    })
  }
  unknown(raw: CommandLease): FlowCommandReceipt {
    const input = CommandLeaseSchema.parse(raw),
      row = this.row(input)
    if (row.lease_id !== input.leaseId) fail('FLOW_LEASE_REJECTED', 'lease')
    const receipt = JSON.parse(row.receipt_json) as FlowCommandReceipt
    if (receipt.state !== 'pending') return receipt
    return this.update(row, { ...receipt, state: 'unknown', code: 'FLOW_RESULT_UNCONFIRMED' })
  }
  /**
   * F8 收官：外部主体放弃一条**尚未开始**的命令。
   *
   * 只允许 principal='external'、admitted=0、state 为 pending 或 unknown：
   * - unknown 且 admitted=0 表示渲染器从未准入，必然未执行，可以安全放弃；
   * - admitted=1（无论 pending/unknown）可能已执行，只能 commit 核对，不能放弃；
   * - 已终态（committed/failed/cancelled/skipped）一律拒绝，绝不改写。
   * 放弃后 state=skipped，账本的 pending/unknown 占用随即释放；重复放弃幂等返回原回执。
   */
  abandonExternal(raw: CommandLookup): FlowCommandReceipt {
    const input = CommandLookupSchema.parse(raw)
    return this.db.transaction(() => {
      const row = this.row(input)
      const receipt = JSON.parse(row.receipt_json) as FlowCommandReceipt
      if (row.principal !== 'external') fail('FLOW_COMMAND_NOT_EXTERNAL', 'abandon')
      // 重复放弃：返回同一份回执，不产生第二次状态迁移。
      if (receipt.code === 'FLOW_EXTERNAL_ABANDONED' && row.state === 'skipped') return receipt
      if (row.state !== 'pending' && row.state !== 'unknown')
        fail('FLOW_COMMAND_NOT_PENDING', 'abandon')
      if (row.admitted !== 0 || row.ever_admitted !== 0) fail('FLOW_COMMAND_ALREADY_ADMITTED', 'abandon')
      return this.update(row, {
        ...receipt,
        state: 'skipped',
        code: 'FLOW_EXTERNAL_ABANDONED',
        outputRefs: []
      })
    })()
  }
  /** Only saved, matching execution facts can commit; no caller-supplied body/status is accepted. */
  commit(raw: CommandLookup): FlowCommandReceipt {
    const input = CommandLookupSchema.parse(raw)
    let phase = 'receipt-lookup'
    try {
      return this.db.transaction(() => {
        const row = this.row(input),
          previous = JSON.parse(row.receipt_json) as FlowCommandReceipt
        if (row.state !== 'pending' && row.state !== 'unknown') return previous
        const command = JSON.parse(row.command_json) as NodeExecuteCommand
        phase = 'saved-project'
        const project = this.file(input.projectId)
        if (
          projectSemanticRevision(project) !== command.expectedSemanticRevision &&
          (!row.settlement_revision ||
            commandSettlementRevision(project, command) !== row.settlement_revision)
        )
          fail('FLOW_REVISION_CONFLICT', 'saved-revision')
        const expired = command.parentDeadlineAt !== undefined && Date.now() >= command.parentDeadlineAt
        const stopped = this.taskStopped(input.projectId, command.taskId, command.parentCoordinatorTaskId)
        const shape = savedShape(project, command.targetNodeId)
        const saved = shape.meta?.nodeRun as { runId?: string } | undefined
        const localFact =
          row.admitted === 1 &&
          shape.props.nodeType === 'processor' &&
          saved?.runId === row.run_id &&
          ['success', 'failed', 'cancelled', 'skipped'].includes(readStoredNodeRunStatus(saved) ?? '')
        if ((expired || stopped) && !localFact) {
          const uncertain = row.admitted === 1 || row.ever_admitted === 1
          const cause = expired ? 'FLOW_TASK_BUDGET_EXHAUSTED' : 'FLOW_TASK_STOPPED'
          return this.update(row, {
            ...previous,
            state: uncertain ? 'unknown' : 'skipped',
            code: uncertain ? `${cause}_OUTCOME_UNKNOWN` : expired ? cause : 'FLOW_TASK_STOPPED_BEFORE_ADMISSION',
            outputRefs: []
          })
        }
        phase = 'saved-run'
        if (shape.props.nodeType === 'video') {
          // A parallel lookup cannot retire and replace an in-flight recovery grant.
          if (command.effectiveInputPlanHash && row.admitted !== 1)
            fail('FLOW_LEASE_REJECTED', 'saved-run')
          if (
            isScopedVideoRecovery(row.lease_id) &&
            !boundVideoRecoveryTask(this.db, command, row.lease_id)
          )
            return this.update(row, {
              ...previous,
              state: 'unknown',
              code: 'FLOW_VIDEO_OUTCOME_UNKNOWN',
              outputRefs: []
            })
          const video = this.db
            .prepare(
              "SELECT status FROM tasks WHERE project_id=? AND node_id=? AND kind='video' AND json_extract(input,'$.flowCommandId')=?"
            )
            .get(command.projectId, command.targetNodeId, command.commandId) as
            { status: string } | undefined
          if (video && !['success', 'failed', 'cancelled'].includes(video.status))
            return this.update(row, {
              ...previous,
              state: 'unknown',
              code: 'FLOW_VIDEO_OUTCOME_UNKNOWN'
            })
          if (
            video?.status === 'success' &&
            readStoredNodeRunStatus(shape.meta?.nodeRun) !== 'success'
          )
            return this.update(row, {
              ...previous,
              state: 'unknown',
              code: 'FLOW_VIDEO_RESULT_NOT_PROJECTED'
            })
        }
        const record = shape.meta?.nodeRun as
          | {
              runId?: string
              nodeExecutionId?: string
              commandId?: string
              commandLeaseId?: string
              fixedInputs?: unknown
              effectiveInputPlanHash?: string
              inputFingerprint?: string
              inputs?: unknown
              outputPorts?: string[]
              requiresResultCheck?: boolean
              status?: string
            }
          | undefined
        const status = readStoredNodeRunStatus(record)
        if (status === 'success' && row.admitted !== 1) fail('FLOW_LEASE_REJECTED', 'saved-run')
        if (
          !status ||
          status === 'running' ||
          record?.runId !== row.run_id ||
          record.commandId !== command.commandId ||
          record.commandLeaseId !== row.lease_id ||
          typeof record.nodeExecutionId !== 'string' ||
          !record.nodeExecutionId ||
          record.effectiveInputPlanHash !== command.effectiveInputPlanHash ||
          previous.effectiveInputPlanHash !== command.effectiveInputPlanHash ||
          JSON.stringify(record.fixedInputs) !== JSON.stringify(command.inputs)
        )
          fail('FLOW_SAVED_RUN_MISMATCH', 'saved-run')
        const state = status === 'success' ? 'committed' : status
        if (!record.inputFingerprint) fail('FLOW_SAVED_RUN_MISMATCH', 'saved-input')
        phase = 'saved-input'
        const hosted = readCommandInputPlan(this.db, project, command, true)
        const resolved = this.resolveInputs(command, project, hosted, true)
        if (hosted) this.verifyScopedGrant(row, project, command, resolved, true)
        const packets = commandInputMap({ command, inputs: resolved, runId: row.run_id })
        const expectedSources = packetInputSources(packets)
        const fingerprint = computeInputFingerprint({
          contractVersion: command.contractVersion,
          config: shape.props.config,
          text: shape.props.text,
          sources: packetFingerprintSources(packets)
        })
        if (
          canonicalFlowJson(record.inputs) !== canonicalFlowJson(expectedSources) ||
          record.inputFingerprint !== fingerprint
        )
          fail('FLOW_SAVED_INPUT_MISMATCH', 'saved-input')
        // A saved failure says nothing about whether a prior supplier accepted the purchase.
        // Old/absent markers are ambiguous. Reconcile only the same admitted run and keep its lease.
        if ((shape.props.nodeType === 'ai-process' || shape.props.nodeType === 'chat') &&
            status !== 'success' && (row.admitted === 1 || row.ever_admitted === 1) &&
            record.requiresResultCheck !== false) {
          return this.update(row, {
            ...previous, state: 'unknown', code: 'FLOW_RESULT_UNCONFIRMED', outputRefs: [],
            nodeExecutionId: record.nodeExecutionId, inputFingerprint: record.inputFingerprint
          })
        }
        const receipt: FlowCommandReceipt = {
          ...previous,
          state,
          nodeExecutionId: record.nodeExecutionId,
          inputFingerprint: record.inputFingerprint,
          graphVersion: project.meta.graphVersion,
          code: status === 'success' ? undefined : `FLOW_EXECUTION_${status.toUpperCase()}`
        }
        if (status === 'success') {
          const targetNode = project.nodes.find((item) => item.id === command.targetNodeId)
          const composite =
            targetNode?.type === 'composite'
              ? resolveCompositeTarget(this.db, shape.props.config, shape.meta)
              : null
          const targetAdapter = targetNode && flowTargetContract(targetNode, 'settlement')
          if (!composite && !targetAdapter) fail('FLOW_TYPE_UNSUPPORTED', 'saved-output')
          const outputPorts =
            composite?.outputs ??
            targetAdapter?.outputs ??
            [{ id: targetAdapter!.output, required: true }]
          if (outputPorts.some((port) => port.required && !record.outputPorts?.includes(port.id)))
            fail('FLOW_SAVED_OUTPUT_MISMATCH', 'saved-output')
          if (targetNode?.type === 'human-task') {
            const instance = HumanTaskInstanceSchema.safeParse(JSON.parse(String(shape.meta?.humanTask ?? 'null')))
            if (instance.success && instance.data.status === 'completed' && instance.data.handoffNote)
              receipt.handoffNote = instance.data.handoffNote
          }
          // A verified local result may close the lease, never publish after stop.
          // Uncertain supplier side effects stay reserved in the branch above.
          if (expired || stopped) {
            return this.update(row, {
              ...receipt,
              state: expired ? 'failed' : 'cancelled',
              code: expired ? 'FLOW_TASK_BUDGET_EXHAUSTED_RESULT_RECORDED' : 'FLOW_TASK_STOPPED_RESULT_RECORDED',
              outputRefs: []
            })
          }
          phase = 'output-version'
          receipt.outputRefs = outputPorts
            .filter((port) => record.outputPorts?.includes(port.id))
            .map(
              ({ id: portId }) =>
                this.assets.submit(
                  {
                    projectId: input.projectId,
                    nodeId: command.targetNodeId,
                    portId,
                    submissionId: `command:${createHash('sha256')
                      .update(
                        JSON.stringify(
                          composite || outputPorts.length > 1
                            ? [input.projectId, input.commandId, portId]
                            : [input.projectId, input.commandId]
                        )
                      )
                      .digest('hex')}`,
                    expectedGraphVersion: project.meta.graphVersion,
                    traceId: command.traceId,
                    spanId: command.spanId
                  },
                  { commandId: command.commandId, leaseId: row.lease_id }
                ).ref
            )
        }
        if (receipt.outputRefs.length > 128) fail('FLOW_OUTPUT_LIMIT', 'output-version')
        phase = 'receipt-persist'
        return this.update(row, receipt)
      })()
    } catch (error) {
      if (error instanceof FlowCommandError || error instanceof FlowAssetError) throw error
      throw new FlowCommandError('FLOW_RECEIPT_STORAGE_FAILED', phase)
    }
  }
}
