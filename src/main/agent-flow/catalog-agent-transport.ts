import { createCatalogChatModel, type CatalogChatModelInput } from '../gateway/factory'
import { providerNetworkFetch } from '../gateway/glm-request'
import {
  createScopedAgentFetchTransport,
  type ScopedAgentFetchTransport
} from './scoped-model-input'

/** Catalog and tool validation still happen in the host. No endpoint, credentials or model
 * settings come from the model request or its input plan. The guard sees GLM/provider rewrites
 * first and is inactive unless the specialist starts an explicitly scoped decision. */
export function createCatalogScopedAgentChatTransport(
  input: CatalogChatModelInput,
  finalFetch: typeof fetch = providerNetworkFetch
): ScopedAgentFetchTransport {
  return createScopedAgentFetchTransport(
    (guardedFinalFetch) => createCatalogChatModel(input, guardedFinalFetch),
    finalFetch
  )
}
