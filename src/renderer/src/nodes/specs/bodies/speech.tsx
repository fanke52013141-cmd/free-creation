import { RangeInput } from '../../../components/RangeInput'
import { NodePrimaryButton, NodeSectionTitle } from '../../../canvas/NodePresentation'
// 语音合成节点 Body（MiniMax 异步 / 火山引擎语音合成 1.0）。
//
// 这里不绕过 executor 调用模型：按钮只把当前配置与正文写回节点，然后交给统一的
// runNodeManually 运行路径。参数分组随 config.backend 变化——这正是用户要的
// 「选择模型的不同，也决定了它的输入和输出的结构」。
import { useEffect, useRef, useState } from 'react'
import { stopEventPropagation, useEditor } from 'tldraw'
import { mediaUrl, type NodeBodyProps, type NodeSettingsProps } from '../../registry'
import { selectedSuccessMediaResult } from '@shared/engine/deterministic-projections'
import { toast } from '../../../stores/toast'
import { countIncomingConnections } from '../../../canvas/graph'
import { markUndoPoint } from '../../../canvas/history'
import { readNodeConfig } from '../../../canvas/node-persistence'
import { runNodeManually } from '../../../engine/executor'
import { guiWorkflowInputOptions } from '../../../stores/workflowInput'
import { useAppStore } from '../../../stores/app'
import { AppSelect } from '../../../components/AppSelect'
import { Icon } from '../../../components/Icon'
import { modelsByModality, useGatewayStore } from '../../../stores/gateway'
import { InlineNoModelHint } from './shared'
import {
  ARK_AUDIO_MODEL, ARK_AUDIO_PROMPT_LIMIT, arkAudioPromptPrefix,
  SPEECH_BACKENDS,
  SPEECH_BITRATES,
  SPEECH_EMOTIONS,
  MINIMAX_ASYNC_SPEECH_MODELS,
  speechTextLimit,
  VOLC_REFERENCE_AUDIO_MAX_BYTES,
  VOLC_REFERENCE_AUDIO_MAX_COUNT,
  volcReferencePromptPrefix,
  defaultSpeechFormat,
  defaultSpeechSampleRate,
  parseSpeechConfig,
  isSpeechEmotionSupported,
  serializeSpeechConfig,
  type SpeechBackend,
  type SpeechConfig,
  type SpeechEmotion
} from '@shared/speech'
import type { ProviderSpecId } from '@shared/types'
import {
  QIANWEN_LANGUAGE_HINTS,
  QIANWEN_LANGUAGE_TYPES,
  QIANWEN_SAMPLE_RATES,
  defaultQianwenVoice,
  qianwenSystemVoices
} from '@shared/qianwen-tts'
import {
  clearSelectedMediaHistory,
  MediaFileActions,
  MediaResultGrid,
  pickImportedAsset,
  removeMediaResultFromShape,
  selectMediaResult,
  useClickGuard
} from './shared'
import { parseNodeExtra } from '../../nodeValues'
import { speechPromptMode } from '../../speech-prompt-mode'
import './speech-parameter.css'

interface SubtitleSentence {
  start_time: number
  end_time: number
  text: string
}

/** 每种当前协议只接受对应供应商：MiniMax 与火山引擎原生 API 不能互相顶替。 */
function acceptsProvider(backend: SpeechBackend, specId: ProviderSpecId): boolean {
  if (backend === 'minimax') return specId === 'minimax'
  if (backend === 'qianwen') return specId === 'qianwen'
  return specId === 'volc-speech'
}

const QIANWEN_LANGUAGE_LABELS: Record<string, string> = {
  zh: '中文 zh', en: '英语 en', fr: '法语 fr', de: '德语 de', ja: '日语 ja', ko: '韩语 ko',
  ru: '俄语 ru', pt: '葡萄牙语 pt', th: '泰语 th', id: '印尼语 id', vi: '越南语 vi', es: '西班牙语 es',
  it: '意大利语 it', ms: '马来语 ms', fil: '菲律宾语 fil', ar: '阿拉伯语 ar'
}

function subtitleSentences(shape: NodeBodyProps['shape']): SubtitleSentence[] {
  const raw = parseNodeExtra(shape.meta?.nodeExtra)['out-subtitle']
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const sentences = (raw as { sentences?: unknown }).sentences
  if (!Array.isArray(sentences)) return []
  return sentences.filter(
    (item): item is SubtitleSentence =>
      Boolean(item) &&
      typeof item === 'object' &&
      typeof (item as SubtitleSentence).start_time === 'number' &&
      typeof (item as SubtitleSentence).end_time === 'number' &&
      typeof (item as SubtitleSentence).text === 'string'
  )
}

const formatSeconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`

export function SpeechBody({ shape, openPreview }: NodeBodyProps): React.JSX.Element {
  const guard = useClickGuard()
  const editor = useEditor()
  const project = useAppStore((s) => s.currentProject)
  const providers = useGatewayStore((s) => s.providers)
  const providersLoaded = useGatewayStore((s) => s.loaded)
  const loadProviders = useGatewayStore((s) => s.load)
  const config = parseSpeechConfig(readNodeConfig(shape))
  // 操作节点不持久化 mediaPath：卡内结果区读本次成功运行的 nodeResult。
  const resultMedia = selectedSuccessMediaResult(shape)
  const outputMediaPath = resultMedia?.mediaPath ?? ''
  const [draft, setDraft] = useState(shape.props.text)
  const [busy, setBusy] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [referencePlaying, setReferencePlaying] = useState(false)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const referenceAudioRef = useRef<HTMLAudioElement | null>(null)

  const incomingReferences = countIncomingConnections(editor, shape.id, 'in-audio')
  const hasTextInput = Boolean(draft.trim()) || countIncomingConnections(editor, shape.id, 'in-text') > 0
  const uploadedReference = Boolean(config.referenceAudioId && config.referenceAudioPath)
  const incomingVoiceProfiles = countIncomingConnections(editor, shape.id, 'in-voice')
  const referenceCount =
    config.backend === 'minimax' || config.backend === 'qianwen' ? 0 : incomingReferences + (uploadedReference ? 1 : 0)
  const { isArk, isSoundDesign, promptLabel, promptPlaceholder } = speechPromptMode(config)
  const maxReferences = isArk ? 6 - Number(Boolean(config.voiceId.trim())) : VOLC_REFERENCE_AUDIO_MAX_COUNT
  const maxReferenceBytes = isArk ? 15 * 1024 * 1024 : VOLC_REFERENCE_AUDIO_MAX_BYTES
  const isLocal = config.backend === 'indextts'
  // 本地 IndexTTS 的运行时状态；未探测到时空着，不假装可用。
  const [localRuntime, setLocalRuntime] = useState<{
    ready: boolean
    pythonPath: string | null
    modelDir: string | null
    reason: string | null
  } | null>(null)
  const [localRuntimeBusy, setLocalRuntimeBusy] = useState(false)

  const options = isLocal
    ? []
    : modelsByModality(providers, 'audio').filter(
        (option) =>
          acceptsProvider(config.backend, option.provider.specId) &&
          (config.backend === 'minimax'
            ? MINIMAX_ASYNC_SPEECH_MODELS.includes(option.model.id)
            : config.backend === 'qianwen'
              ? !option.model.operations || option.model.operations.includes('speech.synthesize')
              : ['seed-audio-1.0', ARK_AUDIO_MODEL].includes(option.model.id))
      )
  const isQwen3 = config.backend === 'qianwen' && config.modelId.trim().startsWith('qwen3-tts')
  const systemVoices = config.backend === 'qianwen' ? qianwenSystemVoices(config.modelId) : []
  const defaultVoice = config.backend === 'qianwen' ? defaultQianwenVoice(config.modelId) : ''
  const emotionOptions = SPEECH_EMOTIONS.filter((item) =>
    isSpeechEmotionSupported(config.modelId, item.value)
  )
  const sentences = subtitleSentences(shape)
  const draftUnits = isArk ? [...draft.trim()].length : draft.length
  const limit = isArk
    ? ARK_AUDIO_PROMPT_LIMIT - [...arkAudioPromptPrefix(config.arkMode, referenceCount + Number(Boolean(config.voiceId.trim())))].length
    : speechTextLimit(config.backend, config.modelId) -
    (config.backend === 'volc' ? volcReferencePromptPrefix(referenceCount).length : 0)
  const limitText = config.backend === 'qianwen' && !isQwen3 ? `${draftUnits} 字` : `${draftUnits} / ${limit} 字`

  useEffect(() => {
    if (!providersLoaded) void loadProviders()
  }, [providersLoaded, loadProviders])

  const detectLocalRuntime = async (): Promise<void> => {
    setLocalRuntimeBusy(true)
    try {
      const result = await window.api.indexttsDetect()
      setLocalRuntime(
        result.ok
          ? result.data
          : { ready: false, pythonPath: null, modelDir: null, reason: result.error.message }
      )
    } catch (error) {
      setLocalRuntime({
        ready: false,
        pythonPath: null,
        modelDir: null,
        reason: error instanceof Error ? error.message : String(error)
      })
    } finally {
      setLocalRuntimeBusy(false)
    }
  }

  useEffect(() => {
    if (!isLocal) return
    // 推迟到下一个任务再探测：探测结果会 setState，直接在 effect 同步段调用会触发级联渲染告警。
    const timer = setTimeout(() => {
      void detectLocalRuntime()
    }, 0)
    return () => clearTimeout(timer)
    // 只在切到本地引擎时探测一次；用户装好后可用「重新检测」按钮刷新。
  }, [isLocal])

  useEffect(() => {
    return () => {
      audioRef.current?.pause()
      referenceAudioRef.current?.pause()
      if (audioRef.current) audioRef.current.src = ''
      if (referenceAudioRef.current) referenceAudioRef.current.src = ''
      audioRef.current = null
      referenceAudioRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!audioRef.current) return
    audioRef.current.pause()
    audioRef.current.src = ''
    audioRef.current = null
    setPlaying(false)
  }, [outputMediaPath])

  const updateConfig = (patch: Partial<SpeechConfig>): void => {
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: serializeSpeechConfig({ ...config, ...patch }) }
    })
  }

  const updateText = (text: string): void => {
    if (text === shape.props.text) return
    editor.updateShape({ id: shape.id, type: 'node-card', props: { text } })
  }

  const uploadReferenceAudio = async (): Promise<void> => {
    if (!project) return toast('项目未就绪')
    const result = await window.api.pickMedia(project.id)
    if (!result.ok) return toast(`上传失败：${result.error.message}`)
    const asset = pickImportedAsset({
      result: result.data,
      kind: 'audio',
      noun: '一段参考音频',
      mismatch: '请选择音频文件',
      projectId: project.id
    })
    if (!asset) return
    const extension = asset.path.slice(asset.path.lastIndexOf('.')).toLowerCase()
    if (isLocal) {
      // 本地 IndexTTS 用 librosa 解码：wav/mp3/ogg/flac 稳妥；pcm 裸流先不接。
      if (!['.wav', '.mp3', '.ogg', '.flac', '.m4a'].includes(extension)) {
        toast('本地 IndexTTS 参考音频支持 wav、mp3、ogg、flac')
        return
      }
      if (asset.sizeBytes > 50 * 1024 * 1024) {
        toast('本地 IndexTTS 参考音频不能超过 50 MB')
        return
      }
    } else {
      if (isArk && !['.wav', '.mp3'].includes(extension)) {
        toast('方舟参考音频仅支持 WAV、MP3')
        return
      }
      if (!['.wav', '.mp3', '.pcm', '.ogg', '.opus'].includes(extension)) {
        toast('火山语音合成 1.0 参考音频仅支持 wav、mp3、pcm 或 ogg_opus 格式')
        return
      }
      if (asset.sizeBytes > maxReferenceBytes) {
        toast(
          `参考音频单段不能超过 ${maxReferenceBytes / (1024 * 1024)} MB`
        )
        return
      }
    }
    updateConfig({
      referenceAudioId: asset.id,
      referenceAudioPath: asset.path,
      referenceAudioName: asset.name ?? '参考音频'
    })
    markUndoPoint(editor, 'speech-reference-upload')
  }

  const removeReferenceAudio = (): void => {
    referenceAudioRef.current?.pause()
    referenceAudioRef.current = null
    setReferencePlaying(false)
    updateConfig({
      referenceAudioId: '',
      referenceAudioPath: '',
      referenceAudioName: ''
    })
    markUndoPoint(editor, 'speech-reference-remove')
  }

  const toggleReferencePlay = (): void => {
    if (!config.referenceAudioPath) return
    if (referencePlaying) {
      referenceAudioRef.current?.pause()
      setReferencePlaying(false)
      return
    }
    referenceAudioRef.current?.pause()
    const player = new Audio(mediaUrl(config.referenceAudioPath))
    player.currentTime = 0
    player.onended = () => setReferencePlaying(false)
    player.onpause = () => setReferencePlaying(false)
    referenceAudioRef.current = player
    void player.play().then(() => setReferencePlaying(true))
  }

  const switchBackend = (backend: SpeechBackend): void => {
    const format = defaultSpeechFormat(backend)
    updateConfig({
      backend,
      format,
      sampleRate: defaultSpeechSampleRate(backend, format),
      // 供应商与协议强绑定：换协议必须重选，不能把 MiniMax 实例留给火山通道。
      providerId: '',
      // 本地引擎没有云模型，留空避免被当成「未绑定模型」。
      modelId:
        backend === 'indextts' ? '' : backend === 'volc' ? 'seed-audio-1.0' : backend === 'qianwen' ? 'qwen-audio-3.0-tts-flash' : 'speech-2.8-hd',
      // 各供应商的音色 ID 不兼容，切换时清空以免把旧 ID 发给另一家。
      voiceId: '',
      qianwenVolume: 50,
      qianwenPitch: 1,
      qianwenSampleRate: 24000,
      qianwenLanguageHint: '',
      qianwenLanguageType: 'Auto',
      qianwenInstruction: ''
    })
    markUndoPoint(editor, 'speech-backend')
  }

  const togglePlay = (): void => {
    if (!outputMediaPath) return
    if (playing) {
      audioRef.current?.pause()
      setPlaying(false)
      return
    }
    const el = audioRef.current
    if (el) {
      el.currentTime = 0
      void el.play().then(() => setPlaying(true))
      return
    }
    const created = new Audio(mediaUrl(outputMediaPath))
    created.currentTime = 0
    created.onended = () => setPlaying(false)
    created.onpause = () => setPlaying(false)
    audioRef.current = created
    void created.play().then(() => setPlaying(true))
  }

  const generate = async (): Promise<void> => {
    if (!project) return toast('项目未就绪')
    updateText(draft)
    setBusy(true)
    try {
      await runNodeManually(
        editor,
        project.id,
        providers,
        shape.id,
        undefined,
        undefined,
        undefined,
        guiWorkflowInputOptions
      )
    } finally {
      setBusy(false)
    }
  }

  const hasOutput = Boolean(outputMediaPath)
  const canGenerate = isLocal
    ? hasTextInput &&
      draftUnits <= limit &&
      Boolean(config.referenceAudioId || incomingReferences > 0) &&
      localRuntime?.ready === true &&
      !localRuntimeBusy
    : hasTextInput &&
      options.some(
        (option) => option.provider.id === config.providerId && option.model.id === config.modelId
      ) &&
      draftUnits <= limit &&
      referenceCount <= maxReferences &&
      (config.backend !== 'qianwen' || Boolean(defaultVoice) || Boolean(config.voiceId.trim()) || incomingVoiceProfiles > 0)

  return (
    <div className="node-tts node-speech">
      {/* ── 协议与模型：决定下面所有参数分组与节点端口 ── */}
      <div className="tts-section speech-channel-section">
        <NodeSectionTitle>合成通道</NodeSectionTitle>
        <div className="tts-options speech-field-row">
          <label className="opt-label">供应商</label>
          <AppSelect
            className="gen-select small"
            aria-label="语音合成供应商"
            value={config.backend}
            onPointerDown={(e) => e.stopPropagation()}
            onChange={(e) => switchBackend(e.target.value as SpeechBackend)}
          >
            {SPEECH_BACKENDS.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </AppSelect>
        </div>
        {isLocal ? (
          <div className="speech-local-runtime" data-testid="indextts-runtime">
            <label className="opt-label">本地运行时</label>
            <span
              className={`node-wiring ${localRuntime?.ready ? 'ok' : 'warn'}`}
              title={localRuntime?.reason ?? undefined}
            >
              {localRuntimeBusy
                ? '检测中…'
                : localRuntime?.ready
                  ? '已就绪 · IndexTTS 2.5'
                  : (localRuntime?.reason ?? '尚未检测')}
            </span>
            <button
              className="btn-ghost small speech-local-runtime-detect"
              onPointerDown={(e) => stopEventPropagation(e)}
              onClick={(e) => {
                e.stopPropagation()
                void detectLocalRuntime()
              }}
            >
              重新检测
            </button>
          </div>
        ) : (
          <>
            <div className="tts-options speech-field-row">
              <label className="opt-label">模型</label>
              <AppSelect
                className="gen-select"
                aria-label="模型"
                value={config.providerId ? `${config.providerId}::${config.modelId}` : ''}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => {
                  const selected = options.find((item) => item.key === e.target.value)
                  if (selected) {
                    updateConfig({
                      providerId: selected.provider.id,
                      modelId: selected.model.id,
                      emotion: isSpeechEmotionSupported(selected.model.id, config.emotion)
                        ? config.emotion
                        : ''
                    })
                  }
                }}
              >
                <option value="">{providersLoaded ? '选择语音模型…' : '加载模型中…'}</option>
                {options.map((item) => (
                  <option key={item.key} value={item.key}>
                    {item.label}
                  </option>
                ))}
              </AppSelect>
            </div>
            {providersLoaded && options.length === 0 && (
              <InlineNoModelHint text={config.backend === 'qianwen' ? '尚未配置已验证的千问语音模型，请到模型设置添加千问连接并验证「语音合成」能力' : '尚未配置可用语音模型'} />
            )}
          </>
        )}
      </div>

      {/* ── 音色：用户强调音色与 ID 是最重要的信息 ── */}
      {!isLocal && (
        <div className="tts-section speech-voice-section">
          <NodeSectionTitle>音色</NodeSectionTitle>
          {config.backend === 'qianwen' && systemVoices.length > 0 && (
            <div className="tts-options speech-field-row" style={{ marginBottom: 6 }}>
              <label className="opt-label">常用系统音色</label>
              <AppSelect
                className="gen-select small"
                aria-label="千问常用系统音色"
                value={config.voiceId || ''}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => updateConfig({ voiceId: e.target.value })}
              >
                <option value="">默认（{defaultVoice}）</option>
                {systemVoices.map((voice) => (
                  <option key={voice} value={voice}>{voice}</option>
                ))}
                {config.voiceId.trim() && !systemVoices.includes(config.voiceId.trim()) && (
                  <option value={config.voiceId.trim()}>{config.voiceId.trim()}</option>
                )}
              </AppSelect>
            </div>
          )}
          <input
            className="gen-input"
            aria-label="音色 ID"
            spellCheck={false}
            value={config.voiceId}
            placeholder={config.backend === 'minimax' ? '音色 ID' : config.backend === 'qianwen' ? (defaultVoice ? `音色 ID（留空默认 ${defaultVoice}）` : '必填复刻/设计的音色 ID，或连接上游音色档案') : 'speaker 音色 ID（可选）'}
            onPointerDown={(e) => e.stopPropagation()}
            onChange={(e) => updateConfig({ voiceId: e.target.value })}
          />
          {config.backend === 'qianwen' && (
            <small className="tts-upload-hint">
              {incomingVoiceProfiles > 0
                ? '已连接上游音色档案，运行优先使用上游音色（须与当前千问连接、目标模型一致）。'
                : !defaultVoice
                  ? '该型号无系统音色，请填写音色 ID 或连接上游「音色设计 / 语音克隆」节点的音色档案。'
                  : '支持手填复刻/设计得到的 voice_id，或连接上游音色档案。'}
            </small>
          )}
        </div>
      )}

      {/* ── 参考音频：本地 IndexTTS 必填；火山可选（千问本节点不使用参考音频） ── */}
      {(config.backend === 'volc' || isLocal) && (
        <div className="tts-section tts-reference-section speech-reference-section">
          <NodeSectionTitle>{isLocal ? '参考音频（必填）' : '参考音频（可选）'}</NodeSectionTitle>
          {uploadedReference ? (
            <div className="tts-ref-player">
              <button
                className="audio-play-btn speech-reference-play"
                type="button"
                aria-label={referencePlaying ? '暂停参考音频' : '试听参考音频'}
                onPointerDown={(e) => stopEventPropagation(e)}
                onClick={(e) => {
                  e.stopPropagation()
                  toggleReferencePlay()
                }}
              >
                <Icon name={referencePlaying ? 'pause' : 'play'} size={15} />
              </button>
              <span className="tts-ref-name">{config.referenceAudioName || '参考音频'}</span>
              <button
                className="btn-ghost small"
                title="替换参考音频"
                onPointerDown={(e) => stopEventPropagation(e)}
                onClick={(e) => {
                  e.stopPropagation()
                  void uploadReferenceAudio()
                }}
              >
                替换
              </button>
              <button
                className="btn-ghost small danger"
                title="移除参考音频"
                onPointerDown={(e) => stopEventPropagation(e)}
                onClick={(e) => {
                  e.stopPropagation()
                  removeReferenceAudio()
                }}
              >
                移除
              </button>
            </div>
          ) : (
            <button
              className="tts-upload-btn"
              type="button"
              disabled={!isLocal && referenceCount >= maxReferences}
              onPointerDown={(e) => stopEventPropagation(e)}
              onClick={(e) => {
                e.stopPropagation()
                void uploadReferenceAudio()
              }}
            >
              上传参考音频
            </button>
          )}
          <small className="tts-upload-hint">
            {isLocal
              ? 'WAV / MP3 / OGG / FLAC · ≤50 MB · 建议 5–10 秒'
              : isArk ? 'WAV / MP3 · 每段 2–30 秒、≤15 MB；音色 ID 占一个名额' : 'WAV / MP3 / PCM / OGG OPUS · ≤10 MB'}
          </small>
          {!isLocal && referenceCount > maxReferences && (
            <div className="gen-capability-note error" role="alert">
              最多使用 {maxReferences} 段参考音频，请减少连线数量。
            </div>
          )}
        </div>
      )}

      {/* ── 朗读文本 ── */}
      <div className="tts-section speech-text-section">
        {isArk && <AppSelect aria-label="声音用途" value={config.arkMode ?? 'speech'}
          onPointerDown={e => stopEventPropagation(e)}
          onChange={e => updateConfig({ arkMode: e.target.value === 'sound-design' ? 'sound-design' : 'speech' })}>
          <option value="speech">配音</option><option value="sound-design">声音设计</option>
        </AppSelect>}
        <NodeSectionTitle>{promptLabel}</NodeSectionTitle>
        <textarea
          className="gen-textarea tts"
          aria-label={promptLabel}
          rows={3}
          value={draft}
          placeholder={promptPlaceholder}
          onPointerDown={(e) => e.stopPropagation()}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => updateText(draft)}
        />
        <div
          className={`audio-text-meta ${draftUnits > limit ? 'over-limit' : ''}`}
          role={draftUnits > limit ? 'alert' : undefined}
        >
          {limitText}
        </div>
      </div>

      {/* ── MiniMax 语音参数 ── */}
      {config.backend === 'minimax' && (
        <div className="tts-section speech-parameter-panel">
          <NodeSectionTitle>语音参数</NodeSectionTitle>
          <div className="tts-sliders">
            <div className="speech-range-row">
              <label className="speech-range-label">语速</label>
              <RangeInput
                className="speech-range-input"
                aria-label="语速"
                min="0.5"
                max="2"
                step="0.05"
                value={config.speed}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => updateConfig({ speed: Number(e.target.value) })}
              />
              <input
                type="number"
                className="speech-range-number"
                aria-label="语速数值"
                min="0.5"
                max="2"
                step="0.05"
                value={config.speed}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => updateConfig({ speed: Number(e.target.value) })}
              />
            </div>
            <div className="speech-range-row">
              <label className="speech-range-label">音量</label>
              <RangeInput
                className="speech-range-input"
                aria-label="音量"
                min="0.01"
                max="10"
                step="0.01"
                value={config.volume}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => updateConfig({ volume: Number(e.target.value) })}
              />
              <input
                type="number"
                className="speech-range-number"
                aria-label="音量数值"
                min="0.01"
                max="10"
                step="0.01"
                value={config.volume}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => updateConfig({ volume: Number(e.target.value) })}
              />
            </div>
            <div className="speech-range-row">
              <label className="speech-range-label">音调</label>
              <RangeInput
                className="speech-range-input"
                aria-label="音调"
                min="-12"
                max="12"
                step="1"
                value={config.pitch}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => updateConfig({ pitch: Number(e.target.value) })}
              />
              <input
                type="number"
                className="speech-range-number"
                aria-label="音调数值"
                min="-12"
                max="12"
                step="1"
                value={config.pitch}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => updateConfig({ pitch: Number(e.target.value) })}
              />
            </div>
          </div>
          <div className="tts-options speech-field-row speech-emotion-row">
            <label className="opt-label">情绪</label>
            <AppSelect
              className="gen-select small"
              aria-label="情绪"
              value={config.emotion}
              onPointerDown={(e) => e.stopPropagation()}
              onChange={(e) => updateConfig({ emotion: e.target.value as SpeechEmotion })}
            >
              {emotionOptions.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </AppSelect>
          </div>
        </div>
      )}

      {config.backend === 'minimax' && (
        <div className="tts-section speech-pronunciation-section">
          <NodeSectionTitle>读音纠正（可选）</NodeSectionTitle>
          <textarea
            className="gen-textarea tts short speech-pronunciation-input"
            aria-label="读音纠正（可选）"
            value={config.pronunciationTones}
            onPointerDown={(e) => e.stopPropagation()}
            onChange={(e) => updateConfig({ pronunciationTones: e.target.value })}
          />
        </div>
      )}

      {/* ── 千问 AI 平台参数（Qwen-Audio / CosyVoice / Qwen3-TTS） ── */}
      {config.backend === 'qianwen' && (
        <div className="tts-section speech-parameter-panel">
          <NodeSectionTitle>{isQwen3 ? 'Qwen3-TTS 参数' : '语音参数'}</NodeSectionTitle>
          {!isQwen3 ? (
            <>
              <div className="tts-sliders">
                <div className="speech-range-row">
                  <label className="speech-range-label">语速</label>
                  <RangeInput
                    className="speech-range-input"
                    aria-label="语速"
                    min="0.5"
                    max="2"
                    step="0.05"
                    value={config.speed}
                    onPointerDown={(e) => e.stopPropagation()}
                    onChange={(e) => updateConfig({ speed: Number(e.target.value) })}
                  />
                  <input
                    type="number"
                    className="speech-range-number"
                    aria-label="语速数值"
                    min="0.5"
                    max="2"
                    step="0.05"
                    value={config.speed}
                    onPointerDown={(e) => e.stopPropagation()}
                    onChange={(e) => updateConfig({ speed: Number(e.target.value) })}
                  />
                </div>
                <div className="speech-range-row">
                  <label className="speech-range-label">音量</label>
                  <RangeInput
                    className="speech-range-input"
                    aria-label="音量"
                    min="0"
                    max="100"
                    step="1"
                    value={config.qianwenVolume ?? 50}
                    onPointerDown={(e) => e.stopPropagation()}
                    onChange={(e) => updateConfig({ qianwenVolume: Math.round(Number(e.target.value)) })}
                  />
                  <input
                    type="number"
                    className="speech-range-number"
                    aria-label="音量数值"
                    min="0"
                    max="100"
                    step="1"
                    value={config.qianwenVolume ?? 50}
                    onPointerDown={(e) => e.stopPropagation()}
                    onChange={(e) => updateConfig({ qianwenVolume: Math.round(Number(e.target.value)) })}
                  />
                </div>
                <div className="speech-range-row">
                  <label className="speech-range-label">音调</label>
                  <RangeInput
                    className="speech-range-input"
                    aria-label="音调"
                    min="0.5"
                    max="2"
                    step="0.05"
                    value={config.qianwenPitch ?? 1}
                    onPointerDown={(e) => e.stopPropagation()}
                    onChange={(e) => updateConfig({ qianwenPitch: Number(e.target.value) })}
                  />
                  <input
                    type="number"
                    className="speech-range-number"
                    aria-label="音调数值"
                    min="0.5"
                    max="2"
                    step="0.05"
                    value={config.qianwenPitch ?? 1}
                    onPointerDown={(e) => e.stopPropagation()}
                    onChange={(e) => updateConfig({ qianwenPitch: Number(e.target.value) })}
                  />
                </div>
              </div>
              <div className="tts-options speech-field-row speech-emotion-row">
                <label className="opt-label">语言提示</label>
                <AppSelect
                  className="gen-select small"
                  aria-label="千问语言提示"
                  value={config.qianwenLanguageHint ?? ''}
                  onPointerDown={(e) => e.stopPropagation()}
                  onChange={(e) => updateConfig({ qianwenLanguageHint: e.target.value })}
                >
                  <option value="">自动判别</option>
                  {QIANWEN_LANGUAGE_HINTS.map((code) => (
                    <option key={code} value={code}>{QIANWEN_LANGUAGE_LABELS[code] ?? code}</option>
                  ))}
                </AppSelect>
              </div>
              <div className="tts-pronunciation-wrap" style={{ marginTop: 6 }}>
                <label className="opt-label">语气指令（可选，≤500 字）</label>
                <textarea
                  className="gen-textarea tts short"
                  aria-label="千问语气指令"
                  rows={2}
                  maxLength={500}
                  placeholder="例如：用温柔亲切、略带笑意的语气朗读"
                  value={config.qianwenInstruction ?? ''}
                  onPointerDown={(e) => e.stopPropagation()}
                  onChange={(e) => updateConfig({ qianwenInstruction: e.target.value })}
                />
              </div>
            </>
          ) : (
            <>
              <div className="tts-options speech-field-row speech-emotion-row">
                <label className="opt-label">语种</label>
                <AppSelect
                  className="gen-select small"
                  aria-label="千问 Qwen3 语种"
                  value={config.qianwenLanguageType ?? 'Auto'}
                  onPointerDown={(e) => e.stopPropagation()}
                  onChange={(e) => updateConfig({ qianwenLanguageType: e.target.value })}
                >
                  {QIANWEN_LANGUAGE_TYPES.map((lang) => (
                    <option key={lang} value={lang}>{lang === 'Auto' ? 'Auto（自动判别）' : lang}</option>
                  ))}
                </AppSelect>
              </div>
              <small className="tts-upload-hint">Qwen3-TTS 非流式单次最多 600 字，不支持语速/音量/音调与语气指令参数。</small>
            </>
          )}
        </div>
      )}

      {/* ── 火山引擎语音合成 1.0 参数 ── */}
      {config.backend === 'volc' && (
        <div className="tts-section speech-parameter-panel">
          <NodeSectionTitle>{isSoundDesign ? '输出参数' : '语音参数'}</NodeSectionTitle>
          {!isSoundDesign && <div className="tts-sliders">
            <div className="speech-range-row">
              <label className="speech-range-label">语速</label>
              <RangeInput
                className="speech-range-input"
                aria-label="语速"
                min="-50"
                max="100"
                step="1"
                value={config.speechRate}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => updateConfig({ speechRate: Number(e.target.value) })}
              />
              <input
                type="number"
                className="speech-range-number"
                aria-label="语速数值"
                min="-50"
                max="100"
                step="1"
                value={config.speechRate}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => updateConfig({ speechRate: Number(e.target.value) })}
              />
            </div>
            <div className="speech-range-row">
              <label className="speech-range-label">音量</label>
              <RangeInput
                className="speech-range-input"
                aria-label="音量"
                min="-50"
                max="100"
                step="1"
                value={config.loudnessRate}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => updateConfig({ loudnessRate: Number(e.target.value) })}
              />
              <input
                type="number"
                className="speech-range-number"
                aria-label="音量数值"
                min="-50"
                max="100"
                step="1"
                value={config.loudnessRate}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => updateConfig({ loudnessRate: Number(e.target.value) })}
              />
            </div>
            <div className="speech-range-row">
              <label className="speech-range-label">音调</label>
              <RangeInput
                className="speech-range-input"
                aria-label="音调"
                min="-12"
                max="12"
                step="1"
                value={config.pitchRate}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => updateConfig({ pitchRate: Number(e.target.value) })}
              />
              <input
                type="number"
                className="speech-range-number"
                aria-label="音调数值"
                min="-12"
                max="12"
                step="1"
                value={config.pitchRate}
                onPointerDown={(e) => e.stopPropagation()}
                onChange={(e) => updateConfig({ pitchRate: Number(e.target.value) })}
              />
            </div>
          </div>}
          <label className="tts-inline-toggle">
            <input
              type="checkbox"
              checked={config.enableSubtitle}
              onPointerDown={(e) => e.stopPropagation()}
              onChange={(e) => updateConfig({ enableSubtitle: e.target.checked })}
            />
            返回字幕时间轴
          </label>
        </div>
      )}

      <NodePrimaryButton
        className="btn-generate"
        disabled={busy || shape.props.exec === 'queued' || !canGenerate}
        onPointerDown={(e) => stopEventPropagation(e)}
        onClick={(e) => {
          e.stopPropagation()
          void generate()
        }}
      >
        {shape.props.exec === 'queued' ? '排队中…' : busy ? '合成中…' : '合成语音'}
      </NodePrimaryButton>

      {hasOutput && (
        <>
          <div
            className="node-audio-player"
            data-node-interactive="media-preview"
            title="双击打开大窗播放器"
            onPointerDown={guard.onPointerDown}
            onDoubleClick={(e) =>
              guard.onDoubleClick(e, () => {
                if (playing) {
                  audioRef.current?.pause()
                  setPlaying(false)
                }
                openPreview({
                  kind: 'audio',
                  url: mediaUrl(outputMediaPath),
                  title: shape.props.title
                })
              })
            }
          >
            <div className={`audio-player-wave ${playing ? 'playing' : ''}`}>
              {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
                <span key={i} style={{ animationDelay: `${i * 0.12}s` }} />
              ))}
            </div>
            <div className="audio-player-info">
              <span className="audio-player-name">{shape.props.title}</span>
              <span className="audio-player-meta">{config.voiceId || '默认音色'}</span>
            </div>
            <div className="audio-player-actions">
              <button
                className="audio-play-btn"
                onPointerDown={(e) => stopEventPropagation(e)}
                onClick={(e) => {
                  e.stopPropagation()
                  togglePlay()
                }}
              >
                {playing ? '暂停' : '播放'}
              </button>
              <MediaFileActions shape={shape} />
            </div>
          </div>
          <MediaResultGrid
            shape={shape}
            kind="audio"
            onSelect={(item) => {
              const selected = selectMediaResult(shape, item)
              editor.updateShape({
                id: shape.id,
                type: 'node-card',
                props: selected.props,
                meta: { ...(shape.meta ?? {}), nodeResult: selected.nodeResult }
              })
              markUndoPoint(editor, 'speech-select-result')
            }}
            onDelete={(item) => {
              const nodeResult = removeMediaResultFromShape(shape, item)
              if (!nodeResult) return
              editor.updateShape({
                id: shape.id,
                type: 'node-card',
                meta: { ...(shape.meta ?? {}), nodeResult }
              })
              markUndoPoint(editor, 'speech-delete-result')
            }}
            onClear={() => {
              const nodeResult = clearSelectedMediaHistory(shape)
              if (!nodeResult) return
              editor.updateShape({
                id: shape.id,
                type: 'node-card',
                meta: { ...(shape.meta ?? {}), nodeResult }
              })
              markUndoPoint(editor, 'speech-clear-history')
            }}
            openPreview={(item) =>
              openPreview({
                kind: 'audio',
                url: mediaUrl(item.mediaPath),
                title: shape.props.title
              })
            }
          />
        </>
      )}

      {/* ── 字幕：只有火山语音合成 1.0 开启字幕时才有内容 ── */}
      {sentences.length > 0 && (
        <div className="tts-section speech-subtitle">
          <NodeSectionTitle>字幕时间轴（{sentences.length} 句）</NodeSectionTitle>
          <ol className="speech-subtitle-list">
            {sentences.slice(0, 8).map((sentence, index) => (
              <li key={`${sentence.start_time}-${index}`}>
                <span className="speech-subtitle-time">
                  {formatSeconds(sentence.start_time)}–{formatSeconds(sentence.end_time)}
                </span>
                <span className="speech-subtitle-text">{sentence.text}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  )
}

/** 语音合成节点的右侧设置面板：高级输出参数，不挤占卡片正文。 */
export function SpeechSettings({ shape, editor }: NodeSettingsProps): React.JSX.Element {
  const config = parseSpeechConfig(readNodeConfig(shape))
  const save = (patch: Partial<SpeechConfig>): void => {
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: serializeSpeechConfig({ ...config, ...patch }) }
    })
  }

  return (
    <div className="node-settings speech-settings">
      {config.backend === 'qianwen' && !config.modelId.trim().startsWith('qwen3-tts') && (
        <div className="settings-row">
          <label className="opt-label">采样率</label>
          <AppSelect
            className="gen-select small"
            aria-label="千问采样率"
            value={String(config.qianwenSampleRate ?? 24000)}
            onChange={(e) => save({ qianwenSampleRate: Number(e.target.value) })}
          >
            {QIANWEN_SAMPLE_RATES.map((rate) => (
              <option key={rate} value={rate}>
                {rate} Hz
              </option>
            ))}
          </AppSelect>
        </div>
      )}
      {config.backend === 'minimax' && (
        <>
          {/* 码率与声道只被 MiniMax 异步通道的 audio_setting 读取；其他后端不收这两个字段，故不呈现。 */}
          <div className="settings-row">
            <label className="opt-label">码率</label>
            <AppSelect
              className="gen-select small"
              aria-label="码率"
              value={String(config.bitrate)}
              onChange={(e) => save({ bitrate: Number(e.target.value) })}
            >
              {SPEECH_BITRATES.map((rate) => (
                <option key={rate} value={rate}>
                  {rate / 1000} kbps
                </option>
              ))}
            </AppSelect>
          </div>
          <div className="settings-row">
            <label className="opt-label">声道</label>
            <AppSelect
              className="gen-select small"
              aria-label="声道"
              value={String(config.audioChannel)}
              onChange={(e) => save({ audioChannel: Number(e.target.value) === 2 ? 2 : 1 })}
            >
              <option value="1">单声道</option>
              <option value="2">双声道</option>
            </AppSelect>
          </div>
          <label className="tts-inline-toggle">
            <input
              type="checkbox"
              checked={config.englishNormalization}
              onChange={(e) => save({ englishNormalization: e.target.checked })}
            />
            英文规范化
          </label>
          <div className="tts-sliders">
            <div className="tts-slider-row">
              <label className="opt-label">音色修饰 · 音调 {config.voicePitch}</label>
              <RangeInput
                aria-label="音色修饰 · 音调"
                min="-100"
                max="100"
                step="1"
                value={config.voicePitch}
                onChange={(e) => save({ voicePitch: Number(e.target.value) })}
              />
            </div>
            <div className="tts-slider-row">
              <label className="opt-label">音色修饰 · 强度 {config.voiceIntensity}</label>
              <RangeInput
                aria-label="音色修饰 · 强度"
                min="-100"
                max="100"
                step="1"
                value={config.voiceIntensity}
                onChange={(e) => save({ voiceIntensity: Number(e.target.value) })}
              />
            </div>
            <div className="tts-slider-row">
              <label className="opt-label">音色修饰 · 音色 {config.voiceTimbre}</label>
              <RangeInput
                aria-label="音色修饰 · 音色"
                min="-100"
                max="100"
                step="1"
                value={config.voiceTimbre}
                onChange={(e) => save({ voiceTimbre: Number(e.target.value) })}
              />
            </div>
          </div>
        </>
      )}
      <label className="tts-inline-toggle">
        <input
          type="checkbox"
          checked={config.aigcWatermark}
          onChange={(e) => save({ aigcWatermark: e.target.checked })}
        />
        AIGC 音频水印
      </label>
    </div>
  )
}
