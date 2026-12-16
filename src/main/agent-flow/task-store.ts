import type Database from 'better-sqlite3'
import type { AccessOutput } from '../../shared/agent-access/registry'
import { createHash } from 'node:crypto'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import {
  AgentTaskSnapshotSchema,
  AgentResumeSchema,
  AgentRuntimeError,
  type AgentTaskSnapshot,
  type FixedSkill,
  type AgentResume
} from '../../shared/agent-flow/runtime-contracts'
import type { AgentFlowAssetRefSchema } from '../../shared/agent-flow/node-contracts'
import type { z } from 'zod'
import { StoredHumanGateSchema, type StoredHumanGate } from '../../shared/agent-flow/human-gate'

export interface AgentTaskRecord {
  snapshot: AgentTaskSnapshot
  skills: FixedSkill[]
  state: 'ready' | 'running' | 'waiting' | 'blocked' | 'completed' | 'failed' | 'cancelled'
  decisions: number
  tools: number
  activeMs: number
  waitRevision: number
  humanGate?: StoredHumanGate
  waitKind: 'human' | 'reconcile' | null
  code?: string
  outputRefs: z.infer<typeof AgentFlowAssetRefSchema>[]
}
interface Row {
  snapshot_json: string
  skills_json: string
  state: AgentTaskRecord['state']
  decisions: number
  tools: number
  active_ms: number
  wait_revision: number
  wait_kind: AgentTaskRecord['waitKind']
  code: string | null
  output_refs_json: string
  human_gate_json: string | null
}
export function agentThread(
  snapshot: Pick<AgentTaskSnapshot, 'projectId' | 'agentNodeId' | 'taskId'>
): string {
  // Hash the structured identity: concatenated user IDs can otherwise collide.
  return createHash('sha256')
    .update(JSON.stringify([snapshot.projectId, snapshot.agentNodeId, snapshot.taskId]))
    .digest('hex')
}
export class FlowTaskStore {
  constructor(readonly db: Database.Database) {}

  /** Read persisted facts without loading prompts, skills, outputs or checkpoint payloads. */
  summary(projectId: string, taskId: string): AccessOutput<'run.get'> | null {
    const row = this.db
      .prepare(
        `SELECT state, wait_revision, wait_kind FROM flow_agent_tasks
      WHERE project_id=? AND task_id=?`
      )
      .get(projectId, taskId) as Pick<Row, 'state' | 'wait_revision' | 'wait_kind'> | undefined
    if (!row) return null
    const waitKind = row.state === 'waiting' || row.state === 'blocked' ? row.wait_kind : null
    return {
      projectId,
      taskId,
      source: 'flow-agent-task' as const,
      state: row.state,
      waitRevision: row.wait_revision,
      waitKind,
      stateReason:
        waitKind === 'reconcile'
          ? 'RECONCILE_REQUIRED'
          : waitKind === 'human'
            ? 'HUMAN_REQUIRED'
            : row.state === 'blocked'
              ? 'TASK_BLOCKED'
              : row.state === 'failed'
                ? 'TASK_FAILED'
                : null,
      reconcileRequired: waitKind === 'reconcile',
      allowedActions: []
    }
  }

  create(raw: unknown, skills: FixedSkill[]): AgentTaskRecord {
    const snapshot = AgentTaskSnapshotSchema.parse(raw)
    const thread = agentThread(snapshot)
    if (JSON.stringify(skills).length > 262144)
      throw new AgentRuntimeError('SKILL_CONTEXT_TOO_LARGE', 'task-bind')
    return this.db.transaction(() => {
      const old = this.db.prepare('SELECT * FROM flow_agent_tasks WHERE thread=?').get(thread) as
        Row | undefined
      if (old) {
        if (canonicalFlowJson(JSON.parse(old.snapshot_json)) !== canonicalFlowJson(snapshot))
          throw new AgentRuntimeError('TASK_INTENT_CONFLICT', 'task-bind')
        return this.read(thread)
      }
      if (
        this.db
          .prepare(
            "SELECT 1 FROM flow_agent_tasks WHERE project_id=? AND agent_node_id=? AND state IN ('ready','running','waiting','blocked')"
          )
          .get(snapshot.projectId, snapshot.agentNodeId)
      )
        throw new AgentRuntimeError('AGENT_TASK_OCCUPIED', 'task-bind')
      this.db
        .prepare(
          `INSERT INTO flow_agent_tasks
        (thread, project_id, task_id, agent_node_id, snapshot_json, skills_json, state)
        VALUES (?, ?, ?, ?, ?, ?, 'ready')`
        )
        .run(
          thread,
          snapshot.projectId,
          snapshot.taskId,
          snapshot.agentNodeId,
          JSON.stringify(snapshot),
          JSON.stringify(skills)
        )
      return this.read(thread)
    })()
  }

