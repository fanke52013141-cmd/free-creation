import type { ProviderSummary } from '@shared/types'
import type { FeatureBinding, ModelOperation } from '@free-creation/model-contracts'
import { resolveFeatureOption } from '@shared/engine/models'
import { rendererGateway } from '../engine/rendererGateway'

type Pending = Map<string, Promise<string | null>>
const pendingByRevision = new WeakMap<FeatureBinding[], Pending>()
const unversioned: Pending = new Map()
const providerKeyCache = new WeakMap<ProviderSummary[], string>()

export function providerAvailabilityKey(providers: ProviderSummary[]): string {
  const cached = providerKeyCache.get(providers)
  if (cached !== undefined) return cached
  const key = JSON.stringify(
    providers.map(({ id, legacyProviderId, baseURL, specId, hasApiKey, models }) => ({
      id,
      legacyProviderId,
      baseURL,
      specId,
      hasApiKey,
      models
    }))
  )
  providerKeyCache.set(providers, key)
  return key
}
/** Dedupe only concurrent checks; settled entries are removed so binding changes can be rechecked. */
export function resolveAvailableModelKey(
  providers: ProviderSummary[],
  feature: string,
  operation: ModelOperation,
  selected?: string,
  bindings?: FeatureBinding[]
): Promise<string | null> {
  // A catalog refresh can change the default without changing the providers.
  // Do not reuse the previous revision's still-pending response for the new binding.
  const pending: Pending = bindings ? (pendingByRevision.get(bindings) ?? new Map()) : unversioned
  if (bindings) pendingByRevision.set(bindings, pending)
  const key = JSON.stringify([providerAvailabilityKey(providers), feature, operation, selected])
  const existing = pending.get(key)
  if (existing) return existing
  const promise = new Promise<string | null>((resolve) => {
    const timeout = setTimeout(() => resolve(null), 10000)
    void resolveFeatureOption(rendererGateway, providers, feature, operation, selected)
      .then(
        (option) => resolve(option?.key ?? null),
        () => resolve(null)
      )
      .finally(() => clearTimeout(timeout))
  }).finally(() => {
    if (pending.get(key) === promise) pending.delete(key)
  })
  pending.set(key, promise)
  return promise
}

export async function checkModelAvailability(
  providers: ProviderSummary[],
  feature: string,
  operation: ModelOperation,
  selected?: string
): Promise<boolean> {
  return Boolean(await resolveAvailableModelKey(providers, feature, operation, selected))
}
