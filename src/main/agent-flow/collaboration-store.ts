import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import type { HumanGateDecision } from '../../shared/agent-flow/human-gate'
import type { CollaborationActor, FlowAgentCollaboration } from '../../shared/agent-flow/desktop-tasks'

export type CollaborationEvent = Omit<FlowAgentCollaboration, 'editedOutput'> & {
  actor?: CollaborationActor
  reply?: string
  childTaskId?: string
  humanDecision?: HumanGateDecision
}
function collaborationSignature(input: FlowAgentCollaboration): string {
  const signature = canonicalFlowJson(input)
  return input.editedOutput
    ? 'sha256:' + createHash('sha256').update(signature).digest('hex')
    : signature
}

export class FlowCollaborationStore {
  constructor(private readonly db: Database.Database) {}
  read(thread: string): CollaborationEvent[] {
    return (
      this.db
        .prepare('SELECT body_json FROM flow_agent_collaboration WHERE thread=? ORDER BY revision')
        .all(thread) as Array<{ body_json: string }>
    ).map((row) => JSON.parse(row.body_json))
  }
  check(thread: string, input: FlowAgentCollaboration): CollaborationEvent | null {
    const row = this.db
      .prepare(
        'SELECT signature,body_json FROM flow_agent_collaboration WHERE thread=? AND event_id=?'
      )
      .get(thread, input.eventId) as { signature: string; body_json: string } | undefined
    if (row) {
      if (row.signature !== collaborationSignature(input))
        throw new AgentRuntimeError('COLLABORATION_INTENT_CONFLICT', 'collaboration')
      return JSON.parse(row.body_json)
    }
    const events = this.read(thread)
    if (events.length !== input.revision)
      throw new AgentRuntimeError('COLLABORATION_REVISION_CONFLICT', 'collaboration')
    if (events.length >= 40) throw new AgentRuntimeError('COLLABORATION_LIMIT', 'collaboration')
    return null
  }
  append(
    thread: string,
    input: FlowAgentCollaboration,
    extra: Pick<CollaborationEvent, 'reply' | 'childTaskId' | 'actor' | 'humanDecision'> = {}
  ): void {
    this.db.transaction(() => {
      if (this.check(thread, input)) return
      // Edited text/JSON belongs to its immutable asset, not the discussion/context log.
      const event = { ...input }
      delete event.editedOutput
      this.db
        .prepare('INSERT INTO flow_agent_collaboration VALUES (?,?,?,?,?)')
        .run(
          thread,
          input.eventId,
          input.revision + 1,
          collaborationSignature(input),
          JSON.stringify({ ...event, ...extra })
        )
    })()
  }
}
