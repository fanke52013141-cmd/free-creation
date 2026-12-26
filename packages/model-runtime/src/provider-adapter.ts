import type {
  ChatCheck,
  Connection,
  ModelDefinition,
  ModelOperation,
  ModelTarget
} from '@free-creation/model-contracts'

export interface ProviderValidationFinding {
  status: 'verified' | 'failed' | 'unsupported'
  message: string
  action?: string
}

export interface ProviderValidationRequest {
  connection: Connection
  model: ModelDefinition
  target: ModelTarget
  operation: ModelOperation
  chatCheck?: ChatCheck
  secret: string
  signal?: AbortSignal
  /** Local paid CLI validation: call again immediately before the one upstream write. */
  beforeSubmit?: () => Promise<void>
  /** Persist the original provider ID once received, before polling or downloading. */
  recordAccepted?: (taskId: string) => void
  /** Internal SQLite ownership; never include in an external request or response. */
  admissionToken?: string
}

/** A successful result proves the concrete connection + model + operation can be called. */
export interface ProviderAdapter {
  readonly id: string
  supports(operation: ModelOperation, model: ModelDefinition): boolean
  validate(request: ProviderValidationRequest): Promise<ProviderValidationFinding>
}
