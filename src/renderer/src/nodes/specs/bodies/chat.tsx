import { NodeIdentity, NodePrimaryButton } from '../../../canvas/NodePresentation'
import { useMemo } from 'react'
import { stopEventPropagation } from 'tldraw'
import { CHAT_FEATURE_KEY, featureKeyOf } from '@shared/engine/models'
import {
  activeChatConversation,
  canPinChatReply,
  parseChat,
  serializeChat,
  type ChatData
} from '../../chatData'
import { NumberStepper } from '../../../components/NumberStepper'
import { InlineNoModelHint, TextModelSelect, useTextModelState } from './shared'
import { Icon } from '../../../components/Icon'
import type { NodeBodyProps, NodeSettingsProps } from '../../registry'
import type { NodeCardShape } from '../../../canvas/NodeCardShape'
import { useNodePanelStore } from '../../../stores/nodePanel'
import { ChatSkillAgentSettings } from './SkillAgentSettings'
import { usePanelAutosave } from '../../../canvas/panel-autosave'
import './chat-settings.css'

export function ChatBody({ shape }: NodeBodyProps): React.JSX.Element {
  const data = useMemo(() => parseChat(shape.props.text), [shape.props.text])
  const active = activeChatConversation(data)
  const latest = active.messages.slice().reverse().find(canPinChatReply)
  const preview = latest?.content || data.delivery?.content
  return (
    <div className="chat-body-compact">
      {preview ? (
        <div className="chat-reply-preview">
          <div>
            <span>{latest ? '最近回复' : '下游输出'}</span>
            {data.delivery && (
              <span title={'下游输出版本 ' + data.delivery.versionId}>
                {latest && latest.deliveryVersion !== data.delivery.versionId
                  ? '已固定其他回复'
                  : '已固定输出'}
              </span>
            )}
          </div>
          <p>{preview.slice(0, 280)}</p>
        </div>
      ) : (
        <NodeIdentity />
      )}
      <NodePrimaryButton
        type="button"
        className="chat-open-button"
        aria-label="打开对话"
        onPointerDown={stopEventPropagation}
        onClick={(event) => {
          event.stopPropagation()
          useNodePanelStore.getState().open('chat', shape.id, 'settings')
        }}
      >
        打开对话
      </NodePrimaryButton>
    </div>
  )
}

/** 与完整工作台共用模型绑定及能力选择；不建立第二份配置。 */
export function ChatSettings({ shape, editor }: NodeSettingsProps): React.JSX.Element {
  const data = parseChat(shape.props.text)
  const featureKey = featureKeyOf(data, CHAT_FEATURE_KEY)
  const model = useTextModelState(data.modelKey, featureKey)
  const save = (patch: Partial<ChatData>): void => {
    const current = editor.getShape<NodeCardShape>(shape.id)
    if (!current || current.props.nodeType !== 'chat') return
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { text: serializeChat({ ...parseChat(current.props.text), ...patch }) }
    })
  }
  const systemField = usePanelAutosave(data.system, (value) => save({ system: value }))
  return (
    <section className="node-settings chat-node-settings">
      <label className="settings-field" htmlFor={`chat-system-${shape.id}`}>
        系统提示词
        <textarea
          id={`chat-system-${shape.id}`}
          className="node-textarea"
          value={systemField.value}
          rows={3}
          placeholder="人设、输出格式或创作要求…"
          onChange={systemField.onChange}
          onBlur={systemField.onBlur}
          onCompositionStart={systemField.onCompositionStart}
          onCompositionEnd={systemField.onCompositionEnd}
        />
      </label>
      <div className="settings-row chat-settings-model">
        <span className="opt-label">文本模型</span>
        <TextModelSelect
          ariaLabel="文本模型"
          value={data.modelKey}
          featureKey={featureKey}
          onChange={(modelKey) => save({ modelKey })}
        />
      </div>
      {!model.loading && model.reason && <InlineNoModelHint text={model.reason} />}
      <p className="contract-settings-hint">
        本节点的上游文本经 <code>in-text</code> 按轮引用。<code>out-text</code> 与{' '}
        <code>out-markdown</code>
        {data.delivery
          ? ' 已固定输出版本 ' + data.delivery.versionId.slice(0, 8) + '。'
          : ' 默认输出当前会话最新完成的回复。'}
      </p>
      <ChatSkillAgentSettings shape={shape} editor={editor} />
      <details className="chat-node-parameters">
        <summary>
          高级参数
          <Icon name="chevron-down" size={14} />
        </summary>
        <div className="settings-row chat-number-settings">
          <span className="opt-label">温度</span>
          <NumberStepper
            ariaLabel="温度"
            min={0}
            max={2}
            step={0.05}
            value={String(data.temperature)}
            onChange={(next) => {
              const value = Number(next)
              if (Number.isFinite(value)) save({ temperature: value })
            }}
          />
          <span className="opt-label">最大输出</span>
          <NumberStepper
            ariaLabel="最大输出"
            min={256}
            max={32768}
            step={256}
            value={String(data.maxTokens)}
            onChange={(next) => {
              const value = Number(next)
              // 清空输入时保留旧值，不把空串折算成 0 个 token。
              if (next.trim() && Number.isFinite(value)) save({ maxTokens: value })
            }}
          />
        </div>
      </details>
    </section>
  )
}
