import { createPublicKey } from 'node:crypto'
import { decodeBase64Url, kidFromSpki, type TrustedRoot } from '@free-creation/license-protocol'
import {
  COMMERCIAL_OFFLINE_EDITION,
  COMMERCIAL_OFFLINE_EDITION_CONFLICT,
  LICENSE_GATE_DISABLED
} from '../../../shared/edition'
import { LEGACY_DEVELOPMENT_ROOT_KID } from './trusted-root.generated'

// 仅由受审的商业构建配置注入；不读运行时环境、客户文件或旧开发根。
declare const __CANVAS_COMMERCIAL_TRUSTED_ROOT__: unknown

export type LicenseBootPolicy =
  | { mode: 'disabled' }
  | { mode: 'development-bypass' }
  | { mode: 'legacy-gated' }
  | { mode: 'commercial-invalid' }
  | { mode: 'commercial-gated'; root: TrustedRoot }

function commercialRoot(value: unknown): TrustedRoot | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = value as Record<string, unknown>
  if (
    Object.keys(candidate).length !== 2 ||
    !Object.hasOwn(candidate, 'kid') ||
    !Object.hasOwn(candidate, 'publicKey') ||
    typeof candidate.kid !== 'string' ||
    typeof candidate.publicKey !== 'string' ||
    !/^sha256-[a-f0-9]{64}$/.test(candidate.kid) ||
    candidate.publicKey.length > 128 ||
    candidate.kid === LEGACY_DEVELOPMENT_ROOT_KID
  ) {
    return null
  }

  try {
    const der = decodeBase64Url(candidate.publicKey)
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
    if (
      key.asymmetricKeyType !== 'ed25519' ||
      !key.export({ format: 'der', type: 'spki' }).equals(der) ||
      kidFromSpki(der) !== candidate.kid
    ) {
      return null
    }
    return { kid: candidate.kid, publicKey: candidate.publicKey }
  } catch {
    return null
  }
}

export function resolveLicenseBootPolicy(input: {
  packaged: boolean
  developmentBypassRequested: boolean
}): LicenseBootPolicy {
  if (COMMERCIAL_OFFLINE_EDITION) {
    if (
      !input.packaged ||
      COMMERCIAL_OFFLINE_EDITION_CONFLICT ||
      typeof __CANVAS_COMMERCIAL_TRUSTED_ROOT__ === 'undefined'
    ) {
      return { mode: 'commercial-invalid' }
    }
    const root = commercialRoot(__CANVAS_COMMERCIAL_TRUSTED_ROOT__)
    return root ? { mode: 'commercial-gated', root } : { mode: 'commercial-invalid' }
  }
  if (LICENSE_GATE_DISABLED) return { mode: 'disabled' }
  if (!input.packaged && input.developmentBypassRequested) return { mode: 'development-bypass' }
  return { mode: 'legacy-gated' }
}
