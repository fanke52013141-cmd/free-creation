import type { ProviderConfig, ProviderSummary } from './types'

/** OpenSpeech ASR and Ark generation use different protocols and credentials. */
export function supportsVolcFlashAsr(provider: Pick<ProviderConfig, 'specId' | 'baseURL'>): boolean {
  if (provider.specId !== 'volc-speech' && provider.specId !== 'doubao') return false
  if (!provider.baseURL) return true // The ASR service supplies the OpenSpeech default.
  try {
    const url = new URL(provider.baseURL)
    const host = url.hostname.toLowerCase().replace(/\.$/, '')
    if (/^ark(?:[.-]|$)/.test(host) && host.endsWith('.volces.com')) return false
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

export function isReadyVolcFlashAsr(
  provider: Pick<ProviderSummary, 'specId' | 'baseURL' | 'hasApiKey'>
): boolean {
  return provider.hasApiKey && supportsVolcFlashAsr(provider)
}
