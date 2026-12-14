import type { Capability, ModelOperation } from '@free-creation/model-contracts'
import {
  DREAMINA_IMAGE_MODELS,
  DREAMINA_VIDEO_MODELS,
  dreaminaImageProfile,
  dreaminaVideoProfile
} from './dreamina-models'
import { imageCapabilitiesFor } from './image-capabilities'
import { resolveVideoNodeMode, videoCapabilitiesFor } from './video-capabilities'
import { VIDU_IMAGE_MODELS, VIDU_VIDEO_MODELS, viduModelLabel } from './vidu-models'

// Same per-asset cap as main/agent-flow/image-assets.ts; it applies to pinned
// Agent Flow assets only, not to the regular canvas or the upstream model.
export const CLI_FLOW_PINNED_MAX_BYTES = 20 * 1024 * 1024

export type CliMediaProtocol = 'vidu-cli' | 'dreamina-cli'

/** A stable non-secret catalog origin, never a Dreamina API endpoint or a place to send keys. */
export const DREAMINA_CATALOG_ORIGIN = 'https://jimeng.jianying.com'

export interface CliMediaEntry {
  id: string
  name: string
  modality: 'image' | 'video'
  operations: ModelOperation[]
  specId: 'vidu' | 'dreamina'
}

export function isCliMediaProtocol(protocol: string | undefined): protocol is CliMediaProtocol {
  return protocol === 'vidu-cli' || protocol === 'dreamina-cli'
}

export function cliProtocolForSpec(spec: string): CliMediaProtocol | undefined {
  if (spec === 'vidu') return 'vidu-cli'
  if (spec === 'dreamina') return 'dreamina-cli'
  return undefined
}

const imageEntry = (specId: CliMediaEntry['specId'], id: string, name: string, canEdit: boolean): CliMediaEntry => ({
  specId, id, name, modality: 'image', operations: canEdit ? ['image.generate', 'image.edit'] : ['image.generate']
})

const videoEntry = (specId: CliMediaEntry['specId'], id: string, name: string): CliMediaEntry => ({
  specId, id, name, modality: 'video', operations: ['video.generate']
})

/** These are CLI command profiles, NOT a claim that a binary/account/model is available. */
const catalog: Record<CliMediaProtocol, CliMediaEntry[]> = {
  'vidu-cli': [
    ...VIDU_IMAGE_MODELS.map((id) => imageEntry('vidu', id, viduModelLabel(id), true)),
    ...VIDU_VIDEO_MODELS.map((id) => videoEntry('vidu', id, viduModelLabel(id)))
  ],
  'dreamina-cli': [
    ...DREAMINA_IMAGE_MODELS.map((id) => imageEntry('dreamina', id, '即梦 ' + id, !!dreaminaImageProfile(id)?.maxReferenceImages)),
    ...DREAMINA_VIDEO_MODELS.map((id) =>
      videoEntry('dreamina', id, id.replace(/^seedance/, 'Seedance ').replace(/_vip$/, ' VIP'))
    )
  ]
}

export function cliMediaCatalog(protocol: CliMediaProtocol): CliMediaEntry[] {
  return catalog[protocol]
}

export function cliMediaEntry(protocol: string | undefined, id: string): CliMediaEntry | undefined {
  if (!isCliMediaProtocol(protocol)) return undefined
  const normalized = protocol === 'dreamina-cli'
    ? (dreaminaImageProfile(id)?.id ?? dreaminaVideoProfile(id)?.id)
    : id.trim()
  return catalog[protocol].find((entry) => entry.id === normalized)
}

