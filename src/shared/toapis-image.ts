/** Known ToAPIs image request contracts. A model name alone never selects a provider. */
export const TOAPIS_IMAGE_BASE = 'https://api.toapis.cn/v1'
export const TOAPIS_GEMINI_FLASH_IMAGE = 'gemini-2.5-flash-image-preview'
export const TOAPIS_GPT_IMAGE_VIP = 'gpt-image-2-vip'
export const isToapisImageBase = (url?: string): boolean =>
  url?.trim().replace(/\/+$/, '') === TOAPIS_IMAGE_BASE
export const isToapisImageModel = (id: string): boolean =>
  id === TOAPIS_GEMINI_FLASH_IMAGE || id === TOAPIS_GPT_IMAGE_VIP
/** Explicit ToAPIs adapters are already async. Only the exact, supplied endpoint and
 * two documented models promote a generic image connection; never rewrite URL or key. */
export const isToapisImageRoute = (protocol: string, url: string | undefined, modelId: string): boolean =>
  protocol === 'toapis' || (['relay', 'openai', 'openai-compatible', 'custom'].includes(protocol) &&
    isToapisImageBase(url) && isToapisImageModel(modelId))
