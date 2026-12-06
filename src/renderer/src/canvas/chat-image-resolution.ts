// 对话生图的分辨率选择项：由当前图片模型的能力表决定（工作台与悬浮窗共用）。
import {
  chatImageResolutions,
  normalizeChatImageResolution,
  type ChatImageResolution
} from '@shared/chat-image-skill'
import type { ModelOption } from '@shared/engine/models'

export const FALLBACK_CHAT_IMAGE_RESOLUTIONS: ChatImageResolution[] = ['1k', '2k', '4k']

export function chatImageResolutionLabel(resolution: ChatImageResolution): string {
  return resolution.toUpperCase()
}

/** 未指定模型（走默认生图模型）时无法查能力表，沿用固定三档。 */
export function chatImageResolutionOptions(
  imageOptions: ModelOption[],
  modelKey: string
): ChatImageResolution[] {
  const option = imageOptions.find((item) => item.key === modelKey)
  if (!option) return FALLBACK_CHAT_IMAGE_RESOLUTIONS
  return chatImageResolutions(option.provider.specId, option.model.id)
}

/** 切换图片模型后，把不再受支持的档位收敛为该模型的合法值。 */
export function chatImageResolutionAfterModelChange(
  imageOptions: ModelOption[],
  modelKey: string,
  resolution: ChatImageResolution
): ChatImageResolution {
  const option = imageOptions.find((item) => item.key === modelKey)
  if (!option) return FALLBACK_CHAT_IMAGE_RESOLUTIONS.includes(resolution) ? resolution : '1k'
  return normalizeChatImageResolution(option.provider.specId, option.model.id, resolution)
}
