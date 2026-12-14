import { COMPOSITE_VERSION_REGEX, parseCompositeManifest, type CompositeManifest } from './manifest'

export interface CompositeInstanceRef {
  capabilityId: string
  version: string
  contentHash?: string
}

export type CompositeInstanceConfig =
  | { kind: 'reference'; ref: CompositeInstanceRef }
  | { kind: 'inline'; manifest: CompositeManifest }

/** Fixed reference, old {ref:...} wrapper, or historical {manifest:...} snapshot.
 * A cache is deliberately not an identity source. Reading a snapshot doesn't change its bytes.
 */
export function readCompositeInstanceConfig(config: string | undefined): CompositeInstanceConfig | null {
  if (!config) return null
  try {
    const value = JSON.parse(config) as {
      manifest?: unknown
      ref?: unknown
      capabilityId?: unknown
      version?: unknown
      contentHash?: unknown
    } | null
    if (!value || typeof value !== 'object') return null
    if (value.manifest != null) {
      return parseCompositeManifest(value.manifest).ok
        ? { kind: 'inline', manifest: value.manifest as CompositeManifest }
        : null
    }
    const ref = (value.ref ?? value) as {
      capabilityId?: unknown
      version?: unknown
      contentHash?: unknown
    }
    if (
      typeof ref.capabilityId !== 'string' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(ref.capabilityId) ||
      typeof ref.version !== 'string' ||
      !COMPOSITE_VERSION_REGEX.test(ref.version) ||
      (ref.contentHash !== undefined && typeof ref.contentHash !== 'string')
    ) return null
    return {
      kind: 'reference',
      ref: {
        capabilityId: ref.capabilityId,
        version: ref.version,
        ...(typeof ref.contentHash === 'string' ? { contentHash: ref.contentHash } : {})
      }
    }
  } catch {
    return null
  }
}

/** Old canvases also stored the entire immutable definition in meta, with an
 * empty config. An explicit ref (valid or malformed) never falls back to it.
 */
export function readCompositeCanvasBinding(
  config: string | undefined,
  meta: unknown
): CompositeInstanceConfig | null {
  const binding = readCompositeInstanceConfig(config)
  if (binding || (config?.trim() && !/^\{\s*\}$/.test(config.trim()))) return binding
  const snapshot = (meta as Record<string, unknown> | undefined)?.compositeManifest
  const parsed = parseCompositeManifest(snapshot)
  return parsed.ok ? { kind: 'inline', manifest: snapshot as CompositeManifest } : null
}
