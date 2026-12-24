import { RELAY_IMAGE_BASE, isRelayImageBase } from '../../shared/relay-image'
// Stored and environment credentials both belong to this fixed endpoint, not
// merely the host. A same-origin /chat/completions must never receive this key.
export const relayImageCredentialTarget = (base: string, target: string): boolean =>
  isRelayImageBase(base) &&
  (isRelayImageBase(target) || target === RELAY_IMAGE_BASE + '/images/generations')
// No ambient key routing: explicitly bind this process to the intended third-party origin.
export const relayEnvSecret = (base: string, target: string): string | undefined => {
  if (!relayImageCredentialTarget(base, target) || !isRelayImageBase(process.env.OPENAI_BASE_URL)) return
  return process.env.OPENAI_API_KEY?.trim() || undefined
}
