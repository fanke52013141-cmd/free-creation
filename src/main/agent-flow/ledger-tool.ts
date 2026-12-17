import {
  FlowCommandError,
  type FlowCommandGrant,
  type FlowCommandReceipt,
  type NodeExecuteCommand
} from '../../shared/agent-flow/commands'
import type { FlowCommandLedger } from './command-ledger'

export interface AgentToolPort {
  execute(command: NodeExecuteCommand, signal: AbortSignal): Promise<FlowCommandReceipt>
  isPrivateCarrier?(targetNodeId: string): boolean
  /** C2 受控联网搜索（豆包）：main 侧执行并结算为固定资产候选，无需 renderer deliver。 */
  search?(input: AgentSearchInput, signal: AbortSignal): Promise<FlowCommandReceipt>
}

export interface AgentSearchInput {
  projectId: string
  taskId: string
  agentNodeId: string
  commandId: string
  query: string
  count?: number
}

/** Uses the C2 ledger and desktop grant transport, never another business executor. */
export function createLedgerToolPort(
  ledger: FlowCommandLedger,
  deliver: (grant: FlowCommandGrant, signal: AbortSignal) => Promise<void>
): AgentToolPort {
  return {
    execute: async (command, signal) => {
      const lookup = { projectId: command.projectId, commandId: command.commandId }
      try {
        ledger.lookup(lookup)
        // Validate the intent even when a stable command ID already exists.
        const replay = ledger.prepare(command)
        if (replay.state === 'ready')
          throw new FlowCommandError('FLOW_RECEIPT_CONFLICT', 'receipt-read')
        if (['pending', 'unknown'].includes(replay.state) && !signal.aborted) {
          // Reconcile persisted renderer facts for every supported target before considering
          // recovery. A committed image/speech run is safe to publish from its immutable result;
          // an unobserved run still remains unknown and is never submitted a second time.
          try {
            const reconciled = ledger.commit(lookup)
            if (!['pending', 'unknown'].includes(reconciled.state)) return reconciled
          } catch {
            /* Missing saved facts remain uncertain; only video has a supplier task recovery path. */
          }
          const recovery = ledger.resumeVideo(command)
          if (recovery) {
            try {
              await deliver(recovery, signal)
              return ledger.commit(lookup)
            } catch {
              return ledger.unknown({ ...lookup, leaseId: recovery.leaseId })
            }
          }
        }
        return replay.receipt
      } catch (error) {
        if (!(error instanceof FlowCommandError) || error.code !== 'FLOW_COMMAND_MISSING')
          throw error
      }
      if (signal.aborted) throw new FlowCommandError('FLOW_CANCELLED', 'dispatch')
      const result = ledger.prepare(command)
      if (result.state !== 'ready') return result.receipt
      try {
        await deliver(result.grant, signal)
        return ledger.commit(lookup)
      } catch {
        // The grant may already have caused an effect. Preserve occupancy; do not resend.
        return ledger.unknown({ ...lookup, leaseId: result.grant.leaseId })
      }
    }
  }
}
