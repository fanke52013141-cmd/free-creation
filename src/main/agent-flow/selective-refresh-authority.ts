import { createHash } from 'node:crypto'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import type { StageWorkspacePrincipal } from './stage-workspace-host'
import type { RefreshAuthority, RefreshAuthorityAction, RefreshOperation } from './selective-refresh-host-contract'

const digest = (v: unknown): string => createHash('sha256').update(canonicalFlowJson(v)).digest('hex')
const bounded = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 512
function deny(): never {
  throw new AgentRuntimeError('WORKSPACE_FORBIDDEN', 'selective-refresh')
}

/** Main-only adapter: client actor fields are never passed here. A stable authenticated
 * owner may reopen with another session; a different owner cannot use an old receipt. */
export function authorizeSelectiveRefresh(
  authority: RefreshAuthority, principal: StageWorkspacePrincipal,
  operation: RefreshOperation, exactScope: readonly string[], action: RefreshAuthorityAction
): { actorDigest: string; permission: string } {
  if (!bounded(principal.id) || !['desktop','cli','mcp'].includes(principal.source) ||
    !exactScope.length || new Set(exactScope).size !== exactScope.length) return deny()
  const approved = authority.authorize(structuredClone(principal), structuredClone(operation), [...exactScope], action)
  if (!approved || !bounded(approved.stablePrincipalScope) || !bounded(approved.authorizationRevision)) return deny()
  return {
    actorDigest: digest([principal.source, approved.stablePrincipalScope]),
    permission: digest([principal.source, approved.stablePrincipalScope, approved.authorizationRevision, exactScope])
  }
}
