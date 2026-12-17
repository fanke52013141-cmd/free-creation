import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  FlowPiSkillGrantScopeSchema,
  FlowPiSkillMethodSchema,
  type FlowPiSkillErrorCode,
  type FlowPiSkillGrantScope,
  type FlowPiSkillMethod,
  type FlowPiSkillTaskPin
} from '../../shared/agent-flow/flow-pi-skill'
import { AgentNodeConfigSchema } from '../../shared/agent-flow/node-contracts'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { ProjectFile } from '../../shared/types'
import { readFlowPiRecipient, requireFlowPiRecipient } from '../model-host/flow-pi-recipient'
import { PiCapabilityStore } from '../pi-capabilities/store'

const fail = (code: FlowPiSkillErrorCode): never => {
  throw new AgentRuntimeError(code, 'professional-pi-skill')
}
const hash = (value: unknown): string =>
  'sha256:' + createHash('sha256').update(canonicalFlowJson(value)).digest('hex')
const keys = (scope: FlowPiSkillGrantScope): string[] =>
  [scope.projectId, scope.coordinatorNodeId, scope.nodeId]

export interface SavedFlowPiSkillScope {
  scope: FlowPiSkillGrantScope
  title: string
  modelDefinitionId: string
  definitionHash: string
  method?: FlowPiSkillMethod
}

/** Main reads only the exact saved graph owner and matching specialist carrier. */
export function savedFlowPiSkillScope(file: ProjectFile, input: FlowPiSkillGrantScope): SavedFlowPiSkillScope {
  const scope = FlowPiSkillGrantScopeSchema.safeParse(input)
  if (!scope.success || file.meta.id !== input.projectId) return fail('FLOW_PI_SKILL_SCOPE_INVALID')
  const nodes = (file.tldrawSnapshot as { store?: Record<string, unknown> } | null)?.store
  type SavedCard = { type?: string; id?: string; props?: { nodeType?: string; config?: string } }
  const cards = (id: string): SavedCard | undefined => nodes?.[id] as SavedCard | undefined
  const configOf = (id: string): ReturnType<typeof AgentNodeConfigSchema.parse> | undefined => {
    const node = cards(id)
    if (node?.type !== 'node-card' || node.id !== id || node.props?.nodeType !== 'agent' ||
        file.nodes.filter((n) => n.id === id && n.type === 'agent').length !== 1) return undefined
    try { return AgentNodeConfigSchema.parse(JSON.parse(node.props.config ?? '')) }
    catch { return undefined }
  }
  const owner = configOf(input.coordinatorNodeId)
  const specialist = configOf(input.nodeId)
  if (owner?.role !== 'coordinator' || owner.executionMode !== 'graph' ||
      owner.graph?.inputProtocol !== 'scoped-v2' || !owner.allowedNodeIds.includes(input.nodeId) ||
      specialist?.role !== 'specialist' || !specialist.modelDefinitionId)
    return fail('FLOW_PI_SKILL_SCOPE_INVALID')
  const stage = owner.graph.nodes.find(({ nodeId }) => nodeId === input.nodeId)
  if (!stage || stage.kind !== 'agent' || stage.toolOf || !stage.professional ||
      (stage.modelDefinitionId && stage.modelDefinitionId !== specialist.modelDefinitionId))
    return fail('FLOW_PI_SKILL_SCOPE_INVALID')
  return { scope: scope.data, title: stage.title, modelDefinitionId: specialist.modelDefinitionId,
    definitionHash: hash([stage, specialist]),
    ...(stage.piSkillMethod ? { method: stage.piSkillMethod } : {}) }
}
type Grant = { method_hash: string; recipient_hash: string; revision: string }
type Metadata = { content_hash: string; installed: number; enabled: number }

/** Independent device-local authorization. This class never installs/enables a
 * Pi package, calls its broker, or exposes tools or resource bytes to the UI. */
