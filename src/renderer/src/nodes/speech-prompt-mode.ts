import { ARK_AUDIO_MODEL, type SpeechConfig } from '@shared/speech'

/** A stale saved mode must never expose sound design on a model that cannot run it. */
export function speechPromptMode(config: Pick<SpeechConfig, 'backend' | 'modelId' | 'arkMode'>): {
  isArk: boolean
  isSoundDesign: boolean
  promptLabel: string
  promptPlaceholder: string
} {
  const isArk = config.backend === 'volc' && config.modelId === ARK_AUDIO_MODEL
  const isSoundDesign = isArk && config.arkMode === 'sound-design'
  return {
    isArk,
    isSoundDesign,
    promptLabel: isSoundDesign ? '声音提示词' : '朗读文本',
    promptPlaceholder: isSoundDesign ? '描述环境、音效或配乐…' : '输入要朗读的文本…'
  }
}
