// AI 对话节点的悬浮对话窗：非模态、可拖动，与画布并存。模型调用仍只通过 registered executor 进行。
// 会话、模型与附件都保存在节点 props.text：这里的模型切换、会话切换与沉浸式工作台、
// 右侧「设置」读写同一份数据，天然保持一致。
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useChatSession } from './chat-session'
import { createPortal } from 'react-dom'
import type { Editor, TLShapeId } from 'tldraw'
import { TEXT_MERGE_SEPARATOR } from '@shared/engine/helpers'
import { parseChatImageSkill, type ChatImageResolution } from '@shared/chat-image-skill'
import type { ChatImageAttachment } from '@shared/types'
import type { NodeCardShape } from './NodeCardShape'
import {
  activeChatConversation,
  chatConversations,
  createChatConversation,
  editChatMessage,
  parseChat,
  prepareChatRegeneration,
  serializeChat,
  selectChatConversation,
  updateActiveChatConversation,
  type ChatData
} from '../nodes/chatData'
import { modelsByModality, useGatewayStore } from '../stores/gateway'
import { useAppStore } from '../stores/app'
import { useChatFloatingStore } from '../stores/chatFloating'
import { useConfirmStore } from '../stores/confirm'
import { useNodePanelStore } from '../stores/nodePanel'
import { guiWorkflowInputOptions } from '../stores/workflowInput'
import { toast } from '../stores/toast'
import { Icon, type IconName } from '../components/Icon'
import { AppSelect } from '../components/AppSelect'
import { gatherUpstreamText } from './graph'
import { runNodeManually } from '../engine/executor'
import { readNodeRunRecord } from '../engine/runRecord'
import { ChatImageGallery } from './ChatImageGallery'
import { downloadChatImage } from './chat-image-download'
import { GenerationLoadingOverlay } from './GenerationLoadingOverlay'
import { MarkdownMessage, ReasoningBlock } from './chat-message-view'
import { copyText } from './chat-clipboard'
import { importChatAttachments } from './chat-attachments'
import {
  chatImageResolutionAfterModelChange,
  chatImageResolutionLabel,
  chatImageResolutionOptions
} from './chat-image-resolution'
import { mediaUrl } from '../nodes/registry'
import aiAvatar from '../assets/chat-ai-avatar.jpg'
import './chat-floating.css'

