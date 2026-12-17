import type { Connection, ModelDefinition } from '@free-creation/model-contracts'
import { supportsSampledVideoReview } from '../../shared/agent-flow/video-review'
import { supportsReviewAudioInput } from '../../shared/agent-flow/media-review'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import type { SqliteModelHost } from './sqlite-model-host'

/** Both catalog-backed Flow routes use the established OpenAI-compatible transport. */
export function flowChatProtocolSupported(protocol: string): boolean {
  return ['openai', 'openai-compatible', 'openrouter', 'toapis'].includes(protocol)
}

function textCapability(definition: ModelDefinition): ModelDefinition['capabilities'][number] | undefined {
  return definition.capabilities.find((capability) => capability.operation === 'text.generate')
}

/** Read-only UI projection. Presence does not grant permission or prove credentials. */
export function flowModelCapabilityMetadata(models: readonly ModelDefinition[]): Array<{ id: string; name: string; imageInput: boolean; audioInput: boolean }> {
  return models
    .filter((model) => model.enabled && textCapability(model))
    .map((model) => ({
      id: model.id,
      name: model.name,
      imageInput: supportsSampledVideoReview(model),
      audioInput: supportsReviewAudioInput(model)
    }))
}

type FlowToolBindingCatalog = Pick<SqliteModelHost, 'getModel' | 'getConnection'>
type FlowToolCredentials = Pick<SqliteModelHost, 'readSecretForRequest'>
type ReviewInputs = { image?: boolean; audio?: boolean }

export interface FlowToolModelBinding {
  definition: ModelDefinition
  connection: Connection
  address: URL
}

/**
 * Main-only for Tool-calling Flow roles. The picker is never authorization.
 * Call at preflight and dispatch instead of passing a cached binding.
 * This resolves metadata only and never releases credentials.
 * This does not supply the separate verified text-generation pin for professional JSON.
 */
export async function resolveFlowToolModelBinding(
  catalog: FlowToolBindingCatalog,
  modelDefinitionId: string,
  requirements: ReviewInputs,
  stage: 'preflight' | 'dispatch'
): Promise<FlowToolModelBinding> {
  const definition = await catalog.getModel(modelDefinitionId)
  const capability = definition && textCapability(definition)
  if (!definition?.enabled || !capability)
    throw new AgentRuntimeError('AGENT_MODEL_UNAVAILABLE', 'model-capability')
  if (definition.agentToolCallingValidation?.status !== 'verified')
    throw new AgentRuntimeError('AGENT_MODEL_TOOL_UNVERIFIED', 'model-capability')
  if (stage === 'preflight') {
    // Preserve preflight's original generic error and first-declared operation evidence.
    const verified = definition.validation['text.generate']?.status === 'verified'
    if (
      (requirements.image && (!capability.acceptedAssetKinds.includes('image') || !verified)) ||
      (requirements.audio && (!capability.acceptedAssetKinds.includes('audio') || !verified))
    )
      throw new AgentRuntimeError('AGENT_MODEL_UNAVAILABLE', 'model-capability')
  } else {
    if (requirements.image && !supportsSampledVideoReview(definition))
      throw new AgentRuntimeError('FLOW_VIDEO_REVIEW_MODEL_UNVERIFIED', 'model-capability')
    if (requirements.audio && !supportsReviewAudioInput(definition))
      throw new AgentRuntimeError('FLOW_AUDIO_REVIEW_MODEL_UNVERIFIED', 'model-capability')
  }

  const connection = await catalog.getConnection(definition.connectionId)
  if (!connection?.enabled || !flowChatProtocolSupported(connection.protocol))
    throw new AgentRuntimeError('AGENT_MODEL_PROTOCOL', 'model-capability')
  let address: URL
  try {
    address = new URL(connection.baseUrl)
  } catch {
    throw new AgentRuntimeError('AGENT_MODEL_PROTOCOL', 'model-capability')
  }
  return { definition, connection, address }
}

/** Keep the existing origin-bound credential lookup private to main runtime consumers. */
export async function readFlowToolModelCredential(
  catalog: FlowToolCredentials,
  { connection, address }: FlowToolModelBinding
): Promise<string | null> {
  let secret: string | null = null
  try {
    secret = await catalog.readSecretForRequest(connection.id, connection.baseUrl)
  } catch {
    // Origin mismatch or a locked vault cannot select an ambient or unbound key.
  }
  if (!secret && !['localhost', '127.0.0.1', '[::1]'].includes(address.hostname))
    throw new AgentRuntimeError('AGENT_MODEL_KEY_UNAVAILABLE', 'credentials')
  return secret
}
