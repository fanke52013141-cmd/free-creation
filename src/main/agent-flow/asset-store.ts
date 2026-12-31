import { NodeExecuteCommandSchema, type FlowCommandReceipt } from '../../shared/agent-flow/commands'
import { savedCard, buildProjectionShape, DETERMINISTIC_OUTPUT_SOURCES } from '../../shared/agent-access/run-ops'
import { savedNodeOutputs } from '../../shared/agent-access/saved-output'
import { visibleOutputs, matchesPinnedAsset } from '../../shared/engine/output-visibility'
import type { RawNodeOutputs } from '../../shared/engine/values'
import { projectCompositeOutputs } from '../../shared/composite/outputs'
import { resolveCompositeTarget } from './composite-target'
import { fixedFlowImage, fixedFlowMedia, FLOW_VIDEO_OUTPUT_MAX_BYTES } from './image-assets'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { createHash, randomUUID } from 'node:crypto'
import type { ProjectFile } from '../../shared/types'
import type { NodeShape } from '../../shared/engine/executor-types'
import { CoordinationStore } from './coordination-store'
import { FlowTaskStore, agentThread } from './task-store'
import { FlowReviewStore } from './review-store'
import {
  DETERMINISTIC_PROJECTIONS,
  readPinnedOutputs
} from '../../shared/engine/deterministic-projections'
import {
  AgentFlowAssetRefSchema,
  type AgentFlowAssetRef
} from '../../shared/agent-flow/node-contracts'
import { isLegacyArchivedExecutionResult } from '../../shared/engine/archived-execution-result'
import { readStoredNodeRunStatus } from '../../shared/engine/run-status'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { agentReplyOutputProjection } from '../../shared/agent-flow/agent-outputs'
import { flowDeclaredOutputPort } from '../../shared/agent-flow/video-adapter'
import { projectCurrentFlowLocalMediaOutput } from '../../shared/agent-flow/local-media-target'
import {
  AssetSubmitSchema,
  FlowAssetError,
  type AssetSubmit,
  type FlowAssetVersion,
  type FlowAssetValue,
  type FlowAssetSummary
} from '../../shared/agent-flow/assets'

const fixedContentSha256 = z.string().regex(/^[a-f0-9]{64}$/)
const id = AssetSubmitSchema.shape.projectId
const humanEditSchema = z
  .object({
    projectId: id,
    agentNodeId: id,
    taskId: id,
    gateId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    eventId: id,
    roleId: id,
    waitRevision: z.number().int().positive(),
    baseRef: AgentFlowAssetRefSchema,
    value: z.discriminatedUnion('kind', [
      z
        .object({ kind: z.literal('text'), text: z.string().refine((text) => !!text.trim()) })
        .strict(),
      z.object({ kind: z.literal('json'), data: z.json() }).strict()
    ])
  })
  .strict()
type HumanEdit = Omit<z.input<typeof humanEditSchema>, 'value'> & {
  value: { kind: 'text'; text: string } | { kind: 'json'; data: unknown }
}

interface AssetRow {
  version_id: string
  asset_id: string
  project_id: string
  node_id: string
  port_id: string
  ordinal: number
  graph_version: number
  created_at: number
  digest: string
  value_json: string
}
const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
function fail(code: string): never {
  throw new FlowAssetError(code)
}
function summary(row: Omit<AssetRow, 'value_json'>): FlowAssetSummary {
  return {
    ref: {
      assetId: row.asset_id,
      versionId: row.version_id,
      sourceNodeId: row.node_id,
      sourcePortId: row.port_id
    },
    projectId: row.project_id,
    ordinal: row.ordinal,
    graphVersion: row.graph_version,
    createdAt: row.created_at,
    digest: row.digest
  }
}
function decode(row: AssetRow): FlowAssetVersion {
  return { ...summary(row), value: JSON.parse(row.value_json) }
}

/** Main-only authority. Generic submit reads the saved snapshot, never a caller-supplied value. */
export class FlowAssetStore {
  constructor(
    private readonly db: Database.Database,
    private readonly project: (id: string) => ProjectFile | null
  ) {}

