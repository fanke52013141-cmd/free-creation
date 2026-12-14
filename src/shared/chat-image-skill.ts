import {
  cheapestImageResolution,
  imageCapabilitiesFor,
  type ImageResolution
} from './image-capabilities'
import type { ProviderSpecId } from './types'

/** 对话生图可选的分辨率档位；与生图节点共用同一套取值。 */
export type ChatImageResolution = Exclude<ImageResolution, 'auto'>

export interface ChatImageSkillSettings {
  enabled: boolean
  modelKey: string
  resolution: ChatImageResolution
}

export interface ChatImageSkillTarget {
  generation?: import('./contracts').GenerationScope
  projectId: string
  providerId: string
  modelId: string
  resolution: ChatImageResolution
}

export function parseChatImageSkill(value: unknown): ChatImageSkillSettings {
  const item = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    enabled: item.enabled !== false,
    modelKey: typeof item.modelKey === 'string' ? item.modelKey : '',
    resolution:
      item.resolution === '2k' || item.resolution === '4k' || item.resolution === '1.5k'
        ? item.resolution
        : '1k'
  }
}

/**
 * 当前图片模型实际支持的分辨率档位（由能力表给出）。对话里的选择器只呈现这些档位，
 * 避免「能选但不能跑」：例如即梦 5.0 只收 2K/4K，5.0Pro 多一档 1.5K。
 * 能力表未声明分辨率的模型（OpenAI 兼容驱动等）沿用固定的 1K 档，由请求侧换算成尺寸。
 */
export function chatImageResolutions(
  specId: ProviderSpecId,
  modelId: string
): ChatImageResolution[] {
  const resolutions = imageCapabilitiesFor(specId, modelId).resolutions
  return resolutions.length > 0 ? resolutions : ['1k']
}

/** 把存量或切换模型后失效的档位收敛到该模型的合法值：优先保留用户的选择，否则取最便宜的一档。 */
export function normalizeChatImageResolution(
  specId: ProviderSpecId,
  modelId: string,
  resolution: unknown
): ChatImageResolution {
  const options = chatImageResolutions(specId, modelId)
  if (options.some((item) => item === resolution)) return resolution as ChatImageResolution
  return cheapestImageResolution(options) ?? options[0]
}

/** Closed parameters: the model may supply a prompt, never credentials, target or quality. */
export function chatImageParameters(
  specId: ProviderSpecId,
  modelId: string,
  resolution: ChatImageResolution
): {
  size: string
  resolution?: ChatImageResolution
} {
  const caps = imageCapabilitiesFor(specId, modelId)
  const lowQuality =
    caps.supportsQuality ||
    (caps.driver === 'toapis-task' &&
      (modelId === 'gpt-image-2-vip' || modelId === 'gpt-image-2-official'))
  if (!lowQuality && caps.driver !== 'dreamina-cli')
    throw new Error('此图片模型尚未验证最低质量设置，请选择支持 low 质量的模型')
  if (caps.resolutions.includes(resolution)) return { size: '1:1', resolution }
  if (resolution === '1k' && caps.sizeOptions.some((item) => item.value === '1024x1024')) {
    return { size: '1024x1024' }
  }
  throw new Error(`此图片模型不支持 ${resolution.toUpperCase()}，请更换模型或分辨率`)
}
