import { NodePrimaryButton, NodeSectionTitle } from '../../../canvas/NodePresentation'
// 音色克隆只登记可复用 voice_id；朗读文本由语音合成节点处理。
import { useEffect, useRef, useState } from 'react'
import { stopEventPropagation, useEditor } from 'tldraw'
import { mediaUrl, type NodeBodyProps } from '../../registry'
import { toast } from '../../../stores/toast'
import { countIncomingConnections } from '../../../canvas/graph'
import { markUndoPoint } from '../../../canvas/history'
import { readNodeConfig } from '../../../canvas/node-persistence'
import { runNodeManually } from '../../../engine/executor'
import { guiWorkflowInputOptions } from '../../../stores/workflowInput'
import { useAppStore } from '../../../stores/app'
import { Icon } from '../../../components/Icon'
import { AppSelect } from '../../../components/AppSelect'
import {
  MINIMAX_CLONE_MAX_BYTES,
  MINIMAX_CLONE_MAX_SECONDS,
  MINIMAX_CLONE_MIN_SECONDS,
  MINIMAX_CLONE_PROMPT_MAX_SECONDS,
  MINIMAX_VOICE_CLONE_MODELS,
  isValidMiniMaxVoiceId,
  parseTtsConfig,
  type TtsConfig
} from '@shared/tts'
import {
  QIANWEN_CLONE_MAX_BYTES,
  QIANWEN_CLONE_MAX_DURATION_SEC,
  isValidQianwenPrefix,
  qianwenCloneLanguageHintSupported,
  qianwenSupportsClone
} from '@shared/qianwen-tts'
import { modelsByModality, useGatewayStore } from '../../../stores/gateway'
import { parseNodeExtra } from '../../nodeValues'
import { InlineNoModelHint, pickImportedAsset } from './shared'

