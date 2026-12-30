// A desktop revocation may arrive twice, even after a restart or a new grant. Use the
// existing 30-day local receipt ledger under a namespace external keys cannot address.
// No private draft, branch/project name, actor ID, request contents or entitlement is retained.
import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { ACCESS_KEY_TTL_MS } from '../../shared/agent-access/registry'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import type { WorkspaceBinding } from './stage-workspace-store'
import type { StageWorkspacePrincipal } from './stage-workspace-host'

export function revokeStageAccessOnce(
  db: Database.Database,
  p: StageWorkspacePrincipal,
  b: WorkspaceBinding,
  branch: string,
  expectedRevision: number,
  operationId: string,
  perform: () => { revoked: true }
): { revoked: true } {
  if (
    p.source !== 'desktop' ||
    !/^\d{13}:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      operationId
    )
  )
    throw Error('INVALID_INPUT')
  const issued = Number(operationId.slice(0, 13)),
    now = Date.now()
  if (issued > now + 300_000) throw Error('INVALID_INPUT')
  if (issued < now - ACCESS_KEY_TTL_MS) throw Error('IDEMPOTENCY_EXPIRED')
  const k = 'ws-gui-revoke:' + operationId,
    scope = createHash('sha256')
      .update(canonicalFlowJson([p.source, p.id, b, branch, expectedRevision]))
      .digest('hex')
  return db
    .transaction(() => {
      const existing = db
        .prepare('SELECT intent_hmac FROM local_agent_operations WHERE idempotency_key=?')
        .get(k) as { intent_hmac: string } | undefined
      if (existing) {
        if (existing.intent_hmac !== scope) throw Error('WORKSPACE_INTENT_CONFLICT')
        return { revoked: true as const }
      }
      db.prepare(
        'INSERT INTO local_agent_operations(idempotency_key,intent_hmac,status,receipt_json,created_at) VALUES(?,?,?,?,?)'
      ).run(k, scope, 'completed', JSON.stringify({ revoked: true }), issued)
      // On validation failure the insert rolls back. A process exit discards all window grants;
      // a committed receipt can never revoke an unrelated or subsequently granted entitlement.
      return perform()
    })
    .immediate()
}