  read(thread: string): AgentTaskRecord {
    const row = this.db.prepare('SELECT * FROM flow_agent_tasks WHERE thread=?').get(thread) as
      Row | undefined
    if (!row) throw new AgentRuntimeError('AGENT_TASK_MISSING', 'task-read')
    return {
      snapshot: AgentTaskSnapshotSchema.parse(JSON.parse(row.snapshot_json)),
      skills: JSON.parse(row.skills_json),
      state: row.state,
      decisions: row.decisions,
      tools: row.tools,
      activeMs: row.active_ms,
      waitRevision: row.wait_revision,
      ...(row.human_gate_json ? { humanGate: StoredHumanGateSchema.parse(JSON.parse(row.human_gate_json)) } : {}),
      waitKind: row.wait_kind,
      code: row.code ?? undefined,
      outputRefs: JSON.parse(row.output_refs_json)
    }
  }

  setState(
    thread: string,
    state: AgentTaskRecord['state'],
    code?: string,
    outputs: AgentTaskRecord['outputRefs'] = []
  ): void {
    const old = this.read(thread)
    if (['completed', 'failed', 'cancelled'].includes(old.state) && old.state !== state)
      throw new AgentRuntimeError('TASK_TERMINAL', 'task-state')
    this.db
      .prepare('UPDATE flow_agent_tasks SET state=?, code=?, output_refs_json=? WHERE thread=?')
      .run(state, code ?? null, JSON.stringify(outputs), thread)
  }

  reserve(thread: string, counter: 'decisions' | 'tools'): void {
    this.db.transaction(() => {
      const record = this.read(thread)
      if (record.state !== 'running') throw new AgentRuntimeError('TASK_NOT_RUNNING', 'budget')
      const max =
        counter === 'decisions'
          ? Math.min(record.snapshot.maxDecisions, record.snapshot.config.maxSteps)
          : record.snapshot.maxTools
      if (record[counter] >= max || record.activeMs >= record.snapshot.maxActiveMs)
        throw new AgentRuntimeError('AGENT_BUDGET_EXHAUSTED', 'budget')
      // Reserved before calls; a crash cannot refund a model/tool attempt.
      this.db
        .prepare(`UPDATE flow_agent_tasks SET ${counter}=${counter}+1 WHERE thread=?`)
        .run(thread)
    })()
  }

  charge(thread: string, durationMs: number): void {
    this.db
      .prepare('UPDATE flow_agent_tasks SET active_ms=active_ms+? WHERE thread=?')
      .run(Math.max(0, Math.ceil(durationMs)), thread)
  }

  reserveCommand(thread: string, commandId: string): void {
    this.db.transaction(() => {
      if (
        this.db
          .prepare('SELECT 1 FROM flow_agent_tool_calls WHERE thread=? AND command_id=?')
          .get(thread, commandId)
      )
        return
      this.reserve(thread, 'tools')
      this.db.prepare('INSERT INTO flow_agent_tool_calls VALUES (?, ?)').run(thread, commandId)
    })()
  }

  wait(thread: string, kind: NonNullable<AgentTaskRecord['waitKind']>): number {
    this.db
      .prepare(
        "UPDATE flow_agent_tasks SET state='waiting', wait_kind=?, wait_revision=wait_revision+1, human_gate_json=NULL WHERE thread=?"
      )
      .run(kind, thread)
    return this.read(thread).waitRevision
  }

  /** Create one immutable wait from one checkpoint candidate set, including interruption replay. */
  openHumanGate(
    thread: string,
    proposal: Omit<StoredHumanGate, 'gateId' | 'taskId' | 'waitRevision' | 'roleId'>
  ): StoredHumanGate {
    return this.db.transaction(() => {
      const record = this.read(thread)
      const sameWait = record.state === 'waiting' && record.waitKind === 'human'
      if (!sameWait && record.state !== 'running')
        throw new AgentRuntimeError('TASK_NOT_RUNNING', 'human-gate')
      const waitRevision = record.waitRevision + (sameWait ? 0 : 1)
      const { snapshot } = record
      const scope = {
        ...proposal,
        taskId: snapshot.taskId,
        waitRevision,
        roleId: snapshot.config.humanRole ?? 'owner'
      }
      const gateId = 'sha256:' + createHash('sha256').update(canonicalFlowJson([
        snapshot.projectId,
        snapshot.agentNodeId,
        snapshot.coordinatorTaskId ?? snapshot.taskId,
        snapshot.semanticRevision,
        snapshot.effectiveInputPlan?.hash ?? snapshot.contextManifest?.manifestHash ?? [
          snapshot.directInputs, snapshot.targets.map((target) => [target.nodeId, target.inputs])
        ],
        scope
      ])).digest('hex')
      const gate = StoredHumanGateSchema.parse({ ...scope, gateId })
      if (sameWait && record.humanGate?.gateId === gate.gateId) return record.humanGate
      if (sameWait) throw new AgentRuntimeError('RESUME_CONFLICT', 'human-gate')
      this.db.prepare(
        "UPDATE flow_agent_tasks SET state='waiting', wait_kind='human', wait_revision=?, human_gate_json=? WHERE thread=?"
      ).run(waitRevision, JSON.stringify(gate), thread)
      return gate
    }).immediate()
  }

