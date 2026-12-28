// AI 对话节点的悬浮对话窗：非模态、可拖动，与画布并存。模型调用仍只通过 registered executor 进行。
// 会话、模型与附件都保存在节点 props.text：这里的模型切换、会话切换与沉浸式工作台、
// 右侧「设置」读写同一份数据，天然保持一致。
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type { Editor, TLShapeId } from 'tldraw'
import { useChatFloatingStore } from '../stores/chatFloating'
import { useNodePanelStore } from '../stores/nodePanel'
import { Icon, type IconName } from '../components/Icon'
import { ChatTurnFailure } from './ChatTurnFailure'
import { ChatImageGallery } from './ChatImageGallery'
import { ChatImagePreview } from './ChatImagePreview'
import {
  confirmChatEdit,
  useChatImagePreview,
  useChatEditFocus,
  useChatThreadScroll
} from './chat-ui-interactions'
import { GenerationLoadingOverlay } from './GenerationLoadingOverlay'
import { MarkdownMessage, ReasoningBlock } from './chat-message-view'
import {
  ChatComposer,
  ChatFailureNotice,
  ChatMessageActions,
  ChatMessageDetails
} from './ChatComposer'
import { useChatWorkbench } from './use-chat-workbench'
import aiAvatar from '../assets/chat-ai-avatar.jpg'
import './chat-floating.css'

interface ChatFloatingWindowProps {
  editor: Editor
  shapeId: TLShapeId
  slot: number
}

interface FloatingBounds {
  left: number
  top: number
  width: number
  height: number
}

type GestureKind = 'move' | 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

interface Gesture {
  kind: GestureKind
  pointerId: number
  startX: number
  startY: number
  /** 按下时窗口在视口中的实际位置与尺寸 */
  rect: FloatingBounds
  /** 位移超过阈值才算拖动，避免把一次点击误判成拖动 */
  active: boolean
}

const GESTURE_CURSORS: Record<GestureKind, string> = {
  move: 'grabbing',
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  nw: 'nwse-resize',
  se: 'nwse-resize'
}

const RESIZE_HANDLES: GestureKind[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']

interface ComposerSuggestion {
  key: 'summarize' | 'attach' | 'rewrite' | 'image'
  icon: IconName
  label: string
}

const VIEWPORT_MARGIN = 8
const MIN_WIDTH = 320
const MIN_HEIGHT = 320
const DRAG_THRESHOLD = 4

function clampBounds(bounds: FloatingBounds): FloatingBounds {
  const safeTop = document.querySelector('.canvas-topbar')?.getBoundingClientRect().bottom ?? 46
  const maxWidth = Math.max(MIN_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2)
  const maxHeight = Math.max(MIN_HEIGHT, window.innerHeight - safeTop - VIEWPORT_MARGIN)
  const width = Math.min(Math.max(bounds.width, MIN_WIDTH), maxWidth)
  const height = Math.min(Math.max(bounds.height, MIN_HEIGHT), maxHeight)
  return {
    width,
    height,
    left: Math.min(
      Math.max(bounds.left, VIEWPORT_MARGIN),
      window.innerWidth - width - VIEWPORT_MARGIN
    ),
    top: Math.min(
      Math.max(bounds.top, safeTop),
      Math.max(safeTop, window.innerHeight - height - VIEWPORT_MARGIN)
    )
  }
}

function resizeBounds(
  start: FloatingBounds,
  kind: GestureKind,
  dx: number,
  dy: number
): FloatingBounds {
  let { left, top, width, height } = start
  if (kind.includes('e')) width += dx
  if (kind.includes('s')) height += dy
  if (kind.includes('w')) {
    width -= dx
    left += dx
  }
  if (kind.includes('n')) {
    height -= dy
    top += dy
  }
  // 从左/上边往回拖到最小尺寸后，左/上边不再跟着指针走
  if (width < MIN_WIDTH) {
    if (kind.includes('w')) left -= MIN_WIDTH - width
    width = MIN_WIDTH
  }
  if (height < MIN_HEIGHT) {
    if (kind.includes('n')) top -= MIN_HEIGHT - height
    height = MIN_HEIGHT
  }
  return { left, top, width, height }
}
const MINUTE = 60_000
const HOUR = 60 * MINUTE

function formatConversationTime(timestamp: number): string {
  if (!timestamp) return ''
  const elapsed = Date.now() - timestamp
  if (elapsed < MINUTE) return '刚刚'
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} 分钟前`
  if (elapsed < 24 * HOUR) return `${Math.floor(elapsed / HOUR)} 小时前`
  if (elapsed < 48 * HOUR) return '昨天'
  const date = new Date(timestamp)
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`
}

