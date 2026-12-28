import { describe, expect, it } from 'vitest'
import { isIsolatedCapabilityReview } from './harness/agent-flow/synthetic-capability-adoption'

describe('dedicated capability graph fixture review boundary', () => {
  const fixture = { real: false, launcherFlag: true, phase: 'execute',
    providerUrl: 'http://127.0.0.1:50123/v1', rendererUrl: 'http://127.0.0.1:50124' }
  it('permits only the marked loopback synthetic execution', () => {
    expect(isIsolatedCapabilityReview(fixture)).toBe(true)
  })
  it.each([
    { real: true }, { launcherFlag: false }, { phase: 'reopen' },
    { providerUrl: 'http://example.invalid:8080/v1' }, { rendererUrl: 'https://example.invalid' },
    { providerUrl: 'http://127.0.0.1/v1' }, { providerUrl: 'http://127.0.0.1:4200/v1?real=1' },
    { providerUrl: 'http://x@127.0.0.1:4200/v1' }, { rendererUrl: 'http://127.0.0.1:4200/foreign' }
  ])('keeps the requested gate closed for %j', override => {
    expect(isIsolatedCapabilityReview({ ...fixture, ...override })).toBe(false)
  })
})