/** One operation set for GUI registration, legacy migration, IPC and external adapters. */
export function cliMediaCapabilities(entry: CliMediaEntry): Capability[] {
  return entry.operations.map((operation): Capability => {
    const common = { operation, asynchronous: true, streaming: false, producedAssetKinds: [entry.modality] }
    if (entry.modality === 'image') {
      const image = imageCapabilitiesFor(entry.specId, entry.id, { hasReferences: operation === 'image.edit' })
      return {
        ...common, acceptedAssetKinds: operation === 'image.edit' ? ['image'] : [],
        controls: {
          ratios: image.ratios, resolutions: image.resolutions,
          ...(image.defaultResolution ? { defaultResolution: image.defaultResolution } : {}),
          ...(image.maxPromptChars ? { maxPromptChars: image.maxPromptChars } : {}),
          ...(operation === 'image.edit' ? { agentFlowPinnedMaxBytes: CLI_FLOW_PINNED_MAX_BYTES } : {}),
          maxReferenceImages: operation === 'image.edit' ? image.maxReferenceImages : 0,
          ...(image.outputFormats ? { outputFormats: image.outputFormats } : {}),
          ...(image.gifPresets ? {
            gifPresets: image.gifPresets,
            gifConstraints: { ratios: ['1:1'], resolutions: ['1k'] }
          } : {})
        }
      }
    }
    const video = videoCapabilitiesFor(entry.specId, entry.id)
    const single = video.modes.includes('first-frame')
    const pair = video.modes.includes('first-last-frame')
    const perMode = Object.fromEntries(video.modes.map((mode) => {
      const profile = videoCapabilitiesFor(entry.specId, entry.id, { mode })
      const frames = mode === 'first-frame' || mode === 'first-last-frame'
      return [mode, {
        durations: profile.durations, defaultDuration: profile.defaultDuration,
        resolutions: profile.resolutions, defaultResolution: profile.defaultResolution,
        ratios: frames && profile.frameRatioDerived ? [] : profile.ratios,
        frameRatioDerived: frames && !!profile.frameRatioDerived
      }]
    }))
    const acceptedAssetKinds: Capability['acceptedAssetKinds'] = ['image']
    if (video.supportsReferenceVideo) acceptedAssetKinds.push('video')
    if (video.supportsReferenceAudio) acceptedAssetKinds.push('audio')
    return {
      ...common, acceptedAssetKinds,
      controls: {
        ratios: video.ratios, resolutions: video.resolutions, durations: video.durations,
        agentFlowPinnedMaxBytes: CLI_FLOW_PINNED_MAX_BYTES,
        ...(video.maxReferenceImageBytes ? { maxReferenceImageBytes: video.maxReferenceImageBytes } : {}),
        ...(video.maxReferenceVideoBytes ? { maxReferenceVideoBytes: video.maxReferenceVideoBytes } : {}),
        ...(video.maxReferenceAudioBytes ? { maxReferenceAudioBytes: video.maxReferenceAudioBytes } : {}),
        ...(video.minReferenceDuration ? { minReferenceDuration: video.minReferenceDuration } : {}),
        ...(video.maxReferenceDuration ? { maxReferenceDuration: video.maxReferenceDuration } : {}),
        ...(video.maxPromptChars ? { maxPromptChars: video.maxPromptChars } : {}),
        modes: video.modes,
        nodeModes: resolveVideoNodeMode(video, {}).availableNodeModes,
        perMode,
        supportsSingleFirstFrame: single,
        zeroReferenceText: video.modes.includes('text'),
        framePolicy: pair ? (single ? 'optional' : 'required') : single ? 'only-first' : 'unsupported',
        requiresVisualReference: !!video.requiresVisualReference,
        ...(video.fixedGeneratedAudio !== undefined ? { fixedGeneratedAudio: video.fixedGeneratedAudio } : {}),
        ...(video.referenceBudgetNote ? { referenceBudgetNote: video.referenceBudgetNote } : {}),
        maxReferenceImages: video.maxReferenceImages,
        maxReferenceVideos: video.maxReferenceVideos,
        maxReferenceAudios: video.maxReferenceAudios,
        supportsFirstLastFrames: video.supportsFirstLastFrames,
        supportsGeneratedAudio: video.supportsGeneratedAudio,
        ...(video.maxReferenceTotal !== undefined ? { maxReferenceTotal: video.maxReferenceTotal } : {})
      }
    }
  })
}