export function TtsBody({ shape }: NodeBodyProps): React.JSX.Element {
  const editor = useEditor()
  const project = useAppStore((state) => state.currentProject)
  const providers = useGatewayStore((state) => state.providers)
  const loaded = useGatewayStore((state) => state.loaded)
  const loadProviders = useGatewayStore((state) => state.load)
  const config = parseTtsConfig(readNodeConfig(shape))
  const [busy, setBusy] = useState(false)
  const [playing, setPlaying] = useState(false)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const backend = config.backend === 'qianwen' ? 'qianwen' : 'minimax'
  const models = modelsByModality(providers, 'audio').filter(
    (option) => backend === 'qianwen'
      ? option.provider.specId === 'qianwen' && qianwenSupportsClone(option.model.id) && (!option.model.operations || option.model.operations.includes('voice.clone'))
      : option.provider.specId === 'minimax' && MINIMAX_VOICE_CLONE_MODELS.includes(option.model.id)
  )
  const selected =
    models.find(
      (option) => option.provider.id === config.providerId && option.model.id === config.modelId
    ) ?? (!config.providerId ? models[0] : undefined)
  const profile = parseNodeExtra(shape.meta?.nodeExtra)['out-json']
  const voiceId =
    profile && typeof profile === 'object' && !Array.isArray(profile)
      ? String((profile as { voice_id?: unknown }).voice_id ?? '')
      : ''
  const invalidId = Boolean(config.voiceId.trim()) && (backend === 'qianwen' ? !isValidQianwenPrefix(config.voiceId.trim()) : !isValidMiniMaxVoiceId(config.voiceId.trim()))
  const incomingRef = countIncomingConnections(editor, shape.id, 'in-audio')

  const switchBackend = (next: 'minimax' | 'qianwen'): void => {
    if (next === backend) return
    const list = modelsByModality(providers, 'audio').filter((option) => next === 'qianwen'
      ? option.provider.specId === 'qianwen' && qianwenSupportsClone(option.model.id) && (!option.model.operations || option.model.operations.includes('voice.clone'))
      : option.provider.specId === 'minimax' && MINIMAX_VOICE_CLONE_MODELS.includes(option.model.id))
    const first = list[0]
    updateConfig({
      backend: next,
      providerId: first?.provider.id ?? '',
      modelId: first?.model.id ?? (next === 'qianwen' ? 'qwen-audio-3.0-tts-flash' : 'speech-2.8-turbo'),
      voiceId: '',
      textValidation: '',
      languageBoost: '',
      promptMediaId: '',
      promptMediaPath: '',
      promptMediaName: '',
      promptText: '',
      refMediaId: '',
      refMediaPath: '',
      refMediaMime: '',
      refMediaName: ''
    })
    markUndoPoint(editor, 'tts-backend')
  }

  useEffect(() => {
    if (!loaded) void loadProviders()
  }, [loaded, loadProviders])
  useEffect(() => () => audioRef.current?.pause(), [])

  const updateConfig = (patch: Partial<TtsConfig>): void => {
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: JSON.stringify({ ...config, ...patch }) }
    })
  }

  const uploadAudio = async (prompt: boolean): Promise<void> => {
    if (!project) return toast('项目未就绪')
    const response = await window.api.pickMedia(project.id)
    if (!response.ok) return toast(`上传失败：${response.error.message}`)
    const asset = pickImportedAsset({
      result: response.data,
      kind: 'audio',
      noun: prompt ? '一段辅助提示音' : '一段参考语音',
      mismatch: '请选择音频文件',
      projectId: project.id
    })
    if (!asset) return
    const extension = asset.path.slice(asset.path.lastIndexOf('.')).toLowerCase()
    if (!['.mp3', '.m4a', '.wav'].includes(extension)) return toast('仅支持 mp3、m4a 或 wav 音频')
    if (backend === 'qianwen') {
      if (asset.sizeBytes > QIANWEN_CLONE_MAX_BYTES) return toast('千问参考音频不能超过 10 MB')
      if (typeof asset.durationSec === 'number' && asset.durationSec > QIANWEN_CLONE_MAX_DURATION_SEC)
        return toast('千问参考音频时长不能超过 60 秒（建议 10–20 秒清晰人声）')
      updateConfig({
        refMediaId: asset.id,
        refMediaPath: asset.path,
        refMediaMime: asset.mime,
        refMediaName: asset.name ?? '参考语音'
      })
      return
    }
    if (asset.sizeBytes > MINIMAX_CLONE_MAX_BYTES)
      return toast('仅支持 20 MB 以内的 mp3、m4a 或 wav 音频')
    if (typeof asset.durationSec === 'number' && asset.durationSec > 0) {
      if (prompt && asset.durationSec >= MINIMAX_CLONE_PROMPT_MAX_SECONDS)
        return toast('辅助提示音必须短于 8 秒')
      if (
        !prompt &&
        (asset.durationSec < MINIMAX_CLONE_MIN_SECONDS ||
          asset.durationSec > MINIMAX_CLONE_MAX_SECONDS)
      )
        return toast('参考语音须为 10 秒至 5 分钟')
    }
    if (prompt)
      updateConfig({
        promptMediaId: asset.id,
        promptMediaPath: asset.path,
        promptMediaMime: asset.mime,
        promptMediaName: asset.name ?? '辅助提示音'
      })
    else
      updateConfig({
        refMediaId: asset.id,
        refMediaPath: asset.path,
        refMediaMime: asset.mime,
        refMediaName: asset.name ?? '参考语音'
      })
  }

  const clone = async (): Promise<void> => {
    if (!project) return toast('项目未就绪')
    if (!selected) return toast(backend === 'qianwen' ? '请选择千问复刻模型' : '请选择 MiniMax 语音模型')
    updateConfig({ backend, providerId: selected.provider.id, modelId: selected.model.id })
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

  const toggleReference = (): void => {
    if (!config.refMediaPath) return
    if (playing) return audioRef.current?.pause()
    audioRef.current?.pause()
    const audio = new Audio(mediaUrl(config.refMediaPath))
    audioRef.current = audio
    audio.onpause = () => setPlaying(false)
    audio.onended = () => setPlaying(false)
    void audio
      .play()
      .then(() => setPlaying(true))
      .catch(() => toast('参考语音播放失败'))
  }

  return (
    <div className="node-tts node-tts-clone">
      {config.refMediaId && (
        <div className="tts-section tts-reference-section">
          <NodeSectionTitle>参考语音</NodeSectionTitle>
          <div className="tts-ref-player">
            <button
              className="audio-play-btn tts-ref-play"
              aria-label={playing ? '暂停参考语音' : '试听参考语音'}
              onPointerDown={stopEventPropagation}
              onClick={(event) => {
                event.stopPropagation()
                toggleReference()
              }}
            >
              <Icon name={playing ? 'pause' : 'play'} size={15} />
            </button>
            <span className="tts-ref-name">{config.refMediaName || '参考语音'}</span>
            <button
              className="btn-ghost small"
              onPointerDown={stopEventPropagation}
              onClick={(event) => {
                event.stopPropagation()
                audioRef.current?.pause()
                audioRef.current = null
                updateConfig({
                  refMediaId: '',
                  refMediaPath: '',
                  refMediaMime: '',
                  refMediaName: ''
                })
              }}
            >
              移除
            </button>
          </div>
        </div>
      )}
      <div className="tts-section tts-engine-section">
        <NodeSectionTitle>复刻平台</NodeSectionTitle>
        <AppSelect
          className="gen-select small"
          aria-label="语音克隆平台"
          value={backend}
          onPointerDown={(event) => event.stopPropagation()}
          onChange={(event) => switchBackend(event.target.value === 'qianwen' ? 'qianwen' : 'minimax')}
        >
          <option value="minimax">MiniMax</option>
          <option value="qianwen">千问 AI 平台</option>
        </AppSelect>
      </div>
      <div className="tts-section tts-engine-section">
        <NodeSectionTitle>{backend === 'qianwen' ? '千问音色复刻' : 'MiniMax 音色克隆'}</NodeSectionTitle>
        <AppSelect
          className="gen-select"
          aria-label={backend === 'qianwen' ? '千问复刻模型' : 'MiniMax 语音模型'}
          value={selected?.key ?? ''}
          onPointerDown={(event) => event.stopPropagation()}
          onChange={(event) => {
            const next = models.find((option) => option.key === event.target.value)
            if (next) updateConfig({ backend, providerId: next.provider.id, modelId: next.model.id })
          }}
        >
          <option value="">{backend === 'qianwen' ? '选择千问目标模型…' : '选择 MiniMax 模型…'}</option>
          {models.map((option) => (
            <option key={option.key} value={option.key}>
              {option.label}
            </option>
          ))}
        </AppSelect>
        {loaded && !models.length && <InlineNoModelHint text={backend === 'qianwen' ? '尚未配置已验证「语音克隆」的千问模型，请到模型设置中添加千问连接并验证' : '尚未配置 MiniMax 模型'} />}
        <input
          className="gen-input"
          aria-label={backend === 'qianwen' ? '音色前缀（可选）' : '自定义音色 ID'}
          placeholder={backend === 'qianwen' ? '可选：音色前缀（1–10 位字母数字）' : '可选：自定义音色 ID'}
          value={config.voiceId}
          onPointerDown={(event) => event.stopPropagation()}
          onChange={(event) => updateConfig({ voiceId: event.target.value })}
        />
        {invalidId && (
          <small className="gen-capability-note error">
            {backend === 'qianwen' ? '千问前缀须为 1–10 位字母或数字（不能含中文、空格或下划线），留空则自动生成。' : '音色 ID 需 8～256 位，以字母开头，末位不能是 - 或 _。'}
          </small>
        )}
        {backend === 'qianwen' && qianwenCloneLanguageHintSupported(config.modelId) && (
          <div className="tts-options speech-field-row">
            <label className="opt-label">参考语种提示</label>
            <AppSelect
              className="gen-select small"
              aria-label="千问复刻语种提示"
              value={config.qianwenLanguageHint ?? ''}
              onPointerDown={(event) => event.stopPropagation()}
              onChange={(event) => updateConfig({ qianwenLanguageHint: event.target.value })}
            >
              <option value="">自动判别</option>
              <option value="zh">中文（zh）</option>
              <option value="en">英语（en）</option>
              <option value="ja">日语（ja）</option>
              <option value="ko">韩语（ko）</option>
              <option value="de">德语（de）</option>
              <option value="fr">法语（fr）</option>
              <option value="ru">俄语（ru）</option>
              <option value="es">西班牙语（es）</option>
              <option value="it">意大利语（it）</option>
              <option value="pt">葡萄牙语（pt）</option>
            </AppSelect>
          </div>
        )}
        {backend === 'minimax' && (
          <input
            className="gen-input"
            aria-label="参考语音原文"
            placeholder="可选：参考语音原文，用于内容校验"
            value={config.textValidation}
            onPointerDown={(event) => event.stopPropagation()}
            onChange={(event) => updateConfig({ textValidation: event.target.value.slice(0, 200) })}
          />
        )}
        {backend === 'qianwen' && (
          <small className="tts-upload-hint">
            参考音频：WAV/MP3/M4A，≤10MB、≤60 秒（建议 10–20 秒），含至少 5 秒连续清晰人声，避免背景音乐/噪声，采样率 ≥16kHz。创建音色免费，合成时才按目标模型计费；复刻与设计共享 1000 个自定义音色配额，1 年未使用自动清理。
          </small>
        )}
      </div>
      <NodePrimaryButton
        variant="secondary"
        onPointerDown={stopEventPropagation}
        onClick={(event) => {
          event.stopPropagation()
          void uploadAudio(false)
        }}
      >
        {config.refMediaId ? '替换参考语音' : '上传参考语音'}
      </NodePrimaryButton>
      {/* 2026-11-02 用户裁决：去掉「添加辅助提示音」——它和参考语音在上传上重复，
        克隆只需要一段参考语音；配置里的 prompt 字段保留以兼容旧项目与网关协议。 */}
      <NodePrimaryButton
        disabled={busy || !selected || (incomingRef === 0 && !config.refMediaId) || invalidId}
        onPointerDown={stopEventPropagation}
        onClick={(event) => {
          event.stopPropagation()
          void clone()
        }}
      >
        {busy ? '克隆中…' : '克隆音色'}
      </NodePrimaryButton>
      {voiceId && (
        <div className="tts-section voice-id-card">
          <NodeSectionTitle>已生成音色 ID</NodeSectionTitle>
          <div className="voice-id-row">
            <code className="voice-id-value">{voiceId}</code>
            <button
              className="btn-ghost small"
              onPointerDown={stopEventPropagation}
              onClick={(event) => {
                event.stopPropagation()
                void navigator.clipboard.writeText(voiceId).then(() => toast('已复制音色 ID'))
              }}
            >
              复制
            </button>
          </div>
          <small>{backend === 'qianwen'
            ? `将右侧音色档案端口连接到千问「语音合成」节点，并将合成模型选为 ${config.modelId}、使用同一千问连接。`
            : '将右侧音色档案端口连接到“语音合成”节点，再输入要朗读的文字。'}</small>
        </div>
      )}
    </div>
  )
}
