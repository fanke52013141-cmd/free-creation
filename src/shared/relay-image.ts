import type { Capability } from '@free-creation/model-contracts'

// Fixed provider contract, not inferred from similarly named models at other origins.
export const RELAY_IMAGE_BASE = 'https://api.999555999.com/v1'
export const RELAY_IMAGE_MODELS = [
  'gpt-image-2.6',
  'gpt-image-2',
  'gpt-image-2.5',
  'gpt-image-2.5-flare',
  'gpt-image-2.5-sunburst'
] as const
export const RELAY_IMAGE_SIZES = { '1024x1024': [1254, 1254], '1536x1024': [1448, 1086] } as const
export const isRelayImageBase = (url: string | undefined): boolean =>
  url?.trim().replace(/\/+$/, '') === RELAY_IMAGE_BASE
export const isRelayImageModel = (id: string): boolean =>
  (RELAY_IMAGE_MODELS as readonly string[]).includes(id)
export const relayImageCapability = (): Capability => ({
  operation: 'image.generate' as const,
  asynchronous: false,
  streaming: false,
  acceptedAssetKinds: [],
  producedAssetKinds: ['image' as const],
  controls: {
    maxReferenceImages: 0,
    sizes: ['1024x1024', '1536x1024']
  }
})
