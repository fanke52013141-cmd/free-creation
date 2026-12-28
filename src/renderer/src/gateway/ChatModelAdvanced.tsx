import {
  ReasoningEffortSchema, type ChatModelSettings
} from '@free-creation/model-contracts'
import { AppSelect } from '../components/AppSelect'

const chatCheckLabels = { off: '关闭', low: '低', medium: '中', high: '高', xhigh: '极高' }

export function ChatModelAdvanced({
  value, disabled, onChange, children
}: {
  value: ChatModelSettings
  disabled: boolean
  onChange: (value: ChatModelSettings) => void
  children?: React.ReactNode
}): React.JSX.Element {
  const { imageInput, audioInput, streaming, controls: advanced } = value
  const setAdvanced = (controls: ChatModelSettings['controls']): void => onChange({ ...value, controls })
  const setImageInput = (imageInput: boolean): void => onChange({ ...value, imageInput })
  const setAudioInput = (audioInput: boolean): void => onChange({ ...value, audioInput })
  const setStreaming = (streaming: boolean): void => onChange({ ...value, streaming })
  return (
    <details className="gw-model-advanced">
      <summary>高级</summary>
      <div className="gw-model-advanced-checks">
        <label className="gw-check"><input type="checkbox" disabled={disabled} checked={imageInput} onChange={e => setImageInput(e.target.checked)} />支持图片输入（识图）</label>
        <label className="gw-check"><input type="checkbox" disabled={disabled} checked={audioInput} onChange={e => setAudioInput(e.target.checked)} />支持音频输入（听音）</label>
        <label className="gw-check"><input type="checkbox" disabled={disabled} checked={advanced.toolCalling !== false} onChange={e => setAdvanced({ ...advanced, toolCalling: e.target.checked })} />允许工具调用</label>
        <label className="gw-check"><input type="checkbox" disabled={disabled} checked={streaming} onChange={e => setStreaming(e.target.checked)} />流式输出</label>
        <label className="gw-check"><input type="checkbox" disabled={disabled} checked={advanced.structuredOutput === true} onChange={e => setAdvanced({ ...advanced, structuredOutput: e.target.checked })} />结构化输出（JSON）</label>
      </div>
      <p className="gw-probe-hint">启用图片输入后，对话可直接发送图片，图片检测可选。音频输入适用于媒体审核，JSON 用于结构化任务。</p>
      <fieldset disabled={disabled}>
        <legend>支持的思考档位</legend>
        {ReasoningEffortSchema.options.map(effort => <label className="gw-check" key={effort}>
          <input type="checkbox" checked={advanced.reasoningEfforts.includes(effort)} onChange={event => {
            const reasoningEfforts = event.target.checked
              ? [...advanced.reasoningEfforts, effort]
              : advanced.reasoningEfforts.filter(item => item !== effort)
            setAdvanced({ ...advanced, reasoningEfforts,
              defaultReasoning: advanced.defaultReasoning === effort && !event.target.checked
                ? undefined : advanced.defaultReasoning })
          }} />{chatCheckLabels[effort]}
        </label>)}
      </fieldset>
      <label><span>默认思考深度</span>
        <AppSelect className="gw-input" disabled={disabled} value={advanced.defaultReasoning ?? ''} onChange={e =>
          setAdvanced({ ...advanced, defaultReasoning: ReasoningEffortSchema.safeParse(e.target.value).data })}>
          <option value="">供应商默认</option>
          {advanced.reasoningEfforts.map(effort => <option key={effort} value={effort}>{chatCheckLabels[effort]}</option>)}
        </AppSelect>
      </label>
      <p className="gw-probe-hint">默认思考档位通过验证后生效，未通过时使用供应商默认。</p>
      <div className="gw-model-advanced-limits">
      {([['contextWindow', '上下文上限', [32, 64, 128, 256]], ['maxOutputTokens', '最大输出 Token', [8, 16, 32, 64]]] as const).map(([key, label, presets]) =>
        <div key={key} className="gw-model-advanced-limit">
          <label><span>{label}</span>
            <input className="gw-input" type="number" min={1} max={100000000} placeholder="供应商默认"
              value={advanced[key] ?? ''} disabled={disabled}
              onChange={e => setAdvanced({ ...advanced, [key]: e.target.value ? e.target.valueAsNumber : undefined })} />
          </label>
          <div className="gw-model-advanced-checks">
            {presets.map(size => <button type="button" key={size} className="gw-verify-tool-button"
              disabled={disabled} aria-label={`${label} ${size}K`} aria-pressed={advanced[key] === size * 1024}
              onClick={() => setAdvanced({ ...advanced, [key]: size * 1024 })}>{size}K</button>)}
          </div>
        </div>)}
      </div>
      {children}
    </details>
  )
}
