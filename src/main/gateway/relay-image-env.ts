import { RELAY_IMAGE_BASE, isRelayImageBase } from '../../shared/relay-image'
// No ambient key routing: explicitly bind this process to the intended third-party origin.
export const relayEnvSecret = (base: string, target: string): string | undefined => {
  if (!isRelayImageBase(base) || !isRelayImageBase(process.env.OPENAI_BASE_URL)) return
  if (!(isRelayImageBase(target) || target === RELAY_IMAGE_BASE + '/images/generations')) return
  return process.env.OPENAI_API_KEY?.trim() || undefined
}
