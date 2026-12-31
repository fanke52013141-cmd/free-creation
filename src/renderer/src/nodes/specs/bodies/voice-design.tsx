import { NodePrimaryButton, NodeSectionTitle } from '../../../canvas/NodePresentation'
// 音色设计节点 Body（MiniMax voice_design）。
//
// 节点定位：输入音色描述 → 输出试听音频与可复用的音色 ID。
// 音色 ID 同时以 out-json（voice.profile@1）暴露给下游语音合成节点，并在这里就地展示
// 与复制，方便用户在没有连线时也能手动引用。
import { useEffect, useRef, useState } from 'react'
import { stopEventPropagation, useEditor } from 'tldraw'
import { mediaUrl, type NodeBodyProps } from '../../registry'
import { selectedSuccessMediaResult } from '@shared/engine/deterministic-projections'
import { featureKeyOf, resolveFeatureOption } from '@shared/engine/models'
import { toast } from '../../../stores/toast'
import { markUndoPoint } from '../../../canvas/history'
import { readNodeConfig } from '../../../canvas/node-persistence'
import { runNodeManually } from '../../../engine/executor'
import { rendererGateway } from '../../../engine/rendererGateway'
import { guiWorkflowInputOptions } from '../../../stores/workflowInput'
import { useAppStore } from '../../../stores/app'
import { AppSelect } from '../../../components/AppSelect'
import { useGatewayStore } from '../../../stores/gateway'
import {
  DEFAULT_VOICE_DESIGN_CONFIG,
  VOICE_DESIGN_PREVIEW_LIMIT,
  parseVoiceDesignConfig,
  serializeVoiceDesignConfig,
  type VoiceDesignConfig
} from '@shared/voice-design'
import {
  QIANWEN_DEFAULT_DESIGN_PREVIEW,
  QIANWEN_DESIGN_PREVIEW_MAX,
  QIANWEN_DESIGN_PREVIEW_MIN,
  isValidQianwenPrefix,
  qianwenSupportsDesign
} from '@shared/qianwen-tts'
import {
  clearSelectedMediaHistory,
  InlineNoModelHint,
  MediaFileActions,
  MediaResultGrid,
  removeMediaResultFromShape,
  selectMediaResult,
  useClickGuard
} from './shared'
import { parseNodeExtra } from '../../nodeValues'

/** 从本次运行的 out-json 投影里取出设计出的音色 ID。 */
function designedVoiceId(shape: NodeBodyProps['shape']): string {
  const value = parseNodeExtra(shape.meta?.nodeExtra)['out-json']
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  const voiceId = (value as { voice_id?: unknown }).voice_id
  return typeof voiceId === 'string' ? voiceId : ''
}

