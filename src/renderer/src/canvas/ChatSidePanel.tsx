import { ReasoningEffortSchema } from '@free-creation/model-contracts'
// 对话始终在场，设置并排显示；模型仅由注册执行器调用。
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Editor, TLShapeId } from 'tldraw'
import { isReasoningModelId } from '@shared/model-reasoning'
import { AppSelect } from '../components/AppSelect'
import { Icon } from '../components/Icon'
import { RangeInput } from '../components/RangeInput'
import { InlineNoModelHint, TextModelSelect } from '../nodes/specs/bodies/shared'
import { useChatFloatingStore } from '../stores/chatFloating'
import { usePanelAutosave } from './panel-autosave'
import {
  ChatComposer,
  ChatDeliveryBar,
  ChatMessageActions,
  ChatMessageDetails
} from './ChatComposer'
import { useChatWorkbench } from './use-chat-workbench'
import { ChatImageGallery } from './ChatImageGallery'
import { ChatImagePreview } from './ChatImagePreview'
import {
  confirmChatEdit,
  keepChatTabInside,
  useChatImagePreview,
  useChatEditFocus,
  useChatThreadScroll
} from './chat-ui-interactions'
import { GenerationLoadingOverlay } from './GenerationLoadingOverlay'
import { MarkdownMessage, ReasoningBlock } from './chat-message-view'
import userAvatar from '../assets/chat-user-avatar.jpg'
import aiAvatar from '../assets/chat-ai-avatar.jpg'
import './chat-dialog.css'

interface ChatSidePanelProps {
  editor: Editor
  shapeId: TLShapeId
  onClose: () => void
}

