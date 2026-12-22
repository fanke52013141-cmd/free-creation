// 语音转字幕节点 Body 与右侧设置面板（asr-subtitle@1）。
// 支持「本地离线 SenseVoice」与「线上火山极速版」双模式切换；
// 视觉精修基于 Stitch Studio Flow 规范，严格遵守 NODE_UI_STANDARD §6 隐藏滚动条与 §22 指针归属。
import { useEffect, useState } from 'react'
import { useEditor } from 'tldraw'
import type { AsrLocalStatus } from '@shared/contracts'
import { isReadyVolcFlashAsr } from '@shared/volc-asr-provider'
import {
  parseAsrSubtitleConfig,
  type AsrSubtitleNodeConfig
} from '@shared/engine/executors/asrSubtitle'
import type { VoiceSubtitlePayload } from '@shared/subtitle-segmenter'
import { NodePrimaryButton } from '../../../canvas/NodePresentation'
import { markUndoPoint } from '../../../canvas/history'
import { AppSelect } from '../../../components/AppSelect'
import { Icon } from '../../../components/Icon'
import { NumberStepper } from '../../../components/NumberStepper'
import { runNodeManually } from '../../../engine/executor'
import { useAppStore } from '../../../stores/app'
import { useGatewayStore } from '../../../stores/gateway'
import { toast } from '../../../stores/toast'
import { guiWorkflowInputOptions } from '../../../stores/workflowInput'
import { parseNodeExtra } from '../../nodeValues'
import type { NodeBodyProps, NodeSettingsProps } from '../../registry'
import './asr-subtitle.css'

const LANGUAGE_OPTIONS = [
  { value: 'auto', label: '自动识别' },
  { value: 'zh', label: '中文' },
  { value: 'en', label: '英文' },
  { value: 'yue', label: '粤语' },
  { value: 'ja', label: '日语' },
  { value: 'ko', label: '韩语' }
] as const

function formatShortTime(ms: number): string {
  const sec = Math.max(0, ms) / 1000
  const m = Math.floor(sec / 60)
  const s = (sec % 60).toFixed(1).padStart(4, '0')
  return `${String(m).padStart(2, '0')}:${s}`
}

function readRecognizedSubtitle(meta: unknown): VoiceSubtitlePayload | null {
  if (!meta || typeof meta !== 'object') return null
  const extra = parseNodeExtra((meta as { nodeExtra?: unknown }).nodeExtra)
  const sub = extra['out-subtitle']
  if (!sub || typeof sub !== 'object') return null
  const candidate = sub as Partial<VoiceSubtitlePayload>
  if (!Array.isArray(candidate.sentences)) return null
  return candidate as VoiceSubtitlePayload
}

export function AsrSubtitleBody({ shape }: NodeBodyProps): React.JSX.Element {
  const editor = useEditor()
  return <AsrSubtitleSettings shape={shape} editor={editor} inline />
}

