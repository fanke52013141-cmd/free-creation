// Exclusive to the QA Electron entry, never part of the shipping application.
// A deterministic fixture decision exercises the protocol, not a human acceptance.
export function isIsolatedCapabilityReview(input: {
  real: boolean; launcherFlag: boolean; phase?: string; providerUrl?: string; rendererUrl?: string
}): boolean {
  if (input.real || !input.launcherFlag || input.phase !== 'execute') return false
  return [
    [input.providerUrl, '/v1'],
    [input.rendererUrl, '/']
  ].every(([raw, pathname]) => {
    if (!raw) return false
    try {
      const target = new URL(raw)
      return target.protocol === 'http:' && target.hostname === '127.0.0.1' && !!target.port &&
        target.pathname === pathname && !target.username && !target.password && !target.search && !target.hash
    } catch { return false }
  })
}
