import type { GenerationTimingFeatures } from './contracts'
import type { VideoGenParams, VideoGenerationMode } from './types'

/** Timing is owned by each real gateway request, never by an outer node/loop. */
export const isGenerationOperation = (operation: string): boolean =>
  ['image-gen', 'image-edit', 'speech', 'voice-design', 'tts', 'video'].includes(operation)

export interface GenerationRoute {
  operation: string
  providerKey: string
  modelKey: string
  features: GenerationTimingFeatures
}

// Timing keys have a 96-byte ASCII whitelist. Nano IDs can start with '-' or '_';
// custom model names may be longer or non-ASCII. Compact those, never truncate
// two different accounts to the same prefix. This is a local bucket key, not
// an authentication token or credential fingerprint.
function timingKey(value: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,95}$/.test(value)) return value
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(value)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  }
  return 'key-' + hash.toString(16).padStart(16, '0')
}

/** Same model on different configured accounts must never share a sample bucket.
 * Keep v1's provider::model convention. Do not truncate long IDs to a common prefix.
 */
export function generationRoute(
  operation: string,
  providerId: string,
  modelId: string,
  features: GenerationTimingFeatures = {}
): GenerationRoute {
  if (!providerId || !modelId) throw new Error('Missing generation route')
  return {
    operation,
    providerKey: timingKey(providerId),
    modelKey: timingKey(providerId + '::' + modelId),
    features
  }
}

export function generationTextUnits(value: string): number {
  return Math.min(1_000_000, Array.from(value.replace(/\s+/g, '')).length)
}

/** Only record a real output tier or exact pixel size; aspect ratio is not a resolution. */
export function imageTimingResolution(resolution?: string, size?: string): string | undefined {
  if (resolution) return resolution.toLowerCase()
  const pixels = size?.toLowerCase().replace('×', 'x')
  return pixels && /^[1-9]\d{1,4}x[1-9]\d{1,4}$/.test(pixels) ? pixels : undefined
}

export function videoTimingRoute(input: {
  providerId: string
  modelId: string
  mode?: VideoGenerationMode
  params?: VideoGenParams
  prompt: string
}): GenerationRoute {
  const { params, mode } = input
  return generationRoute('video', input.providerId, input.modelId, {
    ...(mode ? { mode } : {}),
    ...(params?.resolution ? { resolution: params.resolution } : {}),
    ...(params?.duration && params.duration > 0 ? { targetDurationSec: params.duration } : {}),
    textUnits: generationTextUnits(input.prompt)
  })
}