interface ChatFloatingWindowProps {
  editor: Editor
  shapeId: TLShapeId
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
const TOPBAR_SAFE_TOP = 64
const MIN_WIDTH = 320
const MIN_HEIGHT = 320
const DRAG_THRESHOLD = 4

/** 本次运行期间记住用户调整过的位置与尺寸，收起再打开时原样恢复。 */
let sessionBounds: FloatingBounds | null = null

function clampBounds(bounds: FloatingBounds): FloatingBounds {
  const maxWidth = Math.max(MIN_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2)
  const maxHeight = Math.max(MIN_HEIGHT, window.innerHeight - TOPBAR_SAFE_TOP - VIEWPORT_MARGIN)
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
      Math.max(bounds.top, TOPBAR_SAFE_TOP),
      Math.max(TOPBAR_SAFE_TOP, window.innerHeight - 48)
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
const COMPOSER_MAX_HEIGHT = 132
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

function readChatData(editor: Editor, shapeId: TLShapeId): ChatData | null {
  const shape = editor.getShape(shapeId) as NodeCardShape | undefined
  return shape ? parseChat(shape.props.text) : null
}

export function ChatFloatingWindow({
  editor,
  shapeId
}: ChatFloatingWindowProps): React.JSX.Element | null {
  const project = useAppStore((state) => state.currentProject)
  const providers = useGatewayStore((state) => state.providers)
  const loaded = useGatewayStore((state) => state.loaded)
  const loadProviders = useGatewayStore((state) => state.load)
  const close = useChatFloatingStore((state) => state.close)
  const options = modelsByModality(providers, 'text')
  const imageOptions = modelsByModality(providers, 'image').filter(
    (option) => !option.model.operations || option.model.operations.includes('image.generate')
  )
  const [sendMode, setSendMode] = useState<'chat' | 'image'>('chat')
  const [importingAttachments, setImportingAttachments] = useState(false)
  const [localRunning, setRunning] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [bounds, setBounds] = useState<FloatingBounds | null>(sessionBounds)
  const [maximized, setMaximized] = useState(false)
  const [gestureKind, setGestureKind] = useState<GestureKind | null>(null)
  const [previewImage, setPreviewImage] = useState<ChatImageAttachment | null>(null)
  const [previewError, setPreviewError] = useState(false)
  const windowRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const scrollRef = useRef<HTMLElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const gestureRef = useRef<Gesture | null>(null)
  const suppressClickRef = useRef(false)
  const previousBoundsRef = useRef<FloatingBounds | null>(sessionBounds)

  useEffect(() => {
    if (!loaded) void loadProviders()
  }, [loaded, loadProviders])
  // 非模态窗口不做焦点陷阱：打开时聚焦输入框，收起后把焦点还给触发它的节点图标。
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus())
    return () => {
      window.cancelAnimationFrame(frame)
      previous?.focus()
    }
  }, [])
  // 沉浸式对话工作台是模态的，打开时悬浮窗让位，避免同一节点出现两个对话面。
  useEffect(
    () =>
      useNodePanelStore.subscribe((state, previous) => {
        if (state.kind === 'chat' && previous.kind !== 'chat') close()
      }),
    [close]
  )
  useEffect(() => {
    sessionBounds = bounds
    if (bounds) previousBoundsRef.current = bounds
  }, [bounds])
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
        // 最大化状态下直接拖动标题栏：先还原成原来的大小，指针保持在标题栏的相对位置
        if (maximized) {
          const width = gesture.rect.width
          const restored = previousBoundsRef.current ?? {
            left: gesture.rect.left,
            top: gesture.rect.top,
            width: Math.min(440, window.innerWidth - VIEWPORT_MARGIN * 2),
            height: Math.min(640, window.innerHeight - 156)
          }
          const ratio = Math.min(Math.max((event.clientX - gesture.rect.left) / width, 0.1), 0.9)
          setMaximized(false)
          gesture.rect = {
            ...restored,
            left: event.clientX - restored.width * ratio - dx,
            top: event.clientY - 16 - dy
          }
        }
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
  }, [maximized])

  useEffect(() => {
    if (!historyOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && windowRef.current?.contains(event.target)) return
      setHistoryOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [historyOpen])

  const data = readChatData(editor, shapeId)
  const { draft, setDraft, draftImages, setDraftImages, editingIndex, setEditingIndex,
    editingText, setEditingText, beginEdit, latestEditable
  } = useChatSession(editor, shapeId, project?.id, data)
  const nodeMissing = data === null
  const running =
    localRunning || readNodeRunRecord(editor.getShape(shapeId)?.meta?.nodeRun)?.status === 'running'
  const messages = data ? activeChatConversation(data).messages : []
  // 输入框高度随内容增长，到上限后在框内滚动。
  useLayoutEffect(() => {
    const element = inputRef.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, COMPOSER_MAX_HEIGHT)}px`
  }, [draft])
  useEffect(() => {
    const element = scrollRef.current
    if (element) element.scrollTop = element.scrollHeight
  }, [messages.length, messages.at(-1)?.content, messages.at(-1)?.reasoning, running])

  // 所选图片模型不支持当前分辨率档位时（例如存量配置的 1K 遇上即梦 5.0）写回合法档，
  // 避免等到发送时才报错。
  useEffect(() => {
    if (!data) return
    const settings = parseChatImageSkill(data.imageSkill)
    const options = chatImageResolutionOptions(
      modelsByModality(providers, 'image'),
      settings.modelKey
    )
    if (!settings.enabled || options.includes(settings.resolution)) return
    const resolution = chatImageResolutionAfterModelChange(
      modelsByModality(providers, 'image'),
      settings.modelKey,
      settings.resolution
    )
    if (resolution === settings.resolution) return
    editor.updateShape({
      id: shapeId,
      type: 'node-card',
      props: {
        text: serializeChat({ ...data, imageSkill: { ...settings, resolution } })
      }
    })
  }, [editor, shapeId, data, providers])

  // 节点被删除（或切换项目后已找不到原节点）时自动收起。
  useEffect(() => {
    if (nodeMissing) close()
  }, [nodeMissing, close])
  if (!data) return null

  const imageSkill = parseChatImageSkill(data.imageSkill)
  // 分辨率档位由所选图片模型的能力表决定；存量配置不受支持时选择器落到合法档并在下方写回
  const resolutionOptions = chatImageResolutionOptions(imageOptions, imageSkill.modelKey)
  const effectiveResolution = resolutionOptions.includes(imageSkill.resolution)
    ? imageSkill.resolution
    : (chatImageResolutionAfterModelChange(
        imageOptions,
        imageSkill.modelKey,
        imageSkill.resolution
      ) ?? resolutionOptions[0])
  const mode: 'chat' | 'image' = imageSkill.enabled ? sendMode : 'chat'
  const selectedModel = options.find((option) => option.key === data.modelKey)
  const activeConversation = activeChatConversation(data)
  // 最近更新的会话排在前面；尚未发过消息的旧节点（updatedAt 为 0）排在末尾。
  const conversations = [...chatConversations(data)].sort((a, b) => b.updatedAt - a.updatedAt)

  const update = (next: ChatData): void => {
    editor.updateShape({ id: shapeId, type: 'node-card', props: { text: serializeChat(next) } })
  }

  const focusComposer = (): void => {
    const element = inputRef.current
    if (!element) return
    element.focus()
    element.setSelectionRange(element.value.length, element.value.length)
  }

  const execute = async (): Promise<void> => {
    if (!project) return toast('项目未就绪')
    setRunning(true)
    try {
      await runNodeManually(
        editor,
        project.id,
        providers,
        shapeId,
        undefined,
        undefined,
        undefined,
        guiWorkflowInputOptions
      )
    } finally {
      setRunning(false)
    }
  }

  const send = async (): Promise<void> => {
    if (!project) return toast('项目未就绪')
    if (importingAttachments) return toast('请等待附件导入完成')
    if (mode === 'chat' && !selectedModel) return toast('请先在输入框下方选择对话模型')
    if (mode === 'image' && (!imageSkill.enabled || !imageOptions.length))
      return toast('请启用生图技能并配置图片模型')
    if (mode === 'image' && draftImages.length)
      return toast('图片附件可在对话模式中分析，生图模式暂不支持图片附件')
    if (!draft.trim() || running) return
    const upstream = gatherUpstreamText(editor, shapeId)
    const content = upstream ? `${upstream}${TEXT_MERGE_SEPARATOR}${draft.trim()}` : draft.trim()
    const titled =
      messages.length === 0 && activeConversation.title.startsWith('新会话')
        ? {
            ...data,
            conversations: data.conversations?.map((conversation) =>
              conversation.id === activeConversation.id
                ? { ...conversation, title: content.slice(0, 22) || conversation.title }
                : conversation
            )
          }
        : data
    update(
      updateActiveChatConversation(titled, [
        ...messages,
        {
          role: 'user',
          content,
          ...(draftImages.length ? { images: draftImages } : {}),
          ...(mode === 'image' ? { intent: 'image' as const } : {})
        }
      ])
    )
    setDraft('')
    setDraftImages([])
    await execute()
  }

  const regenerate = async (context: ChatData): Promise<void> => {
    if (!selectedModel && activeChatConversation(context).messages.at(-1)?.intent !== 'image')
      return toast('请先在输入框下方选择对话模型')
    update(context)
    await execute()
  }

  const newConversation = (): void => {
    if (running || importingAttachments) return
    update(createChatConversation(data))
    setHistoryOpen(false)
    focusComposer()
  }

  const switchConversation = (id: string): void => {
    if (running || importingAttachments) return
    update(selectChatConversation(data, id))
    setHistoryOpen(false)
    focusComposer()
  }

  const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (importingAttachments || running) return
    setImportingAttachments(true)
    try {
      const { documents, images } = await importChatAttachments(
        files,
        project?.id,
        draftImages.length
      )
      const latest = readChatData(editor, shapeId)
      const latestProject = useAppStore.getState().currentProject
      if (
        !latest ||
        latestProject?.id !== project?.id ||
        activeChatConversation(latest).id !== activeConversation.id
      ) {
        if (documents.length || images.length) toast('对话已切换，请重新添加附件')
        return
      }
      if (documents.length) {
        update({ ...latest, documents: [...(latest.documents ?? []), ...documents] })
        toast(`已添加 ${documents.length} 个附件`)
      }
      if (images.length) {
        setDraftImages((current) => [...current, ...images])
        toast(`已添加 ${images.length} 张图片附件`)
      }
    } finally {
      setImportingAttachments(false)
    }
  }

  const saveEdit = async (): Promise<void> => {
    if (editingIndex === null || !editingText.trim()) return
    const index = editingIndex
    const editedRole = messages[index]?.role
    const removed = messages.length - index - 1
    // 用户消息后面还有回复：先确认截断，确认后用编辑后的上下文重新生成。
    if (editedRole === 'user' && removed > 0) {
      const confirmed = await useConfirmStore.getState().confirm({
        title: '保存这条修改？',
        message: `会删除之后 ${removed} 条对话，并用修改后的上下文重新生成回复。此操作不能撤销。`,
        confirmText: '保存并重新生成',
        danger: true
      })
      if (!confirmed) return
    }
    const latest = latestEditable()
    setEditingIndex(null)
    if (!latest || activeChatConversation(latest).messages[index]?.role !== editedRole)
      return toast('对话已变化，请重新编辑')
    const next = editChatMessage(latest, index, editingText)
    if (!next) return
    // 编辑用户消息即重新生成：把编辑后的这条及之前的对话发给模型。
    if (editedRole === 'user') await regenerate(next)
    else update(next)
  }

  // 助手回复：截到它之前重新生成；用户消息：截到它（含）重新提问。
  const regenerateFrom = (index: number): Promise<void> => {
    if (!project) return Promise.resolve(toast('项目未就绪'))
    if (running) return Promise.resolve()
    if (!latestEditable(false)) return Promise.resolve(toast('对话已变化，请重试'))
    const next =
      messages[index]?.role === 'assistant'
        ? prepareChatRegeneration(data, index)
        : updateActiveChatConversation(data, messages.slice(0, index + 1), '')
    if (!next) return Promise.resolve(toast('未找到可用于重新生成的上一条用户消息'))
    return regenerate(next)
  }

  const openWorkbench = (): void => {
    useNodePanelStore.getState().open('chat', shapeId, 'settings')
    close()
  }

  // 空态起步建议：只描述「有什么可做」，点击时由 runSuggestion 统一分发。
  const suggestions: ComposerSuggestion[] = []
  if (!messages.length && gatherUpstreamText(editor, shapeId)) {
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
    // 右上角动作区与历史对话弹层是普通交互区；其余整条标题栏（含会话标题胶囊）都可拖动
    if (event.target.closest('.chat-float-actions, .chat-float-history')) return
    if (!event.target.closest('button, a')) event.preventDefault()
    beginGesture(event, 'move')
  }
  // 双击标题栏：恢复默认大小与位置
  const resetLayout = (): void => {
    setMaximized(false)
    setBounds(null)
  }
  const stop = (event: React.SyntheticEvent): void => event.stopPropagation()
  const canSend = Boolean(draft.trim()) && !running && !importingAttachments
  const modelSelect =
    options.length > 0 ? (
      <AppSelect
        modal
        menuSide="top"
        className="chat-float-select chat-float-model"
        aria-label="对话模型"
        value={data.modelKey}
        disabled={running}
        onChange={(event) => update({ ...data, modelKey: event.target.value })}
      >
        <option value="">选择模型</option>
        {options.map((option) => (
          <option
            key={option.key}
            value={option.key}
            data-trigger-label={option.model.name || option.model.id}
          >
            {option.label}
          </option>
        ))}
      </AppSelect>
    ) : (
      <span className="chat-float-nomodel" title="请先在首页的「模型设置」中配置对话模型">
        未配置模型
      </span>
    )

  return createPortal(
    <div
      className={`chat-float${bounds || maximized ? ' is-dragged' : ''}${
        maximized ? ' is-maximized' : ''
      }${gestureKind ? ' is-gesturing' : ''}`}
      style={
        bounds && !maximized
          ? { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height }
          : undefined
      }
      ref={windowRef}
      role="dialog"
      aria-label="悬浮对话"
      onPointerDown={stop}
      onMouseDown={stop}
      onClick={stop}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.preventDefault()
        if (previewImage) setPreviewImage(null)
        else if (historyOpen) setHistoryOpen(false)
        else if (editingIndex !== null) setEditingIndex(null)
        else close()
      }}
    >
      <header
        className="chat-float-header"
        onPointerDown={handleHeaderPointerDown}
        onDoubleClick={(event) => {
          if (event.target instanceof HTMLElement && event.target.closest('button')) return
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
        <button
          type="button"
          className={`chat-float-title${historyOpen ? ' is-open' : ''}`}
          title="切换历史对话"
          aria-haspopup="dialog"
          aria-expanded={historyOpen}
          onClick={() => setHistoryOpen((value) => !value)}
        >
          <span className="chat-float-title-text">{activeConversation.title}</span>
          <Icon name="chevron-down" size={14} />
        </button>
        <span
          className="chat-float-grip"
          aria-hidden="true"
          title="拖动移动；双击恢复默认大小和位置"
        />
        <div className="chat-float-actions">
          <button
            type="button"
            className="chat-float-iconbtn"
            aria-label={maximized ? '还原窗口大小' : '最大化'}
            title={maximized ? '还原窗口大小' : '最大化'}
            onClick={() => setMaximized((current) => !current)}
          >
            <Icon name={maximized ? 'fullscreen-exit' : 'fullscreen'} size={18} />
          </button>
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
            aria-label="打开完整对话工作台"
            title="打开完整对话工作台"
            onClick={openWorkbench}
          >
            <Icon name="external" size={18} />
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
      {!maximized &&
        RESIZE_HANDLES.map((kind) => (
          <span
            key={kind}
            className={`chat-float-resize chat-float-resize-${kind}`}
            onPointerDown={(event) => beginGesture(event, kind)}
          />
        ))}

      <main
        className="chat-float-messages"
        ref={scrollRef}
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
                  key={`${index}-${message.content.slice(0, 24)}`}
                >
                  {message.role === 'assistant' && (
                    <img className="chat-float-avatar" src={aiAvatar} alt="" aria-hidden="true" />
                  )}
                  <div className="chat-float-msg-body">
                    {editingIndex === index ? (
                      <div className="chat-float-edit">
                        <textarea
                          aria-label="修改消息"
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
                            onClick={() => setEditingIndex(null)}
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
                        {Boolean(message.images?.length) && project && (
                          <ChatImageGallery
                            skin="float"
                            images={message.images!}
                            projectId={project.id}
                            onPreview={(image) => {
                              setPreviewError(false)
                              setPreviewImage(image)
                            }}
                          />
                        )}
                      </>
                    )}
                  </div>
                  {message.role !== 'system' && editingIndex !== index && !isStreaming && (
                    <div className="chat-float-msg-actions">
                      <button
                        type="button"
                        className="chat-float-iconbtn"
                        aria-label="复制"
                        title="复制"
                        onClick={() => copyText(message.content)}
                      >
                        <Icon name="copy" size={13} />
                      </button>
                      {message.role === 'user' && (
                        <button
                          type="button"
                          className="chat-float-iconbtn"
                          aria-label="编辑"
                          title="编辑"
                          disabled={running}
                          onClick={() => beginEdit(index)}
                        >
                          <Icon name="edit" size={13} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="chat-float-iconbtn"
                        aria-label="重新生成"
                        title="重新生成"
                        disabled={running}
                        onClick={() => void regenerateFrom(index)}
                      >
                        <Icon name="refresh" size={13} />
                      </button>
                    </div>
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
      </main>

      <footer className="chat-float-composer">
        {Boolean(draftImages.length || data.documents?.length) && (
          <div className="chat-float-attachments" aria-label="已添加的附件">
            {draftImages.map((image) => (
              <span className="chat-float-attachment" key={image.mediaId}>
                <Icon name="image" size={14} />
                <span title={image.name}>{image.name}</span>
                <button
                  type="button"
                  className="chat-float-attachment-remove"
                  aria-label={`移除 ${image.name}`}
                  onClick={() =>
                    setDraftImages((current) =>
                      current.filter((item) => item.mediaId !== image.mediaId)
                    )
                  }
                >
                  <Icon name="close" size={12} />
                </button>
              </span>
            ))}
            {data.documents?.map((document, index) => (
              <span className="chat-float-attachment" key={`${document.name}-${index}`}>
                <Icon name="document" size={14} />
                <span title={document.name}>{document.name}</span>
                <button
                  type="button"
                  className="chat-float-attachment-remove"
                  aria-label={`移除 ${document.name}`}
                  onClick={() =>
                    update({
                      ...data,
                      documents: data.documents?.filter((_, current) => current !== index) ?? []
                    })
                  }
                >
                  <Icon name="close" size={12} />
                </button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={inputRef}
          aria-label="输入消息"
          title="Enter 发送，Shift + Enter 换行"
          value={draft}
          rows={1}
          placeholder={
            !project
              ? '项目未就绪'
              : mode === 'image'
                ? '描述想生成的图片，Enter 生图'
                : '输入消息，Enter 发送'
          }
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              void send()
            }
          }}
        />
        <div className="chat-float-toolbar">
          <button
            type="button"
            className="chat-float-iconbtn"
            aria-label="添加附件"
            title="添加图片、文本或文档附件"
            disabled={running || importingAttachments}
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name="add" size={18} />
          </button>
          <span className="chat-float-toolbar-spacer" />
          {imageSkill.enabled && (
            <AppSelect
              modal
              menuSide="top"
              className="chat-float-select chat-float-mode"
              aria-label="发送方式"
              value={mode}
              disabled={running}
              onChange={(event) => setSendMode(event.target.value === 'image' ? 'image' : 'chat')}
            >
              <option value="chat">对话</option>
              <option value="image">生图</option>
            </AppSelect>
          )}
          {mode === 'chat' ? (
            modelSelect
          ) : (
            <>
              <AppSelect
                modal
                menuSide="top"
                className="chat-float-select chat-float-model"
                aria-label="生图模型"
                value={imageSkill.modelKey}
                disabled={running}
                onChange={(event) =>
                  update({
                    ...data,
                    imageSkill: {
                      ...imageSkill,
                      modelKey: event.target.value,
                      resolution: chatImageResolutionAfterModelChange(
                        imageOptions,
                        event.target.value,
                        imageSkill.resolution
                      )
                    }
                  })
                }
              >
                <option value="">默认图片模型</option>
                {imageOptions.map((option) => (
                  <option
                    key={option.key}
                    value={option.key}
                    data-trigger-label={option.model.name || option.model.id}
                  >
                    {option.label}
                  </option>
                ))}
              </AppSelect>
              <AppSelect
                modal
                menuSide="top"
                className="chat-float-select"
                aria-label="生图分辨率"
                value={effectiveResolution}
                disabled={running}
                onChange={(event) =>
                  update({
                    ...data,
                    imageSkill: {
                      ...imageSkill,
                      resolution: event.target.value as ChatImageResolution
                    }
                  })
                }
              >
                {resolutionOptions.map((item) => (
                  <option value={item} key={item}>
                    {chatImageResolutionLabel(item)}
                  </option>
                ))}
              </AppSelect>
            </>
          )}
          <button
            type="button"
            className="chat-float-send"
            aria-label="发送消息"
            title="发送（Enter）"
            disabled={!canSend}
            onClick={() => void send()}
          >
            <Icon name="arrow-up" size={18} strokeWidth={2} />
          </button>
        </div>
      </footer>

      <input
        ref={fileInputRef}
        type="file"
        accept=".txt,.md,.json,.csv,.log,.xml,.html,.htm,.js,.ts,.py,.yaml,.yml,.png,.jpg,.jpeg,.webp,.gif,.pdf,.docx,.xlsx,.pptx"
        multiple
        hidden
        onChange={(event) => void handleFileUpload(event)}
      />

      {previewImage && (
        <div
          className="chat-float-preview"
          role="dialog"
          aria-label="图片预览"
          onClick={(event) => {
            if (event.target === event.currentTarget) setPreviewImage(null)
          }}
        >
          <header>
            <span className="chat-float-preview-name" title={previewImage.name}>
              {previewImage.name}
            </span>
            {project && (
              <button
                type="button"
                className="chat-float-preview-download"
                onClick={() => void downloadChatImage(project.id, previewImage)}
              >
                <Icon name="download" size={16} />
                下载
              </button>
            )}
            <button
              type="button"
              className="chat-float-iconbtn"
              aria-label="关闭图片预览"
              onClick={() => setPreviewImage(null)}
            >
              <Icon name="close" size={18} />
            </button>
          </header>
          {previewError ? (
            <p role="alert">图片无法读取，请检查项目文件</p>
          ) : (
            <img
              src={mediaUrl(previewImage.mediaPath)}
              alt={previewImage.name}
              onError={() => setPreviewError(true)}
            />
          )}
        </div>
      )}
    </div>,
    document.body
  )
}