export function ChatFloatingWindow({
  editor,
  shapeId,
  slot
}: ChatFloatingWindowProps): React.JSX.Element | null {
  const chat = useChatWorkbench(editor, shapeId)
  const {
    shape,
    project,
    messages,
    activeConversation,
    imageSkill,
    imageOptions,
    running,
    importingAttachments,
    editingIndex,
    cancelEdit,
    editingText,
    setEditingText,
    setSendMode,
    setDraft,
    inputRef,
    fileInputRef,
    focusComposer
  } = chat
  const front = useChatFloatingStore((state) => state.shapeId === shapeId)
  const close = useCallback(() => useChatFloatingStore.getState().close(shapeId), [shapeId])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [rename, setRename] = useState<{ sessionId: string; title: string } | null>(null)
  const [bounds, setBounds] = useState<FloatingBounds | null>(null)
  const docked = useChatFloatingStore(state => state.dockedShapeId === shapeId)
  const setDocked = (enabled: boolean): void => useChatFloatingStore.getState().dock(shapeId, enabled)
  const titleButton = useRef<HTMLButtonElement>(null)
  const [gestureKind, setGestureKind] = useState<GestureKind | null>(null)
  const { preview, openPreview, closePreview } = useChatImagePreview()
  const { scrollRef, onScroll } = useChatThreadScroll(activeConversation.id, messages, running)
  const editInputRef = useChatEditFocus(activeConversation.id, editingIndex)
  const windowRef = useRef<HTMLDivElement>(null)
  const gestureRef = useRef<Gesture | null>(null)
  const suppressClickRef = useRef(false)

  // 非模态窗口不做焦点陷阱：打开时聚焦输入框，收起后把焦点还给触发它的节点图标。
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const frame = window.requestAnimationFrame(() => {
      if (!editInputRef.current) inputRef.current?.focus()
    })
    return () => {
      window.cancelAnimationFrame(frame)
      previous?.focus()
    }
  }, [inputRef, editInputRef])
  // 沉浸式对话工作台是模态的，打开时悬浮窗让位，避免同一节点出现两个对话面。
  useEffect(
    () =>
      useNodePanelStore.subscribe((state) => {
        if (state.kind === 'chat' && state.shapeId === shapeId) close()
      }),
    [close, shapeId]
  )
  // 应用窗口缩放后仍保证悬浮窗留在视口内
  useEffect(() => {
    const onResize = (): void => setBounds((current) => (current ? clampBounds(current) : current))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  // 拖动与缩放统一在 window 上跟踪：指针移出标题栏、或越过窗口边缘时手势都不中断。
  useEffect(() => {
    const onMove = (event: PointerEvent): void => {
      const gesture = gestureRef.current
      if (!gesture || gesture.pointerId !== event.pointerId) return
      const dx = event.clientX - gesture.startX
      const dy = event.clientY - gesture.startY
      if (gesture.kind !== 'move') {
        setBounds(clampBounds(resizeBounds(gesture.rect, gesture.kind, dx, dy)))
        return
      }
      if (!gesture.active) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return
        gesture.active = true
        suppressClickRef.current = true
        setGestureKind('move')
      }
      setBounds(
        clampBounds({
          left: gesture.rect.left + dx,
          top: gesture.rect.top + dy,
          width: gesture.rect.width,
          height: gesture.rect.height
        })
      )
    }
    const onUp = (event: PointerEvent): void => {
      const gesture = gestureRef.current
      if (!gesture || gesture.pointerId !== event.pointerId) return
      gestureRef.current = null
      setGestureKind(null)
      document.body.style.cursor = ''
      // 拖动结束后的那次 click 不应当作点击；等它派发完再解除拦截
      window.setTimeout(() => {
        suppressClickRef.current = false
      }, 0)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [])

  useEffect(() => {
    if (!historyOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && windowRef.current?.contains(event.target)) return
      setHistoryOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [historyOpen])

  useEffect(() => {
    if (!shape) close()
  }, [shape, close])
  if (!shape) return null

  const conversations = [...chat.conversations].sort((a, b) => b.updatedAt - a.updatedAt)
  function switchConversation(id?: string): void {
    chat.switchSession(id)
    setHistoryOpen(false)
  }
  const newConversation = (): void => switchConversation()
  const saveEdit = async (): Promise<void> => {
    if (editingIndex === null || !editingText.trim()) return
    if (await confirmChatEdit(messages.length - editingIndex - 1))
      await chat.applyEdit(editingIndex, editingText)
  }

  const openWorkbench = (): void => {
    useNodePanelStore.getState().open('chat', shapeId, 'settings')
    close()
  }

  // 空态起步建议：只描述「有什么可做」，点击时由 runSuggestion 统一分发。
  const suggestions: ComposerSuggestion[] = []
  if (!messages.length && chat.sources.some((item) => item.available)) {
    suggestions.push({ key: 'summarize', icon: 'document', label: '总结上游节点的文字' })
  }
  suggestions.push({ key: 'attach', icon: 'image', label: '添加图片，看图回答问题' })
  suggestions.push({ key: 'rewrite', icon: 'edit', label: '润色或改写一段文字' })
  if (imageSkill.enabled && imageOptions.length) {
    suggestions.push({ key: 'image', icon: 'spark', label: '生成一张图片' })
  }

  const fillDraft = (text: string): void => {
    setDraft(text)
    focusComposer()
  }

  const runSuggestion = (key: ComposerSuggestion['key']): void => {
    if (key !== 'image') setSendMode('chat')
    if (key === 'attach') return fileInputRef.current?.click()
    if (key === 'image') {
      setSendMode('image')
      focusComposer()
      return
    }
    fillDraft(
      key === 'summarize'
        ? '请用三点总结上游文本的核心内容：\n\n'
        : '请润色下面这段文字，保持原意、表达更自然：\n\n'
    )
  }

  const beginGesture = (event: React.PointerEvent<HTMLElement>, kind: GestureKind): void => {
    if (event.button !== 0) return
    const rect = windowRef.current?.getBoundingClientRect()
    if (!rect) return
    gestureRef.current = {
      kind,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      active: false
    }
    document.body.style.cursor = GESTURE_CURSORS[kind]
  }
  const handleHeaderPointerDown = (event: React.PointerEvent<HTMLElement>): void => {
    if (!(event.target instanceof HTMLElement)) return
    if (docked) return
    // 右上角动作区与历史对话弹层是普通交互区；其余整条标题栏（含会话标题胶囊）都可拖动
    if (event.target.closest('.chat-float-actions, .chat-float-history, .chat-float-rename')) return
    if (!event.target.closest('button, a')) event.preventDefault()
    beginGesture(event, 'move')
  }
  // 双击标题栏：恢复默认大小与位置，并退出右侧停靠。
  const resetLayout = (): void => {
    setDocked(false)
    setBounds(null)
  }
  const stop = (event: React.SyntheticEvent): void => event.stopPropagation()
  return createPortal(
    <div
      className={`chat-float${bounds && !docked ? ' is-dragged' : ''}${
        docked ? ' is-docked' : ''
      }${gestureKind ? ' is-gesturing' : ''}${front ? ' is-front' : ''}`}
      style={
        bounds && !docked
          ? { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height }
          : ({ '--chat-float-slot': slot } as CSSProperties)
      }
      ref={windowRef}
      role="dialog"
      aria-label="悬浮对话"
      onPointerDownCapture={() => useChatFloatingStore.getState().focus(shapeId)}
      onFocusCapture={() => useChatFloatingStore.getState().focus(shapeId)}
      onPointerDown={stop}
      onMouseDown={stop}
      onClick={stop}
      onKeyDown={(event) => {
        if (event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return
        event.stopPropagation()
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.preventDefault()
        if (preview) closePreview()
        else if (historyOpen) setHistoryOpen(false)
        else close()
      }}
    >
      <div className="chat-float-content" inert={!!preview}>
        <header
          className="chat-float-header"
          onPointerDown={handleHeaderPointerDown}
          onDoubleClick={(event) => {
            if (event.target instanceof HTMLElement && event.target.closest('button, input')) return
            resetLayout()
          }}
          onClickCapture={(event) => {
            // 刚完成一次拖动：吞掉随后的 click，避免误触发会话切换
            if (!suppressClickRef.current) return
            suppressClickRef.current = false
            event.stopPropagation()
            event.preventDefault()
          }}
        >
          {rename && rename.sessionId === activeConversation.id ? (
            <form className="chat-float-rename" onSubmit={event => {
              event.preventDefault()
              if (chat.renameSession(rename.sessionId, rename.title)) {
                setRename(null)
                requestAnimationFrame(() => titleButton.current?.focus())
              }
            }} onKeyDown={event => {
              event.stopPropagation()
              if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                setRename(null)
                requestAnimationFrame(() => titleButton.current?.focus())
              }
            }}>
              <input
                autoFocus
                aria-label="对话名称"
                value={rename.title}
                maxLength={120}
                onFocus={event => event.currentTarget.select()}
                onChange={event => setRename({ ...rename, title: event.target.value })}
              />
              <button type="submit" aria-label="保存对话名称" className="chat-float-iconbtn"
                disabled={!rename.title.trim() || running || importingAttachments}>
                <Icon name="check" size={15} />
              </button>
            </form>
          ) : <div className="chat-float-name-actions">
            <div className={`chat-float-title${historyOpen ? ' is-open' : ''}`}>
              <button
                ref={titleButton}
                type="button"
                className="chat-float-title-text"
                title={running || importingAttachments ? activeConversation.title : `${activeConversation.title} · 双击改名`}
                disabled={running || importingAttachments}
                onDoubleClick={() => {
                  setHistoryOpen(false)
                  setRename({ sessionId: activeConversation.id, title: activeConversation.title })
                }}
                onClick={event => {
                  if (event.detail !== 0) return
                  setHistoryOpen(false)
                  setRename({ sessionId: activeConversation.id, title: activeConversation.title })
                }}
              >
                {activeConversation.title}
              </button>
              <button
                type="button"
                className="chat-float-history-toggle"
                aria-label="切换历史对话"
                title="切换历史对话"
                aria-haspopup="dialog"
                aria-expanded={historyOpen}
                onClick={() => setHistoryOpen(value => !value)}
              >
                <Icon name="chevron-down" size={14} />
              </button>
            </div>
          </div>}
          <span
            className="chat-float-grip"
            aria-hidden="true"
            title="拖动移动；双击恢复默认大小和位置"
          />
          <div className="chat-float-actions">
            <button
              type="button"
              className="chat-float-iconbtn"
              aria-label="新建对话"
              title="新建对话"
              disabled={running || importingAttachments}
              onClick={newConversation}
            >
              <Icon name="new-chat" size={18} />
            </button>
            <button
              type="button"
              className="chat-float-iconbtn"
              aria-label="最大化并打开完整对话工作台"
              title="最大化并打开完整对话工作台"
              onClick={openWorkbench}
            >
              <Icon name="fullscreen" size={18} />
            </button>
            <button
              type="button"
              className="chat-float-iconbtn"
              aria-label={docked ? '取消固定在右侧' : '固定在画布右侧'}
              title={docked ? '取消固定在右侧' : '固定在画布右侧'}
              aria-pressed={docked}
              onClick={() => setDocked(!docked)}
            >
              <Icon name="sidebar-right" size={18} />
            </button>
            <button
              type="button"
              className="chat-float-iconbtn"
              aria-label="收起对话窗"
              title="收起对话窗（Esc）"
              onClick={close}
            >
              <Icon name="minimize" size={18} />
            </button>
          </div>
          {historyOpen && (
            <div className="chat-float-history" role="dialog" aria-label="历史对话">
              <div className="chat-float-history-head">
                <strong>历史对话</strong>
                <button
                  type="button"
                  className="chat-float-iconbtn"
                  aria-label="新建对话"
                  title="新建对话"
                  disabled={running || importingAttachments}
                  onClick={newConversation}
                >
                  <Icon name="add" size={16} />
                </button>
              </div>
              <ul className="chat-float-history-list">
                {conversations.map((conversation) => {
                  const current = conversation.id === activeConversation.id
                  return (
                    <li key={conversation.id}>
                      <button
                        type="button"
                        className={`chat-float-history-item${current ? ' is-current' : ''}`}
                        title={conversation.title}
                        aria-current={current ? 'true' : undefined}
                        disabled={running || importingAttachments}
                        onClick={() => switchConversation(conversation.id)}
                      >
                        <span className="chat-float-history-title">{conversation.title}</span>
                        {conversation.updatedAt ? (
                          <span className="chat-float-history-time">
                            {formatConversationTime(conversation.updatedAt)}
                          </span>
                        ) : null}
                        {current && <Icon name="check" size={14} />}
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
        </header>
        {!docked &&
          RESIZE_HANDLES.map((kind) => (
            <span
              key={kind}
              className={`chat-float-resize chat-float-resize-${kind}`}
              onPointerDown={(event) => beginGesture(event, kind)}
            />
          ))}
        <ChatFailureNotice chat={chat} floating />
        <main
          className="chat-float-messages"
          ref={scrollRef}
          onScroll={onScroll}
          aria-live="polite"
          aria-atomic="false"
          tabIndex={-1}
        >
          {!messages.length && !running ? (
            <div className="chat-float-empty">
              <span className="chat-float-identity" aria-hidden="true">
                <Icon name="chat" size={28} strokeWidth={1.6} />
              </span>
              <p className="chat-float-empty-title">有什么可以帮你？</p>
              <ul className="chat-float-suggestions">
                {suggestions.map((suggestion) => (
                  <li key={suggestion.label}>
                    <button
                      type="button"
                      className="chat-float-suggestion"
                      onClick={() => runSuggestion(suggestion.key)}
                    >
                      <Icon name={suggestion.icon} size={18} />
                      <span>{suggestion.label}</span>
                      <Icon name="arrow" size={16} className="chat-float-suggestion-arrow" />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <>
              {activeConversation.summary && (
                <p className="chat-float-summary">
                  <Icon name="history" size={13} /> 已压缩较早历史；改写任意消息将重建上下文。
                </p>
              )}
              {messages.map((message, index) => {
                const isLast = index === messages.length - 1
                const isStreaming = running && message.role === 'assistant' && isLast
                const waitingFirstToken = isStreaming && !message.content
                return (
                  <article
                    className={`chat-float-msg is-${message.role}${isStreaming ? ' is-streaming' : ''}`}
                    aria-label={message.role === 'user' ? '用户消息' : '助手消息'}
                    key={activeConversation.id + ':' + index}
                  >
                    {message.role === 'assistant' && (
                      <img className="chat-float-avatar" src={aiAvatar} alt="" aria-hidden="true" />
                    )}
                    <div className="chat-float-msg-body">
                      {editingIndex === index ? (
                        <div className="chat-float-edit">
                          <textarea
                            aria-label="修改消息"
                            ref={editInputRef}
                            value={editingText}
                            rows={3}
                            onChange={(event) => setEditingText(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                                event.preventDefault()
                                void saveEdit()
                              }
                            }}
                          />
                          <div className="chat-float-edit-actions">
                            <button
                              type="button"
                              className="chat-float-edit-btn"
                              onClick={cancelEdit}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className="chat-float-edit-btn is-primary"
                              disabled={!editingText.trim()}
                              onClick={() => void saveEdit()}
                            >
                              保存
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          {message.role === 'user' && Boolean(message.images?.length) && project && (
                            <ChatImageGallery compact
                              skin="float"
                              images={message.images!}
                              projectId={project.id}
                              onPreview={openPreview}
                            />
                          )}
                          <ChatMessageDetails message={message} live={isStreaming} />
                          {message.role === 'assistant' && message.reasoning && (
                            <ReasoningBlock
                              skin="float"
                              content={message.reasoning}
                              live={waitingFirstToken}
                            />
                          )}
                          {message.content ? (
                            <MarkdownMessage skin="float" content={message.content} />
                          ) : (
                            waitingFirstToken && (
                              <div className="chat-float-thinking">
                                <GenerationLoadingOverlay
                                  compact
                                  title={
                                    messages.at(-2)?.intent === 'image' ? '图片生成中' : 'AI 回复中'
                                  }
                                />
                              </div>
                            )
                          )}
                          {message.role !== 'user' && Boolean(message.images?.length) && project && (
                            <ChatImageGallery
                              skin="float"
                              images={message.images!}
                              projectId={project.id}
                              onPreview={openPreview}
                            />
                          )}
                        </>
                      )}
                    </div>
                    {message.role !== 'system' && editingIndex !== index && !isStreaming && (
                      <ChatMessageActions chat={chat} index={index} floating />
                    )}
                  </article>
                )
              })}
              {running && messages.at(-1)?.role !== 'assistant' && (
                <article className="chat-float-msg is-assistant" aria-label="正在生成">
                  <img className="chat-float-avatar" src={aiAvatar} alt="" aria-hidden="true" />
                  <div className="chat-float-msg-body chat-float-thinking">
                    <GenerationLoadingOverlay
                      compact
                      title={messages.at(-1)?.intent === 'image' ? '图片生成中' : 'AI 回复中'}
                    />
                  </div>
                </article>
              )}
            </>
          )}
          <ChatTurnFailure chat={chat} />
        </main>

        <ChatComposer key={chat.activeConversation.id} chat={chat} floating />
      </div>
      {preview && (
        <ChatImagePreview image={preview} projectId={project?.id} floating close={closePreview} />
      )}
    </div>,
    document.body
  )
}
