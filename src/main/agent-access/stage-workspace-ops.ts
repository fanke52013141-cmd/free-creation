import { isRefreshAction } from '../../shared/agent-flow/selective-refresh-transport'
import { revisionPreviewMetadata } from '../agent-flow/stage-revision-transport'
import {
  StageOutputs,
  isRevisionAction,
  type StageAction
} from '../../shared/agent-flow/workspace-transport'
import { workspaceFailure } from '../../shared/agent-flow/workspace-errors'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { stageTransportPort } from './stage-workspace-bridge'
import { AccessFailure } from './access-failure'
export function publicStageReceipt(action: StageAction, value: unknown): unknown {
  // requestAccess is session-scoped; authorizeDiscussion returns current recipient/field labels.
  // Never store these bodies in the generic receipt. The desktop authority resolves live on replay.
  if(isRefreshAction(action))return null // original authoritative receipt, no cached scope or refs
  if (action === 'previewAdoption') return revisionPreviewMetadata(value) // remove all before/after text & JSON
  if (action === 'cloneRevisionHistory') return StageOutputs.cloneRevisionHistory.parse(value) // receipt only; source reauthorization before every replay
  if (isRevisionAction(action)) return null // get authorized current state from the authoritative ticket on replay
  if (action === 'requestAccess' || action === 'authorizeDiscussion') return null
  if (['save', 'fork', 'archive', 'discuss', 'revokeDiscussion', 'revokeAccess'].includes(action))
    return StageOutputs[action].parse(value)
  throw new AccessFailure('INVALID_INPUT', 'receipt')
}
export async function callExternalStage(
  action: StageAction,
  input: Record<string, unknown>,
  actor: string | undefined,
  client: string | undefined,
  key: string | undefined,
  replay?: { receipt: unknown; epoch?: string },
  bindEpoch?: (s: string) => void
): Promise<unknown> {
  if (!actor || !/^[a-f0-9]{64}$/.test(actor))
    throw new AccessFailure('ACTOR_SCOPE_REQUIRED', 'authorization')
  const port = stageTransportPort()
  if (!port) throw new AccessFailure('WORKSPACE_DESKTOP_REQUIRED', 'desktop-ownership')
  const { includeBody, confirmCost, ...intent } = input
  if (action === 'discuss' && confirmCost !== true)
    throw new AccessFailure('COST_CONFIRMATION_REQUIRED', 'authorization')
  try {
    const data = await port(
      action,
      {
        ...intent,
        ...(key && !isRefreshAction(action) &&
        (!isRevisionAction(action) ||
          action === 'previewAdoption' ||
          action === 'cloneRevisionHistory')
          ? { operationId: key }
          : {})
      },
      { id: actor, source: client === 'cli' || !client ? 'cli' : 'mcp' },
      {
        includeBody: includeBody === true,
        replay: !!replay,
        receipt: replay?.receipt,
        receiptEpoch: replay?.epoch,
        bindEpoch
      }
    )
    return StageOutputs[action].parse(data)
  } catch (e) {
    throw new AccessFailure(
      workspaceFailure(
        e instanceof AgentRuntimeError ? e.code : e instanceof Error ? e.message : ''
      ),
      'workspace'
    )
  }
}
