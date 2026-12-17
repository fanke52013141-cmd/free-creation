import { createCatalogChatModel, type CatalogChatModelInput } from '../gateway/factory'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import {
  businessOperationAllowed,
  captureBusinessOperation
} from '../security/license/business-ipc'
import { providerNetworkFetch } from '../gateway/glm-request'
import {
  createScopedAgentFetchTransport,
  type ScopedAgentFetchTransport
} from './scoped-model-input'

/** Catalog and tool validation still happen in the host. No endpoint, credentials or model
 * settings come from the model request or its input plan. The guard sees GLM/provider rewrites
 * first and is active only for a call explicitly wrapped in its scoped budget. */
export function createCatalogScopedAgentChatTransport(
  input: CatalogChatModelInput,
  finalFetch: typeof fetch = providerNetworkFetch
): ScopedAgentFetchTransport {
  // Preserve the originating activation across queue waits and model retries.
  // This check runs after SDK serialization, before the provider or Pi recipient guard.
  const admitted = captureBusinessOperation()
  return createScopedAgentFetchTransport(
    (guardedFinalFetch) => createCatalogChatModel(input, guardedFinalFetch),
    (request, init) => {
      if (!admitted() || !businessOperationAllowed())
        throw new AgentRuntimeError('LICENSE_REQUIRED', 'model-admission')
      return finalFetch(request, init)
    }
  )
}
