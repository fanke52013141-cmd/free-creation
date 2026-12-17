import { COMMERCIAL_OFFLINE_RELEASE as actual } from '../../build/commercial-offline-release.ts'

// Local test-only resolution target for the pre-strict historical workflow. Not a runtime option.
export const COMMERCIAL_OFFLINE_RELEASE = Object.freeze({
  ...actual, issuerTrustProfile: 'signing-key-possession-v2'
})