export function AsrSubtitleSettings({
  shape,
  editor,
  inline = false
}: Pick<NodeSettingsProps, 'shape' | 'editor'> & { inline?: boolean }): React.JSX.Element {
  const config = parseAsrSubtitleConfig(shape.props.config)
  const project = useAppStore((s) => s.currentProject)
  const providers = useGatewayStore((s) => s.providers)
  const [localStatus, setLocalStatus] = useState<AsrLocalStatus | null>(null)
  const [downloading, setDownloading] = useState(false)

  const subtitle = readRecognizedSubtitle(shape.meta)
  const running = shape.props.exec === 'running'

  useEffect(() => {
    if (config.backend !== 'local') return
    let active = true
    void window.api
      ?.asrStatus?.()
      .then((res) => {
        if (active && res.ok) setLocalStatus(res.data)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [config.backend])

  const commitConfig = (patch: Partial<AsrSubtitleNodeConfig>): void => {
    const next: AsrSubtitleNodeConfig = { ...config, ...patch }
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { config: JSON.stringify(next) }
    })
    markUndoPoint(editor, 'asr-subtitle-config')
  }

  const handleDownloadModel = async (): Promise<void> => {
    if (downloading) return
    setDownloading(true)
    try {
      const res = await window.api?.asrDownloadModel?.()
      if (!res?.ok) {
        toast(`下载失败：${res?.error.message || '未知错误'}`)
        return
      }
      setLocalStatus(res.data)
      toast(res.data.available ? '本地 SenseVoice 模型已就绪' : res.data.message)
    } finally {
      setDownloading(false)
    }
  }

  const handleRun = (): void => {
    if (!project) return toast('请先打开项目')
    void runNodeManually(
      editor,
      project.id,
      providers,
      shape.id,
      undefined,
      undefined,
      undefined,
      guiWorkflowInputOptions
    )
  }

  const volcProviders = providers.filter(isReadyVolcFlashAsr)
  const selectedAsrReady = config.providerId
    ? volcProviders.some((provider) => provider.id === config.providerId)
    : volcProviders.length > 0
  const visibleSentences = inline ? subtitle?.sentences.slice(0, 6) : subtitle?.sentences

  return (
    <section className="node-settings asr-node-panel">
      <div className="asr-field-col">
        <div className="asr-section-head">
          <span className="asr-field-label">识别引擎</span>
          {config.backend === 'local' && localStatus && (
            <span
              className={`asr-status-pill ${localStatus.available ? 'is-ready' : 'is-warn'}`}
            >
              <span className="asr-status-dot" />
              {localStatus.available ? '离线已就绪' : '待准备'}
            </span>
          )}
          {config.backend === 'volc-flash' && (
            <span
              className={`asr-status-pill ${selectedAsrReady ? 'is-ready' : 'is-warn'}`}
            >
              <span className="asr-status-dot" />
              {selectedAsrReady ? '云端就绪' : '未配置识别连接'}
            </span>
          )}
        </div>
        <div className="asr-segmented" role="group" aria-label="选择语音识别引擎" data-node-pointer="control">
          <button
            type="button"
            className={config.backend === 'local' ? 'is-active' : ''}
            onClick={() => commitConfig({ backend: 'local' })}
          >
            本地 SenseVoice
          </button>
          <button
            type="button"
            className={config.backend === 'volc-flash' ? 'is-active' : ''}
            onClick={() => commitConfig({ backend: 'volc-flash' })}
          >
            火山极速版
          </button>
        </div>
      </div>

      {config.backend === 'volc-flash' && volcProviders.length > 0 && (
        <div className="asr-field-col">
          <span className="asr-field-label">火山供应商</span>
          <div data-node-pointer="control">
            <AppSelect
              value={config.providerId ?? ''}
              onChange={(e) => commitConfig({ providerId: e.target.value || undefined })}
              aria-label="选择火山引擎供应商"
            >
              <option value="">自动匹配已启用火山供应商</option>
              {volcProviders.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </AppSelect>
          </div>
        </div>
      )}

      {config.backend === 'volc-flash' && volcProviders.length === 0 && (
        <div className="asr-notice-card">
          <span>未检测到可用的 OpenSpeech 识别连接。请在模型设置中配置，或切换为「本地 SenseVoice」。</span>
        </div>
      )}

      {config.backend === 'local' && localStatus && !localStatus.available && (
        <div className="asr-notice-card">
          <span>{localStatus.message}</span>
          {localStatus.addonAvailable && !localStatus.modelAvailable && (
            <button
              type="button"
              className="btn-ghost small"
              data-node-pointer="control"
              disabled={downloading}
              onClick={() => void handleDownloadModel()}
            >
              {downloading ? '下载模型中…' : '下载本地模型 (~230MB)'}
            </button>
          )}
        </div>
      )}

      <div className="asr-grid-2">
        <div className="asr-field-col">
          <span className="asr-field-label">语言</span>
          <div data-node-pointer="control">
            <AppSelect
              value={config.language}
              onChange={(e) =>
                commitConfig({ language: e.target.value as AsrSubtitleNodeConfig['language'] })
              }
              aria-label="选择识别语言"
            >
              {LANGUAGE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </AppSelect>
          </div>
        </div>

        <div className="asr-field-col">
          <span className="asr-field-label">单句字数</span>
          <div data-node-pointer="control">
            <NumberStepper
              value={String(config.maxCharsPerLine)}
              min={6}
              max={40}
              step={1}
              onChange={(val) => {
                const num = Number(val)
                if (Number.isFinite(num)) commitConfig({ maxCharsPerLine: Math.round(num) })
              }}
              ariaLabel="单句最大字数"
            />
          </div>
        </div>
      </div>

      {!inline && (
        <div className="asr-field-col">
          <span className="asr-field-label">单句最大时长（毫秒）</span>
          <div data-node-pointer="control">
            <NumberStepper
              value={String(config.maxDurationMs)}
              min={1000}
              max={15000}
              step={250}
              onChange={(val) => {
                const num = Number(val)
                if (Number.isFinite(num)) commitConfig({ maxDurationMs: Math.round(num) })
              }}
              ariaLabel="单句最大时长"
            />
          </div>
        </div>
      )}

      {subtitle && subtitle.sentences.length > 0 && visibleSentences && (
        <div className="asr-result-card scrollbar-hidden" data-node-selectable-text="true">
          <div className="asr-result-head">
            <span>已识别 {subtitle.sentences.length} 句字幕</span>
            <span>{subtitle.text.length} 字</span>
          </div>
          <div className="asr-result-lines">
            {visibleSentences.map((s, idx) => (
              <div key={`${s.start_time}-${idx}`} className="asr-result-line">
                <span className="asr-result-time">{formatShortTime(s.start_time)}</span>
                <span>{s.text}</span>
              </div>
            ))}
            {inline && subtitle.sentences.length > 6 && (
              <div className="asr-result-more">
                …还有 {subtitle.sentences.length - 6} 句（选中节点在右侧查看全文）
              </div>
            )}
          </div>
        </div>
      )}

      {inline && (
        <NodePrimaryButton disabled={running} onClick={handleRun}>
          <Icon name="asr-subtitle" size={15} />
          {running ? '识别中…' : '识别字幕'}
        </NodePrimaryButton>
      )}
    </section>
  )
}
