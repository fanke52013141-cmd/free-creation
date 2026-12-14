import { useRef } from 'react'
import { stopEventPropagation } from 'tldraw'
import type {
  ImageCapabilities,
  ImageGenerationConfig,
  ImageGifPreset,
  ImageOutputFormat
} from '@shared/image-capabilities'
import { VIDU_DEFAULT_GIF_PRESET } from '@shared/vidu-models'
import { AppSelect } from '../../../components/AppSelect'

export type ImageOutputPatch = Pick<
  Partial<ImageGenerationConfig>,
  'outputFormat' | 'gifPreset' | 'aspectRatio' | 'size' | 'resolution'
>

function gifPresetLabel(preset: ImageGifPreset): string {
  const [pixels, frames] = preset.split('_')
  return pixels.replace('x', '×') + ' · ' + frames + ' 帧'
}

/** 生图、P 图共享同一组格式控件。GIF 的尺寸和帧数是一个不可拆开的供应商预设。 */
export function GenerationImageOptions({
  modelKey,
  capabilities,
  value,
  labelPrefix,
  onChange
}: {
  modelKey: string
  capabilities: ImageCapabilities
  value: ImageOutputPatch
  labelPrefix: string
  onChange: (patch: ImageOutputPatch) => void
}): React.JSX.Element | null {
  const previous = useRef<{ modelKey: string; png: ImageOutputPatch } | null>(null)
  const formats = capabilities.outputFormats
  if (!formats?.includes('gif') || !capabilities.gifPresets?.length) return null

  const changeFormat = (
    format: ImageOutputFormat,
    preset = VIDU_DEFAULT_GIF_PRESET as ImageGifPreset
  ): void => {
    if (!formats.includes(format)) return
    if (format === 'gif') {
      if (value.outputFormat !== 'gif') {
        const { aspectRatio, size, resolution } = value
        previous.current = { modelKey, png: { aspectRatio, size, resolution } }
      }
      onChange({
        outputFormat: 'gif',
        gifPreset: preset,
        aspectRatio: '1:1',
        size: '1:1',
        resolution: '1k'
      })
      return
    }
    const png = previous.current?.modelKey === modelKey ? previous.current.png : undefined
    onChange({
      outputFormat: 'png',
      gifPreset: undefined,
      aspectRatio: png?.aspectRatio,
      size: png?.size,
      resolution: png?.resolution
    })
  }
  return (
    <>
      <AppSelect
        className="gen-select gen-format"
        aria-label={labelPrefix + '格式'}
        value={value.outputFormat ?? 'png'}
        onPointerDown={stopEventPropagation}
        onChange={(event) => changeFormat(event.target.value as ImageOutputFormat)}
      >
        {formats.map((format) => (
          <option key={format} value={format}>
            {format.toUpperCase()}
          </option>
        ))}
      </AppSelect>
      {value.outputFormat === 'gif' && (
        <AppSelect
          className="gen-select gen-gif-preset"
          aria-label={labelPrefix + ' GIF 规格'}
          title="GIF 固定 1:1，按所选规格出图"
          value={value.gifPreset ?? VIDU_DEFAULT_GIF_PRESET}
          onPointerDown={stopEventPropagation}
          onChange={(event) => changeFormat('gif', event.target.value as ImageGifPreset)}
        >
          {capabilities.gifPresets.map((preset) => (
            <option key={preset} value={preset}>
              {gifPresetLabel(preset)}
            </option>
          ))}
        </AppSelect>
      )}
    </>
  )
}
