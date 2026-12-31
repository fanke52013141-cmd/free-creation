import type { StageAction } from '../../shared/agent-flow/workspace-transport'
import type { StageWorkspacePrincipal } from '../agent-flow/stage-workspace-host'
export type StageTransportPort = (
  action: StageAction,
  input: unknown,
  p: StageWorkspacePrincipal,
  flags?: {
    includeBody?: boolean
    replay?: boolean
    receipt?: unknown
    receiptEpoch?: string
    bindEpoch?: (s: string) => void
  }
) => Promise<unknown>
let published: StageTransportPort | undefined
export function publishStageTransportPort(port: StageTransportPort | undefined): void {
  published = port
}
export function stageTransportPort(): StageTransportPort | undefined {
  return published
}
