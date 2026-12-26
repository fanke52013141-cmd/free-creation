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
// Request sizes are a transport allowlist. Values are the canvas's default target
// ratios, NOT promised upstream pixel dimensions (which can vary per result).
export const RELAY_IMAGE_SIZES = { '1024x1024': '1:1', '1536x1024': '4:3' } as const

/** Additional output ratios are local center crops, never additional provider sizes. */
export const RELAY_IMAGE_CROP_SIZES = {
  '16:9': '1536x1024',
  '21:9': '1536x1024',
  '9:16': '1024x1024',
  '3:4': '1024x1024'
} as const satisfies Record<string, keyof typeof RELAY_IMAGE_SIZES>
export type RelayImageCropAspectRatio = keyof typeof RELAY_IMAGE_CROP_SIZES
export const isRelayImageCropAspectRatio = (value: unknown): value is RelayImageCropAspectRatio =>
  typeof value === 'string' && Object.hasOwn(RELAY_IMAGE_CROP_SIZES, value)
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
