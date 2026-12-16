/** Stable serialization ignores object key order while preserving input order. */
export function stableInputJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]])
        )
      : item
  )
}
export interface InputFingerprintInput {
  contractVersion: number
  config: string
  text: string
  sources: ReadonlyArray<{ portId: string; nodeId: string; sourcePortId?: string; value?: unknown }>
}
/** Sort target ports once, after human replacement. Preserve the declared order within a port. */
export function packetFingerprintSources(
  inputs: ReadonlyMap<
    string,
    readonly { source: { nodeId: string; portId: string }; value: unknown }[]
  >
): InputFingerprintInput['sources'] {
  return Array.from(inputs.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([portId, packets]) =>
      packets.map((packet) => ({
        portId,
        nodeId: packet.source.nodeId,
        sourcePortId: packet.source.portId,
        value: packet.value
      }))
    )
}
/** Only the versioned digest is persisted, never the input body. */
export function computeInputFingerprint(input: InputFingerprintInput): string {
  let config: unknown = input.config
  try {
    config = JSON.parse(input.config)
  } catch {
    /* Preserve incomplete configuration. */
  }
  const serialized = stableInputJson({
    ...input,
    config,
    sources: input.sources.map((source) => {
      const value = source.value
      if (!value || typeof value !== 'object' || !('mediaId' in value)) return source
      const media = value as { kind: string; mediaId: string; mime: string; contentSha256?: string }
      return {
        ...source,
        value: {
          kind: media.kind,
          mediaId: media.mediaId,
          mime: media.mime,
          ...(media.contentSha256 ? { contentSha256: media.contentSha256 } : {})
        }
      }
    })
  })
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  for (let i = 0; i < serialized.length; i += 1) {
    first = Math.imul(first ^ serialized.charCodeAt(i), 0x01000193)
    second = Math.imul(second ^ serialized.charCodeAt(i), 0x85ebca6b)
  }
  return `v1:${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`
}
