import type {
  AssetRef,
  Connection,
  FeatureBinding,
  MediaTask,
  ModelDefinition,
  ModelValidationKey,
  ModelOperation,
  ModelTarget,
  TaskEvent,
  ValidationStatus,
  VoiceResource
} from '@free-creation/model-contracts'

export interface ValidationRecord {
  connectionId: string
  modelDefinitionId: string
  operation: ModelValidationKey
  status: ValidationStatus
  message?: string
  action?: string
  checkedAt: string
  verifiedAt?: string
}

export interface ConfigurationPort {
  getConnection(connectionId: string): Promise<Connection | null>
  getModel(modelDefinitionId: string): Promise<ModelDefinition | null>
  getBinding(featureKey: string): Promise<FeatureBinding | null>
}

export interface SecretPort {
  /** Unbound read for local credential administration only; never use it for outbound requests. */
  readSecret(connectionId: string): Promise<string | null>
  /** Release a credential only when the concrete request target matches its bound origin. */
  readSecretForRequest(connectionId: string, targetUrl: string): Promise<string | null>
}

/** A storage-owned validation attempt. HTTP adapters can still use a plain CAS callback. */
export type ValidationAttempt = ((record: ValidationRecord) => boolean) & {
  /** Private ownership token only for a guarded local CLI attempt. */
  admissionToken?: string
  isCurrent?(): boolean
  recordAccepted?(taskId: string): void
  release?(): void
}

export interface ValidationPort {
  /** null means an active paid verification already owns this exact target. */
  beginValidation?(connectionId: string, modelDefinitionId: string, operation: ModelValidationKey, checkedAt: string): ValidationAttempt | null
  getValidation(connectionId: string, modelDefinitionId: string, operation: ModelValidationKey): Promise<ValidationRecord | null>
  saveValidation(record: ValidationRecord): Promise<void>
}

export interface TaskPort {
  loadTask(id: string): Promise<MediaTask | null>
  saveTask(task: MediaTask): Promise<void>
}

export interface ArtifactPort {
  loadAsset(id: string): Promise<AssetRef | null>
  saveAsset(asset: AssetRef): Promise<void>
}

export interface VoicePort {
  loadVoice(id: string): Promise<VoiceResource | null>
  saveVoice(voice: VoiceResource): Promise<void>
}

export interface EventPort {
  emit(event: TaskEvent): Promise<void>
}

export interface RuntimePorts {
  configuration: ConfigurationPort
  secrets: SecretPort
  validations: ValidationPort
  tasks: TaskPort
  artifacts: ArtifactPort
  voices?: VoicePort
  events?: EventPort
}

export interface ResolvedModelTarget {
  connection: Connection
  model: ModelDefinition
  target: ModelTarget
  operation: ModelOperation
  secret: string
}