  private isStaleProjection(projectId: string, nodeId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM flow_coordination_runs r JOIN json_each(r.body_json,'$.stageRefreshRequired') n
      WHERE r.project_id=? AND (n.value=? OR EXISTS (
        SELECT 1 FROM json_each(r.body_json,'$.config.graph.nodes') tool
        WHERE json_extract(tool.value,'$.toolOf')=n.value AND json_extract(tool.value,'$.nodeId')=?))
      AND NOT EXISTS (SELECT 1 FROM flow_coordination_runs x WHERE x.project_id=r.project_id AND x.node_id=r.node_id AND x.rowid>r.rowid)`).get(projectId,nodeId,nodeId)
  }

  private hasUnprojectedRevision(projectId: string,nodeId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM flow_stage_revisions WHERE project_id=? AND phase='published'
      AND json_extract(body_json,'$.input.nodeId')=?`).get(projectId,nodeId)
  }

  /** A fixed historical version may still be read, but must never masquerade as a live output. */
  currentProjectionAvailable(projectId: string, nodeId: string): boolean {
    return !this.isStaleProjection(projectId,nodeId) &&
      !this.hasUnprojectedRevision(projectId,nodeId)
  }

  readSavedOutputs(file:ProjectFile,nodeId:string):RawNodeOutputs {
    if (!this.currentProjectionAvailable(file.meta.id,nodeId)) return {}
    return savedNodeOutputs(file,nodeId,id=>this.read(file.meta.id,id),undefined,
      current => this.currentProjectionAvailable(file.meta.id,current))
  }

  private readRoutedOutputs(file:ProjectFile,nodeId:string):RawNodeOutputs {
    const projectId=file.meta.id
    if (!this.currentProjectionAvailable(projectId,nodeId)) return {}
    return savedNodeOutputs(file,nodeId,id=>this.read(projectId,id),(node,r,outputs)=>{
      if(!r.commandId||!r.commandLeaseId||!r.runId||!r.nodeExecutionId||!r.inputFingerprint||r.effectiveInputPlanHash)return undefined
      const row=this.db.prepare("SELECT command_json,receipt_json FROM flow_commands WHERE project_id=? AND target_node_id=? AND command_id=? AND lease_id=? AND run_id=? AND admitted=1 AND state='committed'").get(projectId,node,r.commandId,r.commandLeaseId,r.runId) as {command_json:string;receipt_json:string}|undefined
      if(!row)return undefined
      try {
        const c=NodeExecuteCommandSchema.parse(JSON.parse(row.command_json)), proof=JSON.parse(row.receipt_json) as FlowCommandReceipt
        if(!c.routedInputEdgeIds||c.effectiveInputPlanHash||proof.effectiveInputPlanHash||c.projectId!==projectId||c.targetNodeId!==node||c.commandId!==r.commandId||proof.projectId!==projectId||proof.targetNodeId!==node||proof.commandId!==r.commandId||proof.runId!==r.runId||proof.taskId!==c.taskId||proof.state!=='committed'||proof.nodeExecutionId!==r.nodeExecutionId||proof.inputFingerprint!==r.inputFingerprint||canonicalFlowJson(c.inputs)!==canonicalFlowJson(r.fixedInputs)||canonicalFlowJson(proof.inputs)!==canonicalFlowJson(c.inputs))return undefined
        const pairs=Object.entries(outputs)
        if(!pairs.length||proof.outputRefs.length!==pairs.length)return undefined
        for(const [port,value] of pairs){
          const ref=proof.outputRefs.find(v=>v.sourceNodeId===node&&v.sourcePortId===port)
          if(!ref||!matchesPinnedAsset(projectId,ref,{[port]:value},this.read(projectId,ref.versionId)))return undefined
        }
        return c.routedInputEdgeIds
      } catch{return undefined}
    }, current => this.currentProjectionAvailable(projectId,current))
  }

  /** Explicitly privileged graph handoff. The ordinary IPC endpoint never takes this selector. */
  submitForFlow(raw:AssetSubmit): FlowAssetVersion {return this.projectSubmission(raw,'commit',undefined,'flow')}
  previewForFlow(raw:AssetSubmit): FlowAssetValue {return this.projectSubmission(raw,'preview',undefined,'flow')}

  /** A canvas edge names a publisher; the version names its actual producer. Prove
   * one-to-one relay from the saved successful task AND its project-local SQLite row.
   * A composite JSON envelope is not itself any one of the contained versions. */
  publishedAgentPortVersion(file: ProjectFile, nodeId: string, portId: string): FlowAssetVersion {
    return this.agentPortOrigin(file,nodeId,portId).origin
  }

  private agentPortOrigin(file: ProjectFile, nodeId: string, portId: string, legacyReviewId?: string):
    {origin: FlowAssetVersion; legacy: boolean} {
    if (!this.currentProjectionAvailable(file.meta.id,nodeId)) fail('ASSET_OUTPUT_UNAVAILABLE')
    if (portId !== 'out-text' && portId !== 'out-json') fail('ASSET_PORT_INVALID')
    const record = buildProjectionShape(file, nodeId)
    const run = record?.meta.nodeRun as { runId?: string } | undefined
    if (!record || record.props.nodeType !== 'agent' || isLegacyArchivedExecutionResult(record) ||
      readPinnedOutputs(record.meta.pinnedOutput) ||
      readStoredNodeRunStatus(run) !== 'success') fail('ASSET_OUTPUT_UNAVAILABLE')
    let result
    try { result = JSON.parse(String(record.meta.nodeResult ?? '')) }
    catch { fail('ASSET_OUTPUT_INVALID') }
    if (result?.schemaVersion !== 1 || typeof result.taskId !== 'string' || !result.taskId)
      fail('ASSET_OUTPUT_INVALID')
    const projectId = file.meta.id
    const task = this.completedAgentOutputRefs(projectId, nodeId, result.taskId)
    if (!task) fail('ASSET_OUTPUT_UNAVAILABLE')
    const legacy = !Object.hasOwn(result,'refs')
    if (legacy) {
      // Earlier professional renderers saved a presentation run ID and no refs.
      // This is admissible ONLY for their bound review, proven by both durable
      // task owners and the frozen graph. It is never a normal command handoff.
      if (!legacyReviewId) fail('ASSET_OUTPUT_INVALID')
      const parent = this.db.prepare(
        "SELECT json_extract(snapshot_json,'$.coordinatorTaskId') AS id FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=? AND task_id=? AND state='completed'"
      ).get(projectId,nodeId,result.taskId) as {id:string|null}|undefined
      const run = parent?.id ? new CoordinationStore(this.db).byTask(projectId,parent.id) : null
      const graph = run?.config.graph, child = run?.children.filter(c=>c.nodeId===nodeId).at(-1)
      if (!run || !graph || graph.inputProtocol==='scoped-v2' || child?.state!=='completed' || child.taskId!==result.taskId ||
        canonicalFlowJson(child.outputs)!==canonicalFlowJson(task) ||
        !graph.nodes.some(n=>n.nodeId===nodeId && n.kind==='agent' && !!n.professional) ||
        !graph.edges.some(e=>e.from.nodeId===nodeId && e.from.portId===portId && e.to.nodeId===legacyReviewId) ||
        !run.reviews?.some(r=>r.nodeId===legacyReviewId && r.responsibleNodeId===nodeId)) fail('ASSET_OUTPUT_INVALID')
    } else if (run?.runId !== result.taskId || !Array.isArray(result.refs) ||
       canonicalFlowJson(task) !== canonicalFlowJson(result.refs)) fail('ASSET_OUTPUT_INVALID')
    const versions = this.resolveInputs(projectId, task)
    const projected = agentReplyOutputProjection(task, versions.map(v => v.value))
    if (!projected[portId] || !result.outputs || canonicalFlowJson(result.outputs) !== canonicalFlowJson(projected))
      fail('ASSET_OUTPUT_INVALID')
    const ports = versions.map(v => v.value.kind === 'text' || v.value.kind === 'markdown' ? 'out-text' : 'out-json')
    if (ports.length !== new Set(ports).size) fail('FLOW_REVIEW_SUBJECT_SELECTION_REQUIRED')
    const version = versions[ports.indexOf(portId)]
    // JSON-encoded media descriptors are projections, not fixed media payloads.
    if (!version || !['text','markdown','json'].includes(version.value.kind))
      fail('FLOW_REVIEW_SUBJECT_SELECTION_REQUIRED')
    return {origin:version,legacy}
  }

  /** Original for all modern cards; a dedicated host-only receipt for explicitly
   * supported historical professional cards. No public submission ID can create it. */
  reviewAgentPort(file:ProjectFile, source:{nodeId:string;portId:string}, reviewNodeId:string,
    bindingSignature:string, index:number, submit?:{traceId:string;spanId:string}): {origin:FlowAssetVersion; reviewed:FlowAssetVersion} {
    const {origin,legacy} = this.agentPortOrigin(file,source.nodeId,source.portId,reviewNodeId)
    if (!legacy) return {origin,reviewed:origin}
    const submissionId = hash(canonicalFlowJson(['legacy-origin@1',reviewNodeId,bindingSignature,index,origin.ref]))
    const reviewed = submit ? this.submitForReview({...submit,...source,projectId:file.meta.id,
      expectedGraphVersion:file.meta.graphVersion,submissionId}) : this.readSubmission(file.meta.id,'review/'+submissionId)
    if (!reviewed || reviewed.ref.sourceNodeId!==source.nodeId || reviewed.ref.sourcePortId!==source.portId)
      fail('ASSET_OUTPUT_INVALID')
    return {origin,reviewed}
  }

  private completedAgentOutputRefs(projectId: string, nodeId: string, taskId: string): AgentFlowAssetRef[] | null {
    const row = this.db.prepare(
      "SELECT output_refs_json FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=? AND task_id=? AND state='completed'"
    ).get(projectId, nodeId, taskId) as {output_refs_json: string} | undefined ??
      this.db.prepare(
        "SELECT json_extract(body_json,'$.outputs') AS output_refs_json FROM flow_coordination_runs WHERE project_id=? AND node_id=? AND task_id=? AND json_extract(body_json,'$.state')='completed'"
      ).get(projectId, nodeId, taskId) as {output_refs_json: string} | undefined
    if (!row) return null
    return z.array(AgentFlowAssetRefSchema).max(128).parse(JSON.parse(row.output_refs_json))
  }

  /** Unrepresentable as a public submission ID. Scope is assigned here after validating the caller's ID. */
  submitForReview(raw: AssetSubmit): FlowAssetVersion {
    return this.projectSubmission(raw, 'commit', undefined, 'review')
  }

  submit(raw: AssetSubmit, commandPermit?: { commandId: string; leaseId: string }): FlowAssetVersion {
    return this.projectSubmission(raw, 'commit', commandPermit)
  }

  /** Main-only read: validate the same source and output as submit, without issuing a fixed version or receipt. */
  previewSubmission(raw: AssetSubmit): FlowAssetValue {
    return this.projectSubmission(raw, 'preview')
  }

  private projectSubmission(raw: AssetSubmit, mode: 'preview',commandPermit?:undefined,scope?:'canvas'|'flow'): FlowAssetValue
  private projectSubmission(raw: AssetSubmit, mode: 'commit', commandPermit?: { commandId: string; leaseId: string },scope?:'canvas'|'flow'|'review'): FlowAssetVersion
  private projectSubmission(
    raw: AssetSubmit, mode: 'preview' | 'commit', commandPermit?: { commandId: string; leaseId: string },scope:'canvas'|'flow'|'review'='canvas'
  ): FlowAssetVersion | FlowAssetValue {
    const input = AssetSubmitSchema.parse(raw)
    const receiptId = scope === 'review' ? 'review/' + input.submissionId : input.submissionId
    const signature = hash(JSON.stringify([input.nodeId, input.portId, input.expectedGraphVersion]))
    let phase = 'project-read'
    try {
      return this.db.transaction(() => {
        const project = this.project(input.projectId) ?? fail('ASSET_PROJECT_MISSING')
        phase = 'receipt-lookup'
        const previous = this.db
          .prepare(
            'SELECT signature, version_id FROM flow_asset_submissions WHERE project_id = ? AND submission_id = ?'
          )
          .get(input.projectId, receiptId) as
          { signature: string; version_id: string } | undefined
        if (previous) {
          if (previous.signature !== signature) fail('ASSET_SUBMISSION_CONFLICT')
          phase = 'receipt-read'
          const version = this.read(input.projectId, previous.version_id)
          phase = 'transaction-commit'
          return mode === 'preview' ? version.value : version
        }
        phase = 'revision'
        if (project.meta.graphVersion !== input.expectedGraphVersion)
          fail('ASSET_REVISION_CONFLICT')
        phase = 'occupancy'
        this.assertWritable(input.projectId, input.nodeId, commandPermit)
        // D4 retains the saved canvas for comparison. No new ordinary submission can
        // use it while the latest owning flow marks this output stale or awaits projection.
        if (this.hasUnprojectedRevision(input.projectId,input.nodeId) ||
          (this.isStaleProjection(input.projectId,input.nodeId) &&
           !this.authorizedRefreshOutput(input.projectId,input.nodeId,commandPermit)))
          fail('ASSET_OUTPUT_UNAVAILABLE')
        phase = 'source-projection'
        const card = savedCard(project, input.nodeId)
        if (card.invalid) fail('ASSET_OUTPUT_UNAVAILABLE')
        if (!card.record || typeof card.record.id !== 'string') fail('ASSET_NODE_MISSING')
        const shape = buildProjectionShape(project, input.nodeId)
        const record = (shape
          ? { ...card.record, props: { ...card.record.props as Record<string, unknown>, ...shape.props }, meta: shape.meta }
          : card.record
        ) as unknown as NodeShape & { id: string; type: string }
        const projection =
          DETERMINISTIC_PROJECTIONS[
            record.props?.nodeType as keyof typeof DETERMINISTIC_PROJECTIONS
          ]
        if (!Object.hasOwn(DETERMINISTIC_PROJECTIONS, record.props?.nodeType) || !projection)
          fail('ASSET_TYPE_UNSUPPORTED')
        const pinned = readPinnedOutputs(
          (record.meta as Record<string, unknown> | undefined)?.pinnedOutput
        )
        // Same pinned-first rule as the public renderer projection.
        const runStatus = readStoredNodeRunStatus(record.meta?.nodeRun)
        if(commandPermit) {
          const receipt=record.meta?.nodeRun as {commandId?:string;commandLeaseId?:string}|undefined
          if(pinned || runStatus!=='success'||receipt?.commandId!==commandPermit.commandId||receipt?.commandLeaseId!==commandPermit.leaseId)fail('ASSET_OUTPUT_UNAVAILABLE')
        }
        if (
          !pinned &&
          [
            'processor',
            'ai-process',
            'human-task',
            'agent',
            'video',
            'image-gen',
            'image-edit',
            'speech',
            'tts',
            'timeline'
          ].includes(record.props.nodeType) &&
          runStatus &&
          runStatus !== 'success'
        )
          fail('ASSET_OUTPUT_UNAVAILABLE')
        // AF-01：ai-process/human-task 的正式交付端口由保存配置派生（与适配器同源），
        // 不再硬编码 out-text；其余节点保持静态声明端口。
        const configDerivedPort =
          record.props.nodeType === 'ai-process' || record.props.nodeType === 'human-task'
            ? flowDeclaredOutputPort(record.props.nodeType, record.props.config)
            : null
        if (
          (record.props.nodeType === 'ai-process' || record.props.nodeType === 'human-task') &&
          !configDerivedPort
        )
          fail('ASSET_OUTPUT_UNAVAILABLE')
        const declaredPort =
          record.props.nodeType === 'text'
            ? 'out-text'
            : record.props.nodeType === 'ai-process' || record.props.nodeType === 'human-task'
              ? configDerivedPort!
              : record.props.nodeType === 'json'
                ? 'out-json'
                : record.props.nodeType === 'audio'
                  ? 'out-audio'
                  : ['image-gen', 'image-edit'].includes(record.props.nodeType)
                    ? 'out-image'
                    : record.props.nodeType === 'speech'
                      ? 'out-audio'
                      : record.props.nodeType === 'tts'
                        ? 'out-json'
                        : ['video', 'video-asset', 'timeline', 'image'].includes(
                              record.props.nodeType
                            )
                          ? record.props.nodeType === 'image'
                            ? 'out-image'
                            : 'out-video'
                          : 'out-value'
        let fixedAgentOutput: FlowAssetVersion | undefined
        const composite =
          record.props.nodeType === 'composite'
            ? resolveCompositeTarget(
                this.db,
                record.props.config,
                record.meta as Record<string, unknown> | undefined
              )
            : null
        if (record.props.nodeType === 'composite') {
          if (!composite?.outputs.some((port) => port.id === input.portId))
            fail('ASSET_PORT_INVALID')
          if (pinned || runStatus !== 'success') fail('ASSET_OUTPUT_UNAVAILABLE')
        } else if (record.props.nodeType === 'agent') {
          if (!['out-text', 'out-json'].includes(input.portId)) fail('ASSET_PORT_INVALID')
          if (runStatus !== 'success') fail('ASSET_OUTPUT_UNAVAILABLE')
          const result = JSON.parse(record.meta?.nodeResult ?? '{}')
          if (typeof result.taskId !== 'string') fail('ASSET_OUTPUT_UNAVAILABLE')
          const outputRefs = this.completedAgentOutputRefs(input.projectId, input.nodeId, result.taskId)
          if (!outputRefs || pinned) fail('ASSET_OUTPUT_UNAVAILABLE')
          const versions = this.resolveInputs(input.projectId, outputRefs)
          const expected = agentReplyOutputProjection(
            outputRefs,
            versions.map((version) => version.value)
          )
          const actual = projection(record)[input.portId]
          if (
            !actual ||
            !expected[input.portId as 'out-text' | 'out-json'] ||
            canonicalFlowJson(expected[input.portId as 'out-text' | 'out-json']) !==
              canonicalFlowJson(actual)
          )
            fail('ASSET_OUTPUT_INVALID')
          // A completed Agent may already own the exact fixed version (e.g. a human
          // edit). Re-freezing that delivery must not manufacture a second version.
          if (
            versions.length === 1 &&
            versions[0].ref.sourceNodeId === input.nodeId &&
            versions[0].ref.sourcePortId === input.portId
          )
            fixedAgentOutput = versions[0]
        } else if (record.props.nodeType === 'ai-review') {
          const review = new FlowReviewStore(this.db).latest(input.projectId, input.nodeId)
          if (
            !review ||
            pinned ||
            runStatus !== 'success' ||
            !['out-review', 'out-feedback'].includes(input.portId)
          )
            fail('ASSET_OUTPUT_UNAVAILABLE')
          if (
            canonicalFlowJson(JSON.parse(record.meta?.nodeResult ?? '{}')) !==
            canonicalFlowJson(review.decision)
          )
            fail('ASSET_OUTPUT_INVALID')
        } else if (record.props.nodeType === 'asr-subtitle') {
          // ASR's two outputs must both belong to this successful run, never pinned or stale.
          if (!['out-subtitle', 'out-text'].includes(input.portId)) fail('ASSET_PORT_INVALID')
          if (pinned || runStatus !== 'success') fail('ASSET_OUTPUT_UNAVAILABLE')
        } else if (input.portId !== declaredPort) fail('ASSET_PORT_INVALID')
        if (pinned && Object.keys(pinned).some((key) => key !== declaredPort))
          fail('ASSET_OUTPUT_INVALID')
        const strictLocalOutput =
          record.props.nodeType === 'asr-subtitle' ||
          (record.props.nodeType === 'timeline' && Boolean(commandPermit))
        const ordinary=():RawNodeOutputs=>{
          if (!commandPermit && project.nodes.some(n=>n.id===input.nodeId)) return scope==='flow'?this.readRoutedOutputs(project,input.nodeId):this.readSavedOutputs(project,input.nodeId)
          const view=visibleOutputs(record,DETERMINISTIC_OUTPUT_SOURCES[record.props.nodeType],()=>projection(record))
          const rawRef=(record.meta as Record<string,unknown>|undefined)?.flowAssetRef
          if(view.kind==='pinned' && rawRef!=null) {
            try {const ref=AgentFlowAssetRefSchema.parse(JSON.parse(String(rawRef)))
              if(!matchesPinnedAsset(input.projectId,ref,view.outputs,this.read(input.projectId,ref.versionId))) return {}
            } catch{return {}}
          }
          return view.outputs
        }
        let value = strictLocalOutput
          ? projectCurrentFlowLocalMediaOutput(record, input.portId)
          : composite
            ? projectCompositeOutputs({
                ...record,
                meta: { ...record.meta, compositeManifest: composite.manifest }
              })[input.portId]
            : ordinary()[input.portId]
        if (!value) fail('ASSET_OUTPUT_UNAVAILABLE')
        if (
          (record.props.nodeType === 'json' && value.kind !== 'json') ||
          (record.props.nodeType === 'text' && value.kind !== 'text' && value.kind !== 'markdown')
        )
          fail('ASSET_OUTPUT_INVALID')
        if (
          value.kind !== 'text' &&
          value.kind !== 'markdown' &&
          value.kind !== 'json' &&
          value.kind !== 'video' &&
          value.kind !== 'image' &&
          value.kind !== 'audio'
        )
          fail('ASSET_VALUE_UNSUPPORTED')
        if (value.kind === 'image') {
          if (
            !['image', 'image-gen', 'image-edit', 'composite', 'human-task'].includes(
              record.props.nodeType
            ) ||
            pinned
          )
            fail('ASSET_OUTPUT_INVALID')
          value = fixedFlowImage(this.db, input.projectId, value)
        }
        if (value.kind === 'audio') {
          if (!['audio', 'speech', 'composite'].includes(record.props.nodeType) || pinned)
            fail('ASSET_OUTPUT_INVALID')
          value = fixedFlowMedia(this.db, input.projectId, value)
        }
        if (
          value.kind === 'video' &&
          ['video-asset', 'timeline', 'composite', 'human-task'].includes(record.props.nodeType) &&
          !pinned
        ) {
          // 轨道线的成片与视频资产同源：都是本机已落盘的固定媒体，直接固化引用。
          value = fixedFlowMedia(this.db, input.projectId, value, {
            maxBytes: FLOW_VIDEO_OUTPUT_MAX_BYTES
          })
        } else if (value.kind === 'video') {
          if (
            record.props.nodeType !== 'video' ||
            !commandPermit ||
            pinned ||
            runStatus !== 'success'
          )
            fail('ASSET_OUTPUT_INVALID')
          const task = this.db
            .prepare(
              "SELECT output FROM tasks WHERE project_id=? AND node_id=? AND kind='video' AND status='success' AND json_extract(input,'$.flowCommandId')=?"
            )
            .get(input.projectId, input.nodeId, commandPermit.commandId) as
            { output: string } | undefined
          const saved = task ? JSON.parse(task.output) : null
          const media = this.db
            .prepare('SELECT path,mime,kind FROM media WHERE id=?')
            .get(value.mediaId) as { path: string; mime: string; kind: string } | undefined
          if (
            !saved ||
            saved.mediaId !== value.mediaId ||
            saved.videoMaterialization?.phase !== 'committed' ||
            !media ||
            media.kind !== 'video' ||
            media.path !== value.mediaPath ||
            media.mime !== value.mime
          )
            fail('ASSET_OUTPUT_INVALID')
        }
        // Canvas media may omit a digest; fixed image/audio values never may. Both
        // paths expose exactly the same checked value after its bytes were verified above.
        const fixedValue: FlowAssetValue =
          value.kind === 'image' || value.kind === 'audio'
            ? { ...value, contentSha256: fixedContentSha256.parse(value.contentSha256) }
            : value
        const body = JSON.stringify(fixedValue)
        if (Buffer.byteLength(body, 'utf8') > 1024 * 1024) fail('ASSET_VALUE_TOO_LARGE')
        if (mode === 'preview') return fixedValue
        phase = 'version-persist'
        const versionId =
          fixedAgentOutput && fixedAgentOutput.digest === hash(body)
            ? fixedAgentOutput.ref.versionId
            : this.appendVersion(
                input.projectId,
                input.nodeId,
                input.portId,
                project.meta.graphVersion,
                body
              )
        phase = 'receipt-persist'
        this.db
          .prepare('INSERT INTO flow_asset_submissions VALUES (?, ?, ?, ?)')
          .run(input.projectId, receiptId, signature, versionId)
        const version = this.read(input.projectId, versionId)
        phase = 'transaction-commit'
        return version
      })()
    } catch (error) {
      throw new FlowAssetError(
        error instanceof FlowAssetError ? error.code : 'ASSET_STORAGE_FAILED',
        phase
      )
    }
  }

  readSubmission(projectId: string, submissionId: string): FlowAssetVersion | null {
    if (!this.project(projectId)) fail('ASSET_PROJECT_MISSING')
    const receipt = this.db
      .prepare(
        'SELECT version_id FROM flow_asset_submissions WHERE project_id = ? AND submission_id = ?'
      )
      .get(projectId, submissionId) as { version_id: string } | undefined
    return receipt ? this.read(projectId, receipt.version_id) : null
  }

  /**
   * W4/C2 受控联网搜索资产来源：搜索结果无对应画布节点，不能走 submit 的画布投影。
   * 由 main 侧搜索结算直接写入固定 JSON 资产（agent 节点 out-json 端口），幂等 submissionId。
   * 结果成为 committed 回执候选资产，finish_task/人工选择只能引用固定引用——非静默采用。
   * 红线：只存搜索结果结构化值（标题/链接/摘要），不存密钥；值大小有界。
   */
  submitSearchResult(input: {
    projectId: string
    agentNodeId: string
    submissionId: string
    data: unknown
  }): FlowAssetVersion {
    return this.submitHostJsonResult(input, 'search')
  }

  /** Only the configured private MCP host may call this inside its receipt transaction. */
  submitControlledMcpResult(input: {
    projectId: string
    carrierNodeId: string
    businessActionId: string
    data: unknown
  }): FlowAssetVersion {
    return this.submitHostJsonResult({
      projectId: input.projectId, agentNodeId: input.carrierNodeId,
      submissionId: 'flow-mcp:' + input.businessActionId, data: input.data
    }, 'flow-mcp')
  }

  private submitHostJsonResult(input: {
    projectId: string; agentNodeId: string; submissionId: string; data: unknown
  }, source: 'search' | 'flow-mcp'): FlowAssetVersion {
    if (source === 'flow-mcp' && !this.db.inTransaction) fail('ASSET_MCP_RECEIPT_REQUIRED')
    const portId = 'out-json'
    const signature = hash(JSON.stringify(source === 'search'
      ? [input.agentNodeId, portId, input.submissionId]
      : [source, input.agentNodeId, portId, input.submissionId]))
    let phase = 'project-read'
    try {
      return this.db.transaction(() => {
        const project = this.project(input.projectId) ?? fail('ASSET_PROJECT_MISSING')
        phase = 'receipt-lookup'
        const previous = this.db
          .prepare(
            'SELECT signature, version_id FROM flow_asset_submissions WHERE project_id = ? AND submission_id = ?'
          )
          .get(input.projectId, input.submissionId) as
          { signature: string; version_id: string } | undefined
        if (previous) {
          if (previous.signature !== signature) fail('ASSET_SUBMISSION_CONFLICT')
          return this.read(input.projectId, previous.version_id)
        }
        phase = 'value-validate'
        const value = { kind: 'json' as const, data: input.data }
        const body = JSON.stringify(value)
        if (Buffer.byteLength(body, 'utf8') > 1024 * 1024) fail('ASSET_VALUE_TOO_LARGE')
        phase = 'version-persist'
        const versionId = this.appendVersion(
          input.projectId,
          input.agentNodeId,
          portId,
          project.meta.graphVersion,
          body
        )
        phase = 'receipt-persist'
        this.db
          .prepare('INSERT INTO flow_asset_submissions VALUES (?, ?, ?, ?)')
          .run(input.projectId, input.submissionId, signature, versionId)
        return this.read(input.projectId, versionId)
      })()
    } catch (error) {
      throw new FlowAssetError(
        error instanceof FlowAssetError ? error.code : 'ASSET_STORAGE_FAILED',
        phase
      )
    }
  }

  /**
   * 只供宿主在核验真人、当前门禁和唯一候选后调用；不开放通用 IPC 写值入口。
   * 外层事务还须写采用决定。此处的 savepoint 保证版本及幂等回执同时成功或同时撤销。
   * 旧稿来自其他节点时不改写其历史，定稿归属本 Agent 的正式输出端口。
   */
  submitHumanEditedOutput(input: HumanEdit): FlowAssetVersion {
    let phase = 'admission'
    try {
      if (!this.db.inTransaction) fail('ASSET_TRANSACTION_REQUIRED')
      return this.db.transaction(() => {
        phase = 'value-validate'
        if (!humanEditSchema.safeParse(input).success) fail('ASSET_OUTPUT_INVALID')
        // Normalize the outer field order exactly as projectAgentOutputs does.
        const value =
          input.value.kind === 'text'
            ? { kind: 'text', text: input.value.text }
            : { kind: 'json', data: input.value.data }
        const body = JSON.stringify(value, (key, item: unknown) => {
          if (!key.isWellFormed() || (typeof item === 'string' && !item.isWellFormed()))
            fail('ASSET_OUTPUT_INVALID')
          return item
        })
        if (Buffer.byteLength(body, 'utf8') > 1024 * 1024) fail('ASSET_VALUE_TOO_LARGE')
        const portId = input.value.kind === 'text' ? 'out-text' : 'out-json'
        const digest = hash(canonicalFlowJson(input.value))

        phase = 'project-read'
        const project = this.project(input.projectId)
        if (!project || project.meta.id !== input.projectId) fail('ASSET_PROJECT_MISSING')
        phase = 'source-projection'
        const snapshot = project.tldrawSnapshot as { store?: Record<string, unknown> } | undefined
        const agent = snapshot?.store?.[input.agentNodeId] as
          (NodeShape & { id: string; type: string }) | undefined
        if (!agent || agent.id !== input.agentNodeId || agent.type !== 'node-card')
          fail('ASSET_NODE_MISSING')
        if (agent.props?.nodeType !== 'agent') fail('ASSET_TYPE_UNSUPPORTED')
        const [base] = this.resolveInputs(input.projectId, [input.baseRef])
        if (
          base.value.kind !== input.value.kind &&
          !(base.value.kind === 'markdown' && input.value.kind === 'text')
        )
          fail('ASSET_OUTPUT_INVALID')
        // A processor/composite may use out-value or a custom port. For a typed port,
        // the original fixed value and the port must agree, not merely the incoming edit.
        const source = base.ref.sourcePortId
        if (
          (base.ref.sourceNodeId === input.agentNodeId && source !== portId) ||
          (['out-json', 'out-review'].includes(source) && portId !== 'out-json') ||
          (['out-text', 'out-markdown', 'out-feedback'].includes(source) &&
            portId !== 'out-text') ||
          ['out-image', 'out-video', 'out-audio'].includes(source)
        )
          fail('ASSET_PORT_INVALID')

        // '/' is outside public submission IDs: a renderer cannot reserve an edit receipt.
        const submissionId = 'human-edit/' + hash(JSON.stringify([input.taskId, input.eventId]))
        const signature = hash(
          canonicalFlowJson([
            input.projectId,
            input.agentNodeId,
            input.taskId,
            input.eventId,
            input.roleId,
            input.gateId,
            input.waitRevision,
            base.ref,
            base.digest,
            portId,
            digest
          ])
        )
        phase = 'receipt-lookup'
        const previous = this.db
          .prepare(
            'SELECT signature, version_id FROM flow_asset_submissions WHERE project_id = ? AND submission_id = ?'
          )
          .get(input.projectId, submissionId) as
          { signature: string; version_id: string } | undefined
        if (previous) {
          if (previous.signature !== signature) fail('ASSET_SUBMISSION_CONFLICT')
          phase = 'receipt-read'
          const version = this.read(input.projectId, previous.version_id)
          if (
            version.ref.sourceNodeId !== input.agentNodeId ||
            version.ref.sourcePortId !== portId ||
            hash(canonicalFlowJson(version.value)) !== digest
          )
            fail('ASSET_INTEGRITY_FAILED')
          return version
        }
        phase = 'occupancy'
        this.assertWritable(input.projectId, input.agentNodeId)
        phase = 'version-persist'
        const versionId = this.appendVersion(
          input.projectId,
          input.agentNodeId,
          portId,
          project.meta.graphVersion,
          body
        )
        phase = 'receipt-persist'
        this.db
          .prepare('INSERT INTO flow_asset_submissions VALUES (?, ?, ?, ?)')
          .run(input.projectId, submissionId, signature, versionId)
        return this.read(input.projectId, versionId)
      })()
    } catch (error) {
      // A malformed (e.g. cyclic) structured-clone input may throw in the JSON parser.
      throw new FlowAssetError(
        error instanceof FlowAssetError
          ? error.code
          : phase === 'value-validate'
            ? 'ASSET_OUTPUT_INVALID'
            : 'ASSET_STORAGE_FAILED',
        phase
      )
    }
  }

  /** Permit only the exact new admitted command, never the stale canvas projection or a
   * historical command/foreign lease. Remaining ordinary submission guards still execute. */
  private authorizedRefreshOutput(
    projectId: string,
    nodeId: string,
    permit?: { commandId: string; leaseId: string }
  ): boolean {
    if (!permit) return false
    const row = this.db
      .prepare(
        `SELECT command_json,task_id FROM flow_commands
      WHERE project_id=? AND target_node_id=? AND command_id=? AND lease_id=?
      AND admitted=1 AND state='pending'`
      )
      .get(projectId, nodeId, permit.commandId, permit.leaseId) as
      { command_json: string; task_id: string } | undefined
    if (!row) return false
    try {
      const command = NodeExecuteCommandSchema.parse(JSON.parse(row.command_json))
      if(command.projectId!==projectId||command.targetNodeId!==nodeId||
        command.taskId!==row.task_id||command.commandId!==permit.commandId)return false
      const store=new CoordinationStore(this.db)
      // Private specialist commands carry the specialist task, not necessarily the
      // parent coordinator field. Resolve it only through the persisted task snapshot.
      const specialist=command.parentCoordinatorTaskId?null:
        new FlowTaskStore(this.db).read(agentThread({projectId,agentNodeId:command.agentNodeId,taskId:command.taskId}))
      const parent=command.parentCoordinatorTaskId??specialist?.snapshot.coordinatorTaskId
      if(!parent)return false
      const run=store.byTask(projectId,parent),admission=run?.stageRefresh
      const target=run?.config.graph?.nodes.find(n=>n.nodeId===nodeId)
      const owner=target?.toolOf??nodeId
      if(!run||!admission||run.state!=='running'||admission.state!=='admitted'||
        admission.scopeRevision!==run.scopeRevision||store.owner(projectId,nodeId)!==run.taskId||
        !run.stageRefreshRequired?.includes(owner)||!admission.approvedNodeIds.includes(owner)||
        admission.taskIds[owner]!==command.taskId)return false
      if(target?.toolOf){
        const stage=run.config.graph?.nodes.find(n=>n.nodeId===owner)
        if(!specialist||specialist.snapshot.projectId!==projectId||specialist.snapshot.agentNodeId!==owner||
          specialist.snapshot.taskId!==command.taskId||specialist.snapshot.coordinatorTaskId!==run.taskId||
          specialist.snapshot.config.interactionMode!==(stage?.participation==='collaborative'&&stage.professional?.approval==='human'?'collaborative':'autonomous')||
          specialist.state!=='running'||
          (specialist.snapshot.config.interactionMode==='collaborative'&&
            canonicalFlowJson(specialist.snapshot.humanGatePolicy?.allowed)!==canonicalFlowJson(['approve']))||
          command.agentNodeId!==owner||!stage?.allowedNodeIds?.includes(nodeId)||
          specialist.snapshot.effectiveInputPlan?.hash!==command.effectiveInputPlanHash||
          !specialist.snapshot.targets.some(t=>t.nodeId===nodeId&&t.contractVersion===command.contractVersion))return false
      }else if(specialist||run.nodeId!==command.agentNodeId||command.parentCoordinatorTaskId!==run.taskId)return false
      return run.children.some(c=>c.nodeId===owner&&c.taskId===command.taskId&&
        c.effectiveInputPlan?.hash===command.effectiveInputPlanHash&&!['cancelled','failed'].includes(c.state))
    } catch {
      return false
    }
  }

  private assertWritable(
    projectId: string,
    nodeId: string,
    commandPermit?: { commandId: string; leaseId: string }
  ): void {
    const occupied = this.db
      .prepare(
        "SELECT command_id, lease_id FROM flow_commands WHERE project_id = ? AND target_node_id = ? AND state IN ('pending', 'unknown')"
      )
      .get(projectId, nodeId) as { command_id: string; lease_id: string } | undefined
    if (
      occupied &&
      (occupied.command_id !== commandPermit?.commandId ||
        occupied.lease_id !== commandPermit?.leaseId)
    )
      fail('ASSET_SOURCE_OCCUPIED')
  }

  private appendVersion(
    projectId: string,
    nodeId: string,
    portId: string,
    graphVersion: number,
    body: string
  ): string {
    const last = this.db
      .prepare(
        'SELECT asset_id, ordinal FROM flow_asset_versions WHERE project_id = ? AND node_id = ? AND port_id = ? ORDER BY ordinal DESC LIMIT 1'
      )
      .get(projectId, nodeId, portId) as { asset_id: string; ordinal: number } | undefined
    const versionId = randomUUID()
    this.db
      .prepare('INSERT INTO flow_asset_versions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(
        versionId,
        last?.asset_id ?? randomUUID(),
        projectId,
        nodeId,
        portId,
        (last?.ordinal ?? 0) + 1,
        graphVersion,
        Date.now(),
        hash(body),
        body
      )
    return versionId
  }

  read(projectId: string, versionId: string): FlowAssetVersion {
    if (!this.project(projectId)) fail('ASSET_PROJECT_MISSING')
    const row = this.db
      .prepare('SELECT * FROM flow_asset_versions WHERE project_id = ? AND version_id = ?')
      .get(projectId, versionId) as AssetRow | undefined
    if (!row) fail('ASSET_VERSION_MISSING')
    if (this.db.prepare(`SELECT 1 FROM flow_stage_revisions WHERE project_id=?
      AND json_extract(body_json,'$.newRef.versionId')=?
      AND json_extract(body_json,'$.newRef.versionId') IS NOT json_extract(body_json,'$.oldRef.versionId')
      AND (phase='withdrawn' OR (phase='decision_saved'
        AND COALESCE(json_extract(body_json,'$.existingGate'),0)=0))`).get(projectId,versionId))
      fail('ASSET_VERSION_MISSING')
    if (hash(row.value_json) !== row.digest) fail('ASSET_INTEGRITY_FAILED')
    const version = decode(row)
    if (version.value.kind === 'image') {
      if (!/^[a-f0-9]{64}$/.test(version.value.contentSha256)) fail('ASSET_INTEGRITY_FAILED')
      fixedFlowImage(this.db, projectId, version.value)
    }
    if (version.value.kind === 'video' && version.value.contentSha256 !== undefined) {
      if (!/^[a-f0-9]{64}$/.test(version.value.contentSha256)) fail('ASSET_INTEGRITY_FAILED')
      fixedFlowMedia(this.db, projectId, version.value, {
        maxBytes: FLOW_VIDEO_OUTPUT_MAX_BYTES
      })
    }
    if (version.value.kind === 'audio') {
      if (!/^[a-f0-9]{64}$/.test(version.value.contentSha256 ?? '')) fail('ASSET_INTEGRITY_FAILED')
      fixedFlowMedia(this.db, projectId, version.value)
    }
    return version
  }

  list(projectId: string, nodeId: string, portId: string): FlowAssetSummary[] {
    if (!this.project(projectId)) fail('ASSET_PROJECT_MISSING')
    const rows = this.db
      .prepare(
        `SELECT v.version_id, v.asset_id, v.project_id, v.node_id, v.port_id, v.ordinal, v.graph_version, v.created_at, v.digest
          FROM flow_asset_versions v
          WHERE v.project_id = ? AND v.node_id = ? AND v.port_id = ?
            AND NOT EXISTS (SELECT 1 FROM flow_stage_revisions r WHERE r.project_id=v.project_id
              AND json_extract(r.body_json,'$.newRef.versionId')=v.version_id
              AND json_extract(r.body_json,'$.newRef.versionId') IS NOT json_extract(r.body_json,'$.oldRef.versionId')
              AND (r.phase='withdrawn' OR (r.phase='decision_saved'
                AND COALESCE(json_extract(r.body_json,'$.existingGate'),0)=0)))
          ORDER BY v.ordinal DESC LIMIT 100`
      )
      .all(projectId, nodeId, portId) as Omit<AssetRow, 'value_json'>[]
    return rows.map(summary)
  }

  /** Ordered immutable reads for C2.2. Ref identity is checked in full, not just versionId. */
  resolveInputs(projectId: string, refs: unknown[]): FlowAssetVersion[] {
    if (refs.length > 128) fail('ASSET_INPUT_LIMIT')
    return refs.map((raw) => {
      const ref = AgentFlowAssetRefSchema.parse(raw)
      const version = this.read(projectId, ref.versionId)
      if (
        version.ref.assetId !== ref.assetId ||
        version.ref.sourceNodeId !== ref.sourceNodeId ||
        version.ref.sourcePortId !== ref.sourcePortId
      )
        fail('ASSET_REFERENCE_MISMATCH')
      return version
    })
  }
}
