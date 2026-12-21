import { parseJsonObj } from '@shared/engine/helpers'
import { matchesModelKey, modelsByModality } from '@shared/engine/models'
import type { ProviderSummary } from '@shared/types'

/** Summarize only parameters stored on the card. Unset values follow its own live defaults. */
export function cardParameterSummary(
  type: string,
  config: string,
  providers: ProviderSummary[]
): string | null {
  const fields =
    type === 'image-gen'
      ? '渠道、模型、比例和分辨率'
      : type === 'video'
        ? '生成模式、模型和时长'
        : type === 'voice-design'
          ? '供应商、试听文本和音色 ID'
          : null
  if (!fields) return null
  const data = parseJsonObj(config) ?? {}
  const params =
    type === 'video' && typeof data.params === 'object' && data.params !== null
      ? (data.params as Record<string, unknown>)
      : data
  const values: string[] = []
  const chosen = data.modelKey
  if (typeof chosen === 'string' && chosen) {
    const model = modelsByModality(
      providers,
      type === 'video' ? 'video' : type === 'voice-design' ? 'audio' : 'image'
    ).find((option) => matchesModelKey(option, chosen))
    if (model) values.push(model.label)
  }
  if (
    type === 'video' &&
    typeof data.mode === 'string' &&
    ['reference', 'first-frame', 'first-last-frame'].includes(data.mode)
  )
    values.push(data.mode === 'reference' ? '多参考' : '首尾帧')
  const ratio = type === 'video' ? params.ratio : params.aspectRatio
  if (typeof ratio === 'string' && ratio) values.push(ratio)
  if (typeof params.resolution === 'string' && params.resolution) values.push(params.resolution)
  if (type === 'video' && typeof params.duration === 'number')
    values.push(params.duration === -1 ? '自动时长' : `${params.duration} 秒`)
  return values.join(' · ') || fields
}