export function VoiceDesignBody({ shape, openPreview }: NodeBodyProps): React.JSX.Element {
  const guard = useClickGuard()
  const editor = useEditor()
  const project = useAppStore((s) => s.currentProject)
  const providers = useGatewayStore((s) => s.providers)
  const bindings = useGatewayStore((s) => s.modelBindings)
  const providersLoaded = useGatewayStore((s) => s.loaded)
  const loadProviders = useGatewayStore((s) => s.load)
  const config = parseVoiceDesignConfig(readNodeConfig(shape))
  const [draft, setDraft] = useState(shape.props.text)
  const [busy, setBusy] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [resolvedBinding, setResolvedBinding] = useState<{
    featureKey: string
    selectedModelKey?: string
    providers: typeof providers
    bindings: typeof bindings
    available: boolean
  }>()
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const featureKey = featureKeyOf(config, 'voice.design')
  const selectedModelKey = config.providerId && config.modelId
    ? `${config.providerId}::${config.modelId}`
    : undefined

  useEffect(() => {
    if (!providersLoaded) return
    let current = true
    const resolved = (available: boolean): void => {
      if (current) setResolvedBinding({ featureKey, selectedModelKey, providers, bindings, available })
    }
    void resolveFeatureOption(rendererGateway, providers, featureKey, 'voice.design', selectedModelKey)
      .then((option) => resolved(option?.provider.specId === 'minimax' || option?.provider.specId === 'qianwen'), () => resolved(false))
    return () => { current = false }
  }, [providersLoaded, providers, bindings, featureKey, selectedModelKey])

  // MiniMax 的 voice_design 请求体不带 model，选供应商即可；千问必须把 target_model 发给服务端，
  // 且下游合成模型必须与创建时的 target_model 一致，因此千问侧精确到「连接 + 模型」。
  const minimaxProviders = providers.flatMap((provider) => {
    if (provider.specId !== 'minimax') return []
    const model = provider.models.find(
      (item) =>
        item.modality === 'audio' && (!item.operations || item.operations.includes('voice.design'))
    )
    return model ? [{ provider, model }] : []
  })
  const qianwenTargets = providers.flatMap((provider) => {
    if (provider.specId !== 'qianwen') return []
    return provider.models
      .filter((item) => item.modality === 'audio' && qianwenSupportsDesign(item.id) && (!item.operations || item.operations.includes('voice.design')))
      .map((model) => ({ provider, model }))
  })
  const [channelDraft, setChannelDraft] = useState<'minimax' | 'qianwen'>('minimax')
  const providerSpec = providers.find((item) => item.id === config.providerId)?.specId
  const channel: 'minimax' | 'qianwen' = providerSpec === 'qianwen' ? 'qianwen' : providerSpec === 'minimax' ? 'minimax' : channelDraft
  const activeTargets = channel === 'qianwen' ? qianwenTargets : minimaxProviders
  const optionValue = (item: (typeof activeTargets)[number]): string =>
    channel === 'qianwen' ? `${item.provider.id}::${item.model.id}` : item.provider.id
  const desiredKey = channel === 'qianwen' ? `${config.providerId}::${config.modelId}` : config.providerId
  const selectValue = activeTargets.some((item) => optionValue(item) === desiredKey) ? desiredKey : ''

  const switchChannel = (next: 'minimax' | 'qianwen'): void => {
    setChannelDraft(next)
    const list = next === 'qianwen' ? qianwenTargets : minimaxProviders
    const first = list[0]
    updateConfig({
      providerId: first?.provider.id ?? '',
      modelId: first?.model.id ?? '',
      ...(next === 'qianwen' && (config.previewText.length < QIANWEN_DESIGN_PREVIEW_MIN || config.previewText.length > QIANWEN_DESIGN_PREVIEW_MAX)
        ? { previewText: QIANWEN_DEFAULT_DESIGN_PREVIEW }
        : {})
    })
    markUndoPoint(editor, 'voice-design-channel')
  }

  const previewInvalid = channel === 'qianwen' && (config.previewText.length < QIANWEN_DESIGN_PREVIEW_MIN || config.previewText.length > QIANWEN_DESIGN_PREVIEW_MAX)
  const prefixInvalid = channel === 'qianwen' && Boolean(config.voiceId.trim()) && !isValidQianwenPrefix(config.voiceId.trim())
  const promptTooLong = channel === 'qianwen' && draft.length > 500
  const voiceId = designedVoiceId(shape)
  // 操作节点不持久化 mediaPath：卡内结果区读本次成功运行的 nodeResult。
  const resultMedia = selectedSuccessMediaResult(shape)
  const outputMediaPath = resultMedia?.mediaPath ?? ''

  useEffect(() => {
    if (!providersLoaded) void loadProviders()
  }, [providersLoaded, loadProviders])

  useEffect(() => {
    return () => {
      audioRef.current?.pause()
      if (audioRef.current) audioRef.current.src = ''
      audioRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!audioRef.current) return
    audioRef.current.pause()
    audioRef.current.src = ''
    audioRef.current = null
    setPlaying(false)
  }, [outputMediaPath])

  const updateConfig = (patch: Partial<VoiceDesignConfig>): void => {
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: serializeVoiceDesignConfig({ ...config, ...patch }) }
    })
  }

  const updateText = (text: string): void => {
    if (text === shape.props.text) return
    editor.updateShape({ id: shape.id, type: 'node-card', props: { text } })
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
  const canGenerate =
    Boolean(draft.trim()) &&
    Boolean(config.previewText.trim()) &&
    !previewInvalid &&
    !prefixInvalid &&
    !promptTooLong &&
    resolvedBinding?.featureKey === featureKey &&
    resolvedBinding.selectedModelKey === selectedModelKey &&
    resolvedBinding.providers === providers &&
    resolvedBinding.bindings === bindings &&
    resolvedBinding.available

  return (
    <div className="node-tts node-voice-design">
      <div className="tts-section voice-design-provider-section">
        <NodeSectionTitle>音色设计平台</NodeSectionTitle>
        <AppSelect
          className="gen-select small"
          aria-label="音色设计平台"
          value={channel}
          onPointerDown={(e) => e.stopPropagation()}
          onChange={(e) => switchChannel(e.target.value === 'qianwen' ? 'qianwen' : 'minimax')}
        >
          <option value="minimax">MiniMax</option>
          <option value="qianwen">千问 AI 平台（北京地域）</option>
        </AppSelect>
        <div className="tts-options speech-field-row" style={{ marginTop: 6 }}>
          <label className="opt-label">{channel === 'qianwen' ? '目标模型' : '供应商'}</label>
          <AppSelect
            className="gen-select voice-design-provider-select"
            aria-label={channel === 'qianwen' ? '千问目标模型' : 'MiniMax 供应商'}
            value={selectValue}
            onPointerDown={(e) => e.stopPropagation()}
            onChange={(e) => {
              const selected = activeTargets.find((item) => optionValue(item) === e.target.value)
              if (selected) {
                updateConfig({
                  providerId: selected.provider.id,
                  modelId: selected.model.id,
                  ...(channel === 'qianwen' && previewInvalid ? { previewText: QIANWEN_DEFAULT_DESIGN_PREVIEW } : {})
                })
              }
            }}
          >
            <option value="">{providersLoaded ? (channel === 'qianwen' ? '选择千问目标模型…' : '选择 MiniMax 供应商…') : '加载中…'}</option>
            {activeTargets.map((item) => (
              <option key={optionValue(item)} value={optionValue(item)}>
                {channel === 'qianwen' ? `${item.provider.name} · ${item.model.id}` : item.provider.name}
              </option>
            ))}
          </AppSelect>
        </div>
        {providersLoaded && !activeTargets.length && (
          <InlineNoModelHint text={channel === 'qianwen' ? '尚未配置已验证「音色设计」的千问模型，请到模型设置添加千问连接并验证' : '尚未配置 MiniMax 供应商'} />
        )}
        {channel === 'qianwen' && (
          <small className="tts-upload-hint">官方仅北京地域支持音色设计；音色绑定目标模型 {config.modelId || '未选择'}，下游合成须使用同一模型与同一连接。</small>
        )}
      </div>

      <div className="tts-section voice-design-description-section">
        <NodeSectionTitle>音色描述</NodeSectionTitle>
        <textarea
          className="gen-textarea tts voice-design-prompt"
          rows={3}
          aria-label="音色描述"
          value={draft}
          placeholder="描述想要的音色，例如：年轻女性，声音清亮温柔，语速偏慢，略带笑意…"
          onPointerDown={(e) => e.stopPropagation()}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => updateText(draft)}
        />
        <div className={`audio-text-meta voice-design-char-count${promptTooLong ? ' over-limit' : ''}`} aria-live="polite">
          {channel === 'qianwen' ? `${draft.length} / 500 字（仅中英文）· 可由文本节点提供` : `${draft.length} 字 · 可由文本节点提供`}
        </div>
      </div>

      <div className="tts-section voice-design-parameters-section">
        <NodeSectionTitle>设计参数</NodeSectionTitle>
        <label
          className="opt-label voice-design-field-label"
          htmlFor={`voice-design-preview-${shape.id}`}
        >
          试听文本
        </label>
        <input
          className="gen-input"
          id={`voice-design-preview-${shape.id}`}
          aria-label="试听文本"
          value={config.previewText}
          maxLength={channel === 'qianwen' ? QIANWEN_DESIGN_PREVIEW_MAX : VOICE_DESIGN_PREVIEW_LIMIT}
          placeholder={channel === 'qianwen' ? QIANWEN_DEFAULT_DESIGN_PREVIEW : DEFAULT_VOICE_DESIGN_CONFIG.previewText}
          onPointerDown={(e) => e.stopPropagation()}
          onChange={(e) => updateConfig({ previewText: e.target.value })}
        />
        <div className={`audio-text-meta${previewInvalid ? ' over-limit' : ''}`} aria-live="polite">
          {channel === 'qianwen'
            ? `${config.previewText.length} / ${QIANWEN_DESIGN_PREVIEW_MAX} 字 · 须 15–200 字（创建免费，合成时计费）`
            : `${config.previewText.length} / ${VOICE_DESIGN_PREVIEW_LIMIT} 字 · 试听按 2 元/万字计费`}
        </div>
        <label
          className="opt-label voice-design-field-label"
          htmlFor={`voice-design-id-${shape.id}`}
        >
          {channel === 'qianwen' ? '音色前缀 prefix（可选）' : '自定义 Voice ID（可选）'}
        </label>
        <input
          className="gen-input voice-design-id-input"
          id={`voice-design-id-${shape.id}`}
          aria-label={channel === 'qianwen' ? '音色前缀（可选）' : '自定义 Voice ID（可选）'}
          spellCheck={false}
          value={config.voiceId}
          placeholder={channel === 'qianwen' ? '1–10 位字母数字，留空自动生成' : '留空由服务端生成'}
          onPointerDown={(e) => e.stopPropagation()}
          onChange={(e) => updateConfig({ voiceId: e.target.value })}
        />
        {prefixInvalid && (
          <div className="gen-capability-note error" role="alert">前缀须为 1–10 位字母或数字，不能含中文、空格或下划线</div>
        )}
        {channel === 'qianwen' && (
          <div className="tts-options speech-field-row" style={{ marginTop: 6 }}>
            <label className="opt-label">预览语种提示</label>
            <AppSelect
              className="gen-select small"
              aria-label="千问预览语种提示"
              value={config.qianwenLanguageHint ?? ''}
              onPointerDown={(e) => e.stopPropagation()}
              onChange={(e) => updateConfig({ qianwenLanguageHint: e.target.value })}
            >
              <option value="">自动（按试听文本）</option>
              <option value="zh">中文（zh）</option>
              <option value="en">英文（en）</option>
            </AppSelect>
          </div>
        )}
      </div>

      <NodePrimaryButton
        className="btn-generate"
        disabled={busy || !canGenerate}
        onPointerDown={(e) => stopEventPropagation(e)}
        onClick={(e) => {
          e.stopPropagation()
          void generate()
        }}
      >
        {busy ? '设计中…' : '设计音色'}
      </NodePrimaryButton>

      {voiceId && (
        <div className="tts-section voice-id-card">
          <NodeSectionTitle>音色 ID</NodeSectionTitle>
          <div className="voice-id-row">
            <code className="voice-id-value" title={voiceId}>
              {voiceId}
            </code>
            <button
              className="btn-ghost small"
              title="复制音色 ID"
              onPointerDown={(e) => stopEventPropagation(e)}
              onClick={(e) => {
                e.stopPropagation()
                void navigator.clipboard.writeText(voiceId).then(() => toast('已复制音色 ID'))
              }}
            >
              复制
            </button>
          </div>
          <div className="gen-capability-note">
            {channel === 'qianwen'
              ? `已通过 out-json 输出给下游语音合成节点；请连接千问「音色档案」输入，并将合成模型选为 ${config.modelId}、使用同一千问连接。`
              : '已通过 out-json 输出给下游语音合成节点；连接「音色档案」输入即可直接使用。'}
          </div>
        </div>
      )}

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
              <span className="audio-player-meta">试听音频 · {config.previewText.length} 字</span>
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
              markUndoPoint(editor, 'voice-design-select-result')
            }}
            onDelete={(item) => {
              const nodeResult = removeMediaResultFromShape(shape, item)
              if (!nodeResult) return
              editor.updateShape({
                id: shape.id,
                type: 'node-card',
                meta: { ...(shape.meta ?? {}), nodeResult }
              })
              markUndoPoint(editor, 'voice-design-delete-result')
            }}
            onClear={() => {
              const nodeResult = clearSelectedMediaHistory(shape)
              if (!nodeResult) return
              editor.updateShape({
                id: shape.id,
                type: 'node-card',
                meta: { ...(shape.meta ?? {}), nodeResult }
              })
              markUndoPoint(editor, 'voice-design-clear-history')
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
    </div>
  )
}
