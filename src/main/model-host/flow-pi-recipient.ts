import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { flowChatProtocolSupported, type FlowToolModelBinding } from './flow-model-binding'

const unavailable = (): never => {
  throw new AgentRuntimeError('FLOW_PI_SKILL_RECIPIENT_UNAVAILABLE', 'professional-pi-recipient')
}
const changed = (): never => {
  throw new AgentRuntimeError('FLOW_PI_SKILL_RECIPIENT_CHANGED', 'professional-pi-recipient')
}

interface RecipientRow {
  definition_id: string
  model_id: string
  definition_revision: number
  definition_created_at: string
  definition_enabled: number
  connection_id: string
  connection_revision: number
  connection_created_at: string
  connection_enabled: number
  protocol: string
  base_url: string
  proof_status: string | null
  proof_connection: number | null
  proof_model: number | null
}
export interface FlowPiRecipient {
  definitionId: string
  modelId: string
  connectionId: string
  protocol: string
  baseUrl: string
  requestUrl: string
  fingerprint: string
}

function approvedBase(raw: string): URL {
  let url: URL
  try { url = new URL(raw) } catch { return unavailable() }
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))
    return unavailable()
  return url
}

/** Read identity and already-proven exact revisions in one local snapshot. Nothing
 * selects secret refs, headers, provider keys or prompt text. */
export function readFlowPiRecipient(db: Database.Database, definitionId: string): FlowPiRecipient {
  const row = db.prepare(`SELECT m.id AS definition_id,m.model_id,
      m.agent_tool_calling_revision AS definition_revision,m.created_at AS definition_created_at,
      m.enabled AS definition_enabled,c.id AS connection_id,
      c.agent_tool_calling_revision AS connection_revision,c.created_at AS connection_created_at,
      c.enabled AS connection_enabled,c.protocol,c.base_url,
      v.status AS proof_status,v.connection_revision AS proof_connection,v.model_revision AS proof_model
    FROM model_definitions m JOIN model_connections c ON c.id=m.connection_id
    LEFT JOIN agent_tool_calling_validations v ON v.connection_id=c.id AND v.model_definition_id=m.id
    WHERE m.id=?`).get(definitionId) as RecipientRow | undefined
  if (!row || row.connection_enabled !== 1 || row.definition_enabled !== 1 ||
      !flowChatProtocolSupported(row.protocol) || !row.model_id ||
      row.proof_status !== 'verified' || row.proof_connection !== row.connection_revision ||
      row.proof_model !== row.definition_revision)
    return unavailable()
  const address = approvedBase(row.base_url)
  const baseUrl = address.href.replace(/\/+$/, '')
  const requestUrl = baseUrl + '/chat/completions'
  const value = {
    definitionId: row.definition_id, modelId: row.model_id,
    connectionId: row.connection_id, protocol: row.protocol, baseUrl, requestUrl
  }
  const fingerprint = 'sha256:' + createHash('sha256').update(canonicalFlowJson([
    'flow-pi-recipient-v1', value, row.connection_revision, row.definition_revision,
    row.connection_created_at, row.definition_created_at
  ])).digest('hex')
  return { ...value, fingerprint }
}

/** Validate both the current catalog route and the exact SDK binding already
 * resolved across async lookups. No remote call has occurred at this point. */
export function requireFlowPiRecipient(
  db: Database.Database,
  definitionId: string,
  expected: string | undefined,
  binding?: FlowToolModelBinding
): FlowPiRecipient {
  if (!expected) return changed()
  let recipient: FlowPiRecipient
  try { recipient = readFlowPiRecipient(db, definitionId) } catch { return changed() }
  if (recipient.fingerprint !== expected || (binding && (
    binding.definition.id !== recipient.definitionId ||
    binding.definition.modelId !== recipient.modelId ||
    binding.connection.id !== recipient.connectionId ||
    binding.connection.protocol !== recipient.protocol ||
    binding.address.href.replace(/\/+$/, '') !== recipient.baseUrl
  ))) return changed()
  return recipient
}

/** Runs after provider rewrites, at the last trusted hop. No outbound body is
 * transmitted on a mid-run route change or a mismatched URL/upstream model. */
export function guardFlowPiRecipientFetch(
  db: Database.Database,
  definitionId: string,
  expected: string | undefined,
  finalFetch: typeof fetch,
  assertGrant?: () => void
): typeof fetch {
  return async (input, init) => {
    const recipient = requireFlowPiRecipient(db, definitionId, expected)
    let address: string
    let body: unknown
    try {
      address = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url).href
      body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
    } catch { return changed() }
    if (address !== recipient.requestUrl || !body || typeof body !== 'object' ||
        (body as { model?: unknown }).model !== recipient.modelId) return changed()
    // Synchronous live-grant check: no application await before invoking the sender.
    assertGrant?.()
    return finalFetch(input, init)
  }
}
