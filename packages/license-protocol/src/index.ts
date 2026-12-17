/**
 * Canvas Studio 离线授权协议包入口。
 *
 * 客户端主进程与签发工具（tools/cs-issuer）共同引用本包，
 * 保证两端的文件 Schema、规范字节与签名算法完全一致。
 */
export * from './errors.ts'
export {
  canonicalBytes,
  canonicalJsonString,
  decodeBase64Url,
  encodeBase64Url,
  parseStrictJson,
  signingInput,
  SIGNING_PURPOSE,
  type JsonValue,
  type SigningPurpose
} from './canonical.ts'
export {
  generateEd25519Key,
  hmacSha256,
  kidFromSpki,
  kidFromSpkiBase64Url,
  safeEqual,
  signWithPurpose,
  verifyWithPurpose
} from './sign.ts'
export {
  RSA_MODULUS_BITS,
  RSA_PSS_SALT_LENGTH,
  parseRsaPublicXml,
  rsaOaepSha256Encrypt,
  rsaPssSha256Verify,
  rsaPssSha256Salt32Verify,
  spkiFromRsaComponents
} from './rsa.ts'
export { buildProofMessage, deviceSummaryFromSpki } from './proof.ts'
export {
  DEVICE_REQUEST_V2_ASSURANCE,
  DEVICE_REQUEST_V2_MAX_BYTES,
  DEVICE_REQUEST_V2_PURPOSE,
  DeviceRequestV2PayloadSchema,
  DeviceRequestV2Schema,
  deviceRequestV2SigningInput,
  sealDeviceRequestV2,
  verifyDeviceRequestV2,
  type DeviceRequestV2,
  type DeviceRequestV2Payload,
  type VerifiedDeviceRequestV2
} from './device-request-v2.ts'
export {
  buildLicensePayload,
  expiresAtForDays,
  generateIssuerKey,
  generateRootKey,
  issueChallenge,
  issueIssuerCert,
  issueLicense,
  issueRevocationPolicy,
  randomUuid,
  validateRequest,
  verifyProof,
  type BuildLicensePayloadOptions,
  type IssuedChallenge,
  type IssuerSigningKey,
  type IssueLicenseOptions,
  type RootKey
} from './issuer.ts'
export { sealEnvelopePayload, verifyEnvelope } from './verify.ts'
export {
  COMMERCIAL_REVOCATION_POLICY_V2_CHANNEL,
  CommercialRevocationPolicyV2PayloadSchema,
  CommercialRevocationStreamV2Schema,
  assertCommercialRevocationPolicyRoot,
  commercialRevocationPolicyV2SigningInput,
  compareCommercialRevocationPolicyV2,
  sealCommercialRevocationPolicyV2,
  verifyCommercialRevocationPolicyV2,
  type CommercialRevocationPolicyV2Payload,
  type CommercialRevocationStreamV2,
  type CommercialRevocationV2Advance,
  type CommercialRevocationV2HighWater,
  type VerifiedCommercialRevocationPolicyV2
} from './commercial-policy-v2.ts'
export {
  derivePasswordKey,
  keyPackageSigningInput,
  KDF_PARAMS,
  KEY_PACKAGE_LIMITS,
  KeyPackageConnectionSchema,
  KeyPackageFileSchema,
  KeyPackageHeaderSchema,
  KeyPackagePayloadSchema,
  openKeyPackage,
  originOf,
  PASSWORD_MAX_BYTES,
  PASSWORD_MIN_BYTES,
  ReceiveDeviceCredentialSchema,
  sealKeyPackage,
  validatePasswordPolicy,
  type KeyPackageConnection,
  type KeyPackageFile,
  type KeyPackageHeader,
  type KeyPackagePayload,
  type OpenedKeyPackage,
  type OpenKeyPackageInput,
  type ReceiveDeviceCredential,
  type SealKeyPackageInput,
  type SealedKeyPackage
} from './keypackage.ts'
export {
  DeviceProofSchema,
  DevicePublicKeysSchema,
  DeviceRequestSchema,
  EnvelopeSchema,
  ChallengePayloadSchema,
  ISSUER_CERT_CAPABILITIES,
  IssuerCertPayloadSchema,
  LICENSE_PRODUCT,
  LICENSE_PROTOCOL_VERSION,
  LicenseCapabilitySchema,
  LicensePayloadSchema,
  RevocationPolicyPayloadSchema,
  ROLE_CAPABILITIES,
  FILE_SIZE_LIMITS,
  KidSchema,
  Base64UrlSchema,
  Hex16Schema,
  Hex64Schema,
  KeySourceSchema,
  UtcSecondsSchema,
  UuidSchema,
  parseFileJson,
  type DeviceProof,
  type DevicePublicKeys,
  type DeviceRequest,
  type Envelope,
  type ChallengePayload,
  type IssuerCertCapability,
  type IssuerCertPayload,
  type IssuerRole,
  type Kid,
  type KeySource,
  type LicenseCapability,
  type LicensePayload,
  type RevocationPolicyPayload,
  type TrustedRoot
} from './types.ts'