export function ChatSidePanel({ editor, shapeId, onClose }: ChatSidePanelProps): React.JSX.Element {
  const chat = useChatWorkbench(editor, shapeId)
  const {
    project,
    data,
    model,
    featureKey,
    activeConversation,
    conversations,
    messages,
    inputRef,
    imageSkill,
    imageOptions,
    running,
    importingAttachments,
    editingIndex,
    cancelEdit,
    editingText,
    setEditingText,
    switchSession,
    save
  } = chat
  const systemField = usePanelAutosave(data.system, (system) => save({ system }))
  const [fullscreen, setFullscreen] = useState(false)
  const { preview, openPreview, closePreview } = useChatImagePreview()
  const { scrollRef, onScroll } = useChatThreadScroll(activeConversation.id, messages, running)
  const editInputRef = useChatEditFocus(activeConversation.id, editingIndex)
  const [settingsPreference, setSettingsPreference] = useState<'automatic' | 'open' | 'closed'>(
    'automatic'
  )
  const dialogRef = useRef<HTMLDivElement>(null)
  const settingsToggleRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  const showSettings =
    settingsPreference === 'open' ||
    (settingsPreference === 'automatic' &&
      !model.loading &&
      !model.option &&
      !messages.some((message) => message.images?.length))
  const dialogStateRef = useRef({ showSettings, onClose, preview, fullscreen, closePreview })
  const reasoningEfforts = model.option?.model.reasoningEfforts ??
    (model.option && isReasoningModelId(model.option.model.id) ? ['high'] as const : [])
  const reasoningLabel = { off: '关闭', low: '低', medium: '中', high: '高', xhigh: '极高' }


  useEffect(() => {
    dialogStateRef.current = { showSettings, onClose, preview, fullscreen, closePreview }
  }, [showSettings, onClose, preview, fullscreen, closePreview])

  // 全屏 = 真·系统全屏：Windows 会随之隐藏右上角原生窗口按钮，
  // 弹窗自带的「退出全屏」成为右上角唯一入口。卸载（关闭对话）时恢复窗口化。
  useEffect(() => {
    void window.api?.windowChrome?.setFullscreen(fullscreen)
  }, [fullscreen])

  useEffect(() => {
    const off = window.api?.windowChrome?.onFullscreenChange((full) => setFullscreen(full))
    return () => {
      off?.()
      void window.api?.windowChrome?.setFullscreen(false)
    }
  }, [])

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previousOverflow
    }
  }, [])

  // A proper modal owns focus while shown and returns it to the canvas control on close.
  // State is read through a ref so opening settings/confirmation does not tear down and
  // recreate the modal lifecycle (which would incorrectly return focus to the canvas).
  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    const frame = window.setTimeout(() => {
      if (!editInputRef.current) inputRef.current?.focus()
    }, 0)
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        document.querySelector('.modal-shell') ||
        (event.target instanceof Node &&
          event.target !== document.body &&
          !dialogRef.current?.contains(event.target))
      )
        return
      const current = dialogStateRef.current
      if (event.key === 'Escape') {
        event.preventDefault()
        if (current.preview) current.closePreview()
        else if (current.showSettings) {
          setSettingsPreference('closed')
          settingsToggleRef.current?.focus({ preventScroll: true })
        } else if (current.fullscreen) setFullscreen(false)
        else current.onClose()
        return
      }
      if (event.key !== 'Tab' || current.preview || !dialogRef.current) return
      keepChatTabInside(event, dialogRef.current)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.clearTimeout(frame)
      window.removeEventListener('keydown', onKeyDown)
      previousFocusRef.current?.focus()
      previousFocusRef.current = null
    }
  }, [shapeId, inputRef, editInputRef])

  const saveEdit = async (): Promise<void> => {
    if (editingIndex === null || !editingText.trim()) return
    if (await confirmChatEdit(messages.length - editingIndex - 1))
      await chat.applyEdit(editingIndex, editingText)
  }
  const settings = showSettings ? (
    <section className="chat-dialog-settings" aria-label="对话设置">
      <div className="chat-settings-title">
        <h2>对话设置</h2>
        <button
          type="button"
          className="chat-dialog-icon-btn"
          aria-label="收起设置"
          onClick={() => {
            setSettingsPreference('closed')
            chat.focusComposer()
          }}
        >
          <Icon name="close" size={15} />
        </button>
      </div>
      <label className="chat-dialog-system-prompt">
        系统提示词
        <textarea
          value={systemField.value}
          rows={3}
          disabled={running}
          placeholder="人设、输出格式或创作要求…"
          onChange={systemField.onChange}
          onBlur={systemField.onBlur}
          onCompositionStart={systemField.onCompositionStart}
          onCompositionEnd={systemField.onCompositionEnd}
        />
      </label>
      <div className="chat-dialog-text-model">
        <span>文本模型</span>
        <TextModelSelect
          modal
          ariaLabel="文本模型"
          value={data.modelKey}
          featureKey={featureKey}
          disabled={running}
          onChange={(modelKey) => save({ modelKey })}
        />
        {!model.loading && model.reason && <InlineNoModelHint text={model.reason} />}
      </div>
      <p className="chat-output-policy">
        下游输出 ·{' '}
        {data.delivery
          ? '固定版本 ' + data.delivery.versionId.slice(0, 8)
          : '当前会话最新完成的回复'}
      </p>
      <fieldset className="chat-dialog-image-settings" disabled={running}>
        <legend>生图技能</legend>
        <label className="chat-dialog-toggle">
          <input
            type="checkbox"
            checked={imageSkill.enabled}
            onChange={(event) => {
              if (!event.target.checked) chat.setSendMode('chat')
              save({ imageSkill: { ...imageSkill, enabled: event.target.checked } })
            }}
          />
          允许对话生成图片
        </label>
        {imageSkill.enabled && (
          <AppSelect
            modal
            aria-label="生图模型"
            value={imageSkill.modelKey}
            onChange={(event) => chat.selectImageModel(event.target.value)}
          >
            <option value="">使用生图功能默认模型</option>
            {imageOptions.map((option) => (
              <option key={option.key} value={option.key}>
                {option.label}{option.model.imageInput === true ? ' · 支持识图' : ''}
              </option>
            ))}
          </AppSelect>
        )}
      </fieldset>
      <details className="chat-model-parameters">
        <summary>
          高级参数
          <Icon name="chevron-down" size={14} />
        </summary>
        {reasoningEfforts.length > 0 && (
          <label>
            <span className="chat-dialog-parameter-name">思考深度</span>
            <AppSelect disabled={running} value={reasoningEfforts.some(item => item === data.reasoningEffort)
              ? data.reasoningEffort : 'default'} onChange={event => {
              const effort = ReasoningEffortSchema.safeParse(event.target.value).data
              save({ reasoningEffort: effort ?? 'default' })
            }}>
              <option value="default">模型默认</option>
              {reasoningEfforts.map(effort => <option key={effort} value={effort}>{reasoningLabel[effort]}</option>)}
            </AppSelect>
          </label>
        )}
        <label>
          <span className="chat-dialog-parameter-name">
            温度 <output>{data.temperature.toFixed(2)}</output>
          </span>
          <RangeInput
            min={0}
            max={2}
            step={0.05}
            value={data.temperature}
            disabled={running}
            onChange={(event) => save({ temperature: Number(event.target.value) })}
          />
        </label>
        <label>
          <span className="chat-dialog-parameter-name">
            最大输出 <output>{data.maxTokens}</output>
          </span>
          <RangeInput
            min={256}
            max={32768}
            step={256}
            value={data.maxTokens}
            disabled={running}
            onChange={(event) => save({ maxTokens: Number(event.target.value) })}
          />
        </label>
      </details>
    </section>
  ) : null

  return createPortal(
    <div
      className="chat-dialog-overlay"
      onPointerDown={(event) => {
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}
    >
      <div
        className={`chat-dialog${showSettings ? ' with-settings' : ''}${fullscreen ? ' is-fullscreen' : ''}`}
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="chat-dialog-title"
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="chat-dialog-header" inert={!!preview}>
          <div className="chat-dialog-session-picker">
            <AppSelect
              modal
              aria-label="历史对话"
              disabled={running || importingAttachments}
              value={activeConversation.id}
              onChange={(event) => {
                switchSession(event.target.value)
              }}
            >
              {conversations.map((conversation) => (
                <option value={conversation.id} key={conversation.id}>
                  {conversation.title}
                </option>
              ))}
            </AppSelect>
            <button
              type="button"
              className="chat-dialog-new"
              aria-label="新建对话"
              disabled={running || importingAttachments}
              onClick={() => {
                switchSession()
              }}
            >
              <Icon name="add" size={16} />
            </button>
          </div>
          <div className="chat-dialog-heading">
            <span id="chat-dialog-title">AI 对话</span>
          </div>
          <div className="chat-dialog-actions">
            <button
              type="button"
              aria-label="转为悬浮对话窗"
              title="转为悬浮对话窗"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation()
                // 先收起模态工作台再打开悬浮窗：悬浮窗只在工作台打开时让位，反向不冲突。
                onClose()
                useChatFloatingStore.getState().open(shapeId)
              }}
            >
              <Icon name="popout" size={16} />
            </button>
            <button
              type="button"
              aria-label={fullscreen ? '退出全屏' : '全屏显示'}
              aria-pressed={fullscreen}
              onClick={() => setFullscreen((current) => !current)}
            >
              <Icon name={fullscreen ? 'fullscreen-exit' : 'fullscreen'} size={16} />
            </button>
            <button
              type="button"
              aria-label="对话设置"
              ref={settingsToggleRef}
              aria-pressed={showSettings}
              onClick={() => setSettingsPreference(showSettings ? 'closed' : 'open')}
            >
              <Icon name="settings" size={16} />
            </button>
            <button
              type="button"
              aria-label="关闭对话"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation()
                onClose()
              }}
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        </header>
        <div className="chat-dialog-workspace" inert={!!preview}>
          <div className="chat-dialog-thread">
            <ChatDeliveryBar chat={chat} />
            {activeConversation.summary && (
              <div className="chat-dialog-summary">
                <Icon name="history" size={13} /> 已压缩较早历史；改写任意消息将重建上下文。
              </div>
            )}
            <main
              className="chat-dialog-messages"
              ref={scrollRef}
              onScroll={onScroll}
              aria-live="polite"
              aria-atomic="false"
            >
              {messages.map((message, index) => {
                const isStreaming =
                  running && message.role === 'assistant' && index === messages.length - 1
                return (
                  <article
                    className={`chat-dialog-message ${message.role}${isStreaming && message.content ? ' is-streaming' : ''}`}
                    aria-label={
                      message.role === 'user'
                        ? '用户消息'
                        : message.role === 'assistant'
                          ? '助手消息'
                          : '系统消息'
                    }
                    key={activeConversation.id + ':' + index}
                  >
                    <div className="chat-dialog-message-meta">
                      <img
                        className="chat-dialog-avatar"
                        src={message.role === 'user' ? userAvatar : aiAvatar}
                        alt=""
                        aria-hidden="true"
                      />
                    </div>
                    <div className="chat-dialog-bubble">
                      {editingIndex === index ? (
                        <>
                          <textarea
                            aria-label="修改消息"
                            ref={editInputRef}
                            value={editingText}
                            rows={4}
                            onChange={(event) => setEditingText(event.target.value)}
                          />
                          <div className="chat-dialog-edit-actions">
                            <button type="button" onClick={cancelEdit}>
                              取消
                            </button>
                            <button
                              type="button"
                              onClick={() => void saveEdit()}
                              disabled={!editingText.trim()}
                            >
                              保存
                            </button>
                          </div>
                        </>
                      ) : (
                        <>
                          {message.role === 'assistant' &&
                            (message.reasoning ||
                              (running && index === messages.length - 1 && !message.content)) && (
                              <ReasoningBlock
                                content={message.reasoning ?? ''}
                                live={running && index === messages.length - 1 && !message.content}
                              />
                            )}
                          {message.role === 'user' && Boolean(message.images?.length) && project && (
                            <ChatImageGallery compact
                              images={message.images!}
                              projectId={project.id}
                              onPreview={openPreview}
                            />
                          )}
                          <ChatMessageDetails message={message} live={isStreaming} />
                          <MarkdownMessage content={message.content} />
                          {message.role !== 'user' && Boolean(message.images?.length) && project && (
                            <ChatImageGallery
                              images={message.images!}
                              projectId={project.id}
                              onPreview={openPreview}
                            />
                          )}
                          {isStreaming && (
                            <GenerationLoadingOverlay
                              title={
                                messages.at(-2)?.intent === 'image' ? '图片生成中' : 'AI 回复中'
                              }
                            />
                          )}
                        </>
                      )}
                    </div>
                    {/* 所有消息操作位于正文下方。 */}
                    {message.role !== 'system' && editingIndex !== index && !isStreaming && (
                      <ChatMessageActions chat={chat} index={index} />
                    )}
                  </article>
                )
              })}
              {running && messages.at(-1)?.role !== 'assistant' && (
                <article className="chat-dialog-message assistant" aria-label="正在生成">
                  <div className="chat-dialog-message-meta">
                    <img className="chat-dialog-avatar" src={aiAvatar} alt="" aria-hidden="true" />
                  </div>
                  <div className="chat-dialog-thinking">
                    <GenerationLoadingOverlay
                      title={messages.at(-1)?.intent === 'image' ? '图片生成中' : 'AI 回复中'}
                    />
                  </div>
                </article>
              )}
              {!messages.length && !running && (
                <div className="chat-dialog-empty">有什么可以帮你？</div>
              )}
            </main>
            <ChatComposer key={chat.activeConversation.id} chat={chat} />
          </div>
          {settings}
        </div>
        {preview && (
          <ChatImagePreview image={preview} projectId={project?.id} close={closePreview} />
        )}
      </div>
    </div>,
    document.body
  )
}
