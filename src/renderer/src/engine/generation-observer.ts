import type { IpcEnvelope, ImageEditInput, ImageGenerateInput } from '@shared/contracts'
import {
  generationRoute,
  imageTimingResolution,
  type GenerationRoute
} from '@shared/generation-timing'
import { imageCapabilitiesForProvider } from '@shared/image-capabilities'
import { isViduImage26, VIDU_DEFAULT_GIF_PRESET } from '@shared/vidu-models'
import { newNodeExecutionId } from '@shared/observability'
import type { MediaAsset, ProviderSummary } from '@shared/types'

export interface GenerationObserver {
  active: () => boolean
  start?: (route: GenerationRoute, startedAt: number) => void
  providers?: ProviderSummary[]
  sourceDurationSec?: number
  nodeExecutionId?: string
}

export function imageRoute(
  input: ImageGenerateInput | ImageEditInput,
  providers: ProviderSummary[] = []
): GenerationRoute {
  const edit = 'sourceMediaId' in input
  const provider = providers.find((item) => item.id === input.providerId)
  const settings = edit ? input.config : input
  const caps =
    provider &&
    imageCapabilitiesForProvider(provider, input.modelId, {
      hasReferences: edit || Boolean(input.referenceMediaId || input.referenceMediaIds?.length),
      outputFormat: settings.outputFormat
    })
  const tier =
    caps?.resolutions.length === 0 ? undefined : (settings.resolution ?? caps?.defaultResolution)
  // Image 2.6 sends the same 1k wire value for PNG and BOTH animation presets.
  // Group by the verified pixel/frame preset instead, including its implicit default.
  const resolution =
    settings.outputFormat === 'gif' && isViduImage26(input.modelId)
      ? 'gif:' + (settings.gifPreset ?? VIDU_DEFAULT_GIF_PRESET)
      : imageTimingResolution(tier, input.size)
  return generationRoute(edit ? 'image-edit' : 'image-gen', input.providerId, input.modelId, {
    ...(resolution ? { resolution } : {}),
    // The node's count is for its progress only. Each current image request returns ONE asset.
    imageCount: edit ? 1 : (input.generation?.count ?? 1)
  })
}

async function storeSuccess(
  observer: GenerationObserver,
  projectId: string,
  route: GenerationRoute,
  result: unknown,
  startedAt: number
): Promise<void> {
  const { operation, providerKey, modelKey, features } = route
  if (!observer.active() || !result || typeof result !== 'object' || operation === 'video') return
  const recordedAt = Date.now()
  const durationMs = recordedAt - startedAt
  if (durationMs < 100 || durationMs > 4 * 60 * 60_000) return
  let sampleId: string
  if (operation === 'tts') {
    // Cloning returns a registered voice, not an audio asset. Never persist voice_id.
    if (!('voiceId' in result) || typeof result.voiceId !== 'string' || !result.voiceId.trim())
      return
    sampleId = observer.nodeExecutionId ?? newNodeExecutionId()
  } else {
    if (
      operation === 'voice-design' &&
      (!('voiceId' in result) || typeof result.voiceId !== 'string' || !result.voiceId.trim())
    )
      return
    const asset = ('asset' in result ? result.asset : result) as MediaAsset | undefined
    const kind = operation === 'image-gen' || operation === 'image-edit' ? 'image' : 'audio'
    if (
      !asset?.id ||
      !asset.path ||
      asset.kind !== kind ||
      !asset.mime?.startsWith(kind + '/') ||
      !(asset.sizeBytes > 0) ||
      asset.generationRecovered ||
      !Number.isFinite(asset.createdAt) ||
      asset.createdAt <= startedAt ||
      asset.createdAt > recordedAt
    )
      return
    const identity = new TextEncoder().encode(JSON.stringify([projectId, asset.id]))
    const digest = await crypto.subtle.digest('SHA-256', identity)
    sampleId =
      'asset-' + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
  }
  const common = { providerKey, modelKey, durationMs, recordedAt }
  if (operation === 'image-gen') {
    await window.api.workspace.recordImageGenerationTiming({
      ...common,
      runId: sampleId,
      imageCount: 1,
      ...(features.resolution ? { resolution: features.resolution } : {})
    })
  } else {
    await window.api.workspace.recordGenerationTiming({
      ...common,
      ...features,
      sampleId,
      operation
    })
  }
}

/**
 * Start after quota/admission checks, from the actual request (including binding), not the card.
 * No timer for polling. The main process owns video completion, including task recovery.
 */
export async function observeGeneration<T>(
  observer: GenerationObserver | undefined,
  projectId: string,
  describe: () => GenerationRoute,
  send: () => Promise<IpcEnvelope<T>>
): Promise<IpcEnvelope<T>> {
  if (!observer) return send()
  const startedAt = Date.now()
  let route: GenerationRoute | undefined
  try {
    route = describe()
    observer.start?.(route, startedAt)
  } catch {
    // A detached editor/legacy configuration must never stop generation.
  }
  const result = await send()
  if (route && result.ok) {
    void storeSuccess(observer, projectId, route, result.data, startedAt).catch(() => undefined)
  }
  return result
}