  private assertGateDecision(thread: string, record: AgentTaskRecord, response: AgentResume): void {
    const decision = response.humanDecision
    const gate = record.humanGate
    if (!gate) {
      if (decision) throw new AgentRuntimeError('RESUME_CONFLICT', 'human-gate')
      return
    }
    if (!decision) throw new AgentRuntimeError('HUMAN_DECISION_REQUIRED', 'human-gate')
    if (decision.gateId !== gate.gateId || !gate.allowed.includes(decision.action))
      throw new AgentRuntimeError('HUMAN_DECISION_NOT_ALLOWED', 'human-gate')
    const adopted = decision.action === 'approve' || decision.action === 'edit'
    if (
      response.accepted !== adopted ||
      canonicalFlowJson(response.selectedOutputs ?? []) !== canonicalFlowJson(decision.outputRefs) ||
      (adopted && !decision.outputRefs.length) ||
      (!adopted && decision.outputRefs.length)
    )
      throw new AgentRuntimeError('HUMAN_DECISION_INVALID', 'human-gate')
    if (decision.legacyContinue) {
      if (
        !gate.legacyContinue ||
        decision.sourceEventId ||
        decision.action !== 'approve' ||
        canonicalFlowJson(gate.proposalRefs) !== canonicalFlowJson(decision.outputRefs)
      )
        throw new AgentRuntimeError('HUMAN_DECISION_REQUIRED', 'human-gate')
      return
    }
    const proof = this.db.prepare(
      'SELECT body_json FROM flow_agent_collaboration WHERE thread=? AND event_id=?'
    ).get(thread, decision.sourceEventId ?? '') as { body_json: string } | undefined
    if (!proof ||
        canonicalFlowJson(JSON.parse(proof.body_json).humanDecision ?? null) !== canonicalFlowJson(decision))
      throw new AgentRuntimeError('HUMAN_DECISION_REQUIRED', 'human-gate')
  }

  response(thread: string, raw: unknown): { response: AgentResume; replay: boolean } {
    const response = AgentResumeSchema.parse(raw)
    const signature = canonicalFlowJson(response)
    return this.db.transaction(() => {
      const record = this.read(thread)
      const old = this.db
        .prepare('SELECT signature FROM flow_agent_responses WHERE thread=? AND event_id=?')
        .get(thread, response.eventId) as { signature: string } | undefined
      if (old) {
        if (old.signature !== signature)
          throw new AgentRuntimeError('RESUME_INTENT_CONFLICT', 'resume')
        return { response, replay: true }
      }
      if (
        record.state !== 'waiting' ||
        response.taskId !== record.snapshot.taskId ||
        response.semanticRevision !== record.snapshot.semanticRevision ||
        response.waitRevision !== record.waitRevision ||
        response.kind !== record.waitKind ||
        (response.kind === 'human' && typeof response.accepted !== 'boolean')
      )
        throw new AgentRuntimeError('RESUME_CONFLICT', 'resume')
      if (response.kind === 'human') this.assertGateDecision(thread, record, response)
      this.db
        .prepare('INSERT INTO flow_agent_responses VALUES (?, ?, ?, ?)')
        .run(thread, response.eventId, signature, response.waitRevision)
      return { response, replay: false }
    }).immediate()
  }

  /**
   * AF-01 / P0-4：本任务是否存在显式人工采用（kind=human 且 accepted=true 的续接记录）。
   * 只认**最近一次等待修订**：早先的采纳不能冒充对后续新等待/新交付的批准，
   * 否则一次「继续」会长期有效，等于把人工门变成一次性开关。只读已持久化事实，不从聊天推断。
   */
  humanAccepted(thread: string, expectedOutputs?: AgentTaskRecord['outputRefs']): boolean {
    const record = this.read(thread)
    if (!record) return false
    const rows = this.db
      .prepare('SELECT signature, wait_revision FROM flow_agent_responses WHERE thread=?')
      .all(thread) as Array<{ signature: string; wait_revision: number }>
    return rows.some((row) => {
      if (row.wait_revision !== record.waitRevision) return false
      try {
        const response = AgentResumeSchema.parse(JSON.parse(row.signature))
        if (response.kind !== 'human' || response.accepted !== true) return false
        if (record.humanGate && response.humanDecision?.gateId !== record.humanGate.gateId) return false
        const outputs = expectedOutputs ?? (record.state === 'completed' ? record.outputRefs : undefined)
        return !outputs || !response.selectedOutputs?.length ||
          canonicalFlowJson(response.selectedOutputs) === canonicalFlowJson(outputs)
      } catch {
        return false
      }
    })
  }
}
