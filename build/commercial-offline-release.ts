export type CommercialIssuerTrustProfile =
  'signing-key-possession-v2' | 'tpm-attested-v1' | 'tpm-attested-fresh-v1'

type CommercialReleaseTrustProfile = Exclude<
  CommercialIssuerTrustProfile,
  'signing-key-possession-v2'
>

/**
 * Reviewed commercial channel identity. Enrolling a real production public key requires
 * intentionally updating this pin through release review. Do not use a fixture here.
 */
export const COMMERCIAL_OFFLINE_RELEASE = Object.freeze({
  profile: 'commercial-offline',
  appId: 'com.canvas-studio.commercial-offline',
  productName: 'Canvas Studio Offline',
  compileRoot: 'dist/commercial-offline-compile/out',
  packageRoot: 'dist/commercial-offline',
  // Hardware proof is required for release. Until a real verifier is reviewed,
  // the seller is unable to prepare or finalize a new commercial license.
  issuerTrustProfile: 'tpm-attested-v1' as CommercialReleaseTrustProfile,
  approvedRootKid: null as string | null,
  // Independently reviewed Ed25519 public SPKI. Neither a license root nor an issuer.
  // No development value or CLI/environment override. Review the runtime on each release.
  approvedArtifactKey: null as Readonly<{ kid: string; publicKey: string }> | null,
  approvedElectronVersion: null as string | null
})