export class FlowPiSkillGrantStore {
  private readonly skills: PiCapabilityStore
  constructor(private readonly db: Database.Database) {
    this.skills = new PiCapabilityStore(db)
  }
  revision(scope: FlowPiSkillGrantScope): string | undefined {
    return this.grant(scope)?.revision
  }
  private grant(scope: FlowPiSkillGrantScope): Grant | undefined {
    return this.db.prepare(`SELECT method_hash,recipient_hash,revision FROM flow_pi_skill_grants
      WHERE project_id=? AND coordinator_node_id=? AND node_id=?`).get(...keys(scope)) as Grant | undefined
  }
  declarationHash(input: SavedFlowPiSkillScope): string {
    return hash([input.scope, input.modelDefinitionId, input.definitionHash, input.method])
  }
  authorized(input: SavedFlowPiSkillScope): FlowPiSkillTaskPin | undefined {
    if (!input.method) return
    const grant = this.grant(input.scope)
    const methodHash = this.declarationHash(input)
    if (!grant || grant.method_hash !== methodHash) return
    const recipient = requireFlowPiRecipient(this.db, input.modelDefinitionId, grant.recipient_hash)
    return { grantRevision: grant.revision, methodHash, coordinatorNodeId: input.scope.coordinatorNodeId,
      recipientFingerprint: recipient.fingerprint }
  }
  assertMetadataReady(input: SavedFlowPiSkillScope): FlowPiSkillMethod {
    const method = FlowPiSkillMethodSchema.safeParse(input.method)
    if (!method.success) return fail('FLOW_PI_SKILL_SCOPE_INVALID')
    for (const { pin } of method.data.bindings) {
      const entry = this.db.prepare(`SELECT content_hash,installed,enabled FROM pi_skills
        WHERE project_id=? AND id=? AND version=?`).get(input.scope.projectId, pin.id, pin.version) as Metadata | undefined
      if (!entry || entry.installed !== 1 || entry.enabled !== 1 || entry.content_hash !== pin.contentHash)
        return fail('FLOW_PI_SKILL_NOT_AVAILABLE')
    }
    return method.data
  }
  private content(input: SavedFlowPiSkillScope, method: FlowPiSkillMethod): string {
    const segments: string[] = []
    for (const { pin, resources = [] } of method.bindings) {
      // Hash the whole immutable installed package to verify integrity. Only the
      // core and the explicitly approved manifest keys are projected into a prompt.
      let skill
      try { skill = this.skills.skill(input.scope.projectId, pin) }
      catch { return fail('FLOW_PI_SKILL_NOT_AVAILABLE') }
      if (skill.contentHash !== pin.contentHash || !skill.installed || !skill.enabled)
        return fail('FLOW_PI_SKILL_NOT_AVAILABLE')
      if (typeof skill.instructions !== 'string' || !skill.instructions.trim() ||
          !Array.isArray(skill.requiredTools) || skill.requiredTools.length)
        return fail('FLOW_PI_SKILL_UNSUPPORTED')
      if (!skill.resources || typeof skill.resources !== 'object' || Array.isArray(skill.resources))
        return fail('FLOW_PI_SKILL_NOT_AVAILABLE')
      segments.push(`【固定 Pi 技能正文 · ${pin.id}@${pin.version}】\n${skill.instructions}`)
      for (const path of resources) {
        if (!Object.hasOwn(skill.resources, path) || typeof skill.resources[path] !== 'string')
          return fail('FLOW_PI_SKILL_RESOURCE_MISSING')
        segments.push(`【已授权固定文本资料 · ${pin.id} · ${path}】\n${skill.resources[path]}`)
      }
    }
    const text = segments.join('\n\n')
    if (Buffer.byteLength(text, 'utf8') > 8_192)
      throw new AgentRuntimeError('PROFESSIONAL_METHOD_TOO_LARGE', 'professional-pi-skill')
    return text
  }
  /** Call only after deliberate approval in the exact active window. */
  saveConfirmed(input: SavedFlowPiSkillScope, previousRevision?: string, expectedRecipient?: string): FlowPiSkillTaskPin {
    return this.db.transaction(() => {
      if (this.revision(input.scope) !== previousRevision) return fail('FLOW_PI_SKILL_SCOPE_CHANGED')
      const recipient = expectedRecipient
        ? requireFlowPiRecipient(this.db, input.modelDefinitionId, expectedRecipient)
        : readFlowPiRecipient(this.db, input.modelDefinitionId)
      const method = this.assertMetadataReady(input)
      this.content(input, method)
      const methodHash = this.declarationHash(input)
      const revision = randomUUID()
      this.db.prepare(`INSERT INTO flow_pi_skill_grants
        (project_id,coordinator_node_id,node_id,method_hash,recipient_hash,revision,pins_json)
        VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(project_id,coordinator_node_id,node_id) DO UPDATE SET
          method_hash=excluded.method_hash,recipient_hash=excluded.recipient_hash,revision=excluded.revision,pins_json=excluded.pins_json`)
        .run(...keys(input.scope), methodHash, recipient.fingerprint, revision, canonicalFlowJson(method.bindings.map(({ pin }) => pin)))
      return { methodHash, grantRevision: revision, coordinatorNodeId: input.scope.coordinatorNodeId, recipientFingerprint: recipient.fingerprint }
    }).immediate()
  }
  revoke(scope: FlowPiSkillGrantScope): void {
    this.db.prepare(`DELETE FROM flow_pi_skill_grants
       WHERE project_id=? AND coordinator_node_id=? AND node_id=?`).run(...keys(scope))
  }
  resolve(input: SavedFlowPiSkillScope, expected?: FlowPiSkillTaskPin): {
    pin: FlowPiSkillTaskPin; instructions: string
  } {
    const pin = this.authorized(input)
    if (!pin) return fail('FLOW_PI_SKILL_NOT_AUTHORIZED')
    if (expected && expected.recipientFingerprint !== pin.recipientFingerprint)
      return fail('FLOW_PI_SKILL_RECIPIENT_CHANGED')
    if (expected && canonicalFlowJson(expected) !== canonicalFlowJson(pin))
      return fail('FLOW_PI_SKILL_SCOPE_CHANGED')
    return { pin, instructions: this.content(input, this.assertMetadataReady(input)) }
  }
}
