import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useValue, type Editor, type TLShapeId } from 'tldraw'
import type { ProjectMeta } from '@shared/types'
import { parseChatImageSkill, type ChatImageResolution } from '@shared/chat-image-skill'
import { chatInputContentHash } from '@shared/engine/chat-text-inputs'
import { CHAT_FEATURE_KEY, featureKeyOf } from '@shared/engine/models'
import {
  activeChatConversation,
  chatConversations,
  createChatConversation,
  editChatMessage,
  parseChat,
  renameChatConversation,
  prepareChatRegeneration,
  selectChatConversation,
  serializeChat,
  updateActiveChatConversation,
  updateChatDocuments,
  type ChatConversation,
  type ChatData
} from '../nodes/chatData'
import { runNodeManually } from '../engine/executor'
import { nodeLifetime } from '../engine/node-lifetime'
import { readNodeRunRecord } from '../engine/runRecord'
import { useTextModelState } from '../nodes/specs/bodies/shared'
import { useAppStore } from '../stores/app'
import { modelsByModality, useGatewayStore } from '../stores/gateway'
import { toast } from '../stores/toast'
import { guiWorkflowInputOptions } from '../stores/workflowInput'
import type { NodeCardShape } from './NodeCardShape'
import { importChatAttachments } from './chat-attachments'
import {
  chatImageResolutionAfterModelChange,
  chatImageResolutionOptions
} from './chat-image-resolution'
import { chatFailureKind, chatFailureNotice } from './chat-turn-failure'
import { chatVisionBlockReason, chatVisionWindowIsCompressed } from './chat-vision-readiness'
import { useChatSession } from './chat-session'
import { readConnectedNodeInputs } from './graph'
import { useComputedValue } from './use-computed-value'

type ChatInputSource = { title: string; available: boolean }

const EMPTY_CHAT_REPLY_MESSAGE = '模型没有返回可显示的内容，请检查图片输入能力和供应商响应'

function currentChatFailure(
  nodeRun: unknown,
  conversation: ChatConversation
): string | undefined {
  const record = readNodeRunRecord(nodeRun)
  if (
    record?.status !== 'failed' ||
    !record.error?.reason.trim() ||
    !record.finishedAt ||
    record.finishedAt < conversation.updatedAt
  )
    return undefined
  // The error only applies while the current turn is still the unanswered
  // user message. This keeps it out of completed and blank new sessions.
  if (conversation.messages.at(-1)?.role !== 'user') return undefined
  // Supplier errors can contain arbitrary remote text. The chat surface shows
  // only a fixed, safe explanation while full diagnostics stay in the run view.
  if (record.error.reason.startsWith('当前连接未启用图片输入')) {
    return '请检查对话所选连接和模型的图片输入设置。'
  }
  return record.error.reason === EMPTY_CHAT_REPLY_MESSAGE
    ? EMPTY_CHAT_REPLY_MESSAGE
    : '请查看节点运行记录，确认请求状态后再决定是否重试。'
}

function sameSources(before: ChatInputSource[], after: ChatInputSource[]): boolean {
  return (
    before.length === after.length &&
    before.every(
      (item, index) =>
        item.title === after[index].title && item.available === after[index].available
    )
  )
}

export interface ChatWorkbench extends ReturnType<typeof useChatSession> {
  project: ProjectMeta | null
  shape?: NodeCardShape
  data: ChatData
  activeConversation: ChatConversation
  messages: ChatData['messages']
  conversations: ChatConversation[]
  failureNotice: ReturnType<typeof chatFailureNotice>
  running: boolean
  model: ReturnType<typeof useTextModelState>
  featureKey: string
  imageOptions: ReturnType<typeof modelsByModality>
  imageSkill: ReturnType<typeof parseChatImageSkill>
  mode: 'image' | 'chat'
  resolutionOptions: ChatImageResolution[]
  effectiveResolution: ChatImageResolution
  sources: ChatInputSource[]
  failureMessage?: string
  inputRef: React.RefObject<HTMLTextAreaElement | null>
  fileInputRef: React.RefObject<HTMLInputElement | null>
  focusComposer(): void
  save(patch: Partial<ChatData>): void
  selectImageModel(modelKey: string): void
  handleFileUpload(files: File[]): Promise<void>
  removeDocument(index: number): void
  switchSession(id?: string): void
  renameSession(id: string, title: string): boolean
  send(): Promise<void>
  regenerateFrom(index: number): Promise<void>
  applyEdit(index: number, content: string): Promise<void>
}

function useSavedChat(text: string): ChatData {
  return useMemo(() => parseChat(text), [text])
}

/** Both workspaces own the same session draft. Model calls stay in the registered executor. */
export function useChatWorkbench(editor: Editor, shapeId: TLShapeId): ChatWorkbench {
  const project = useAppStore((state) => state.currentProject)
  const providers = useGatewayStore((state) => state.providers)
  const loaded = useGatewayStore((state) => state.loaded)
  // Store listeners are batched to the next animation frame. Subscribe to
  // this exact shape so a committed session and its draft are read together,
  // before another click/keystroke can act on the previous conversation.
  const shape = useValue('chat workbench node', () => editor.getShape<NodeCardShape>(shapeId), [
    editor,
    shapeId
  ])
  const text = shape?.props.text ?? ''
  const data = useSavedChat(text)
  const session = useChatSession(editor, shapeId, project?.id, shape ? data : null)
  const {
    draft,
    setDraft,
    draftImages,
    setDraftImages,
    importingAttachments,
    setImportingAttachments,
    latestEditable,
    cancelEdit
  } = session
  const activeConversation = activeChatConversation(data)
  const messages = activeConversation.messages
  const conversations = chatConversations(data)
  const [localRunning, setRunning] = useState(false)
  const running =
    localRunning ||
    readNodeRunRecord(shape?.meta?.nodeRun)?.status === 'running' ||
    ['queued', 'pending', 'running'].includes(shape?.props.exec ?? '')
  const featureKey = featureKeyOf(data, CHAT_FEATURE_KEY)
  const model = useTextModelState(data.modelKey, featureKey)
  const imageOptions = useMemo(
    () =>
      modelsByModality(providers, 'image').filter(
        (option) => !option.model.operations || option.model.operations.includes('image.generate')
      ),
    [providers]
  )
  const imageSkill = useMemo(() => parseChatImageSkill(data.imageSkill), [data.imageSkill])
  const mode = imageSkill.enabled ? session.sendMode : 'chat'
  const resolutionOptions = chatImageResolutionOptions(imageOptions, imageSkill.modelKey)
  const effectiveResolution = chatImageResolutionAfterModelChange(
    imageOptions,
    imageSkill.modelKey,
    imageSkill.resolution
  )
  // Only the displayed title and availability are reactive here. Connected
  // streaming/text changes that do not affect either field cause no extra render.
  // The executor still reads the actual in-text value from its port on every turn.
  const sources = useComputedValue(
    'chat direct source labels',
    () =>
      readConnectedNodeInputs(editor, shapeId)
        .filter((item) => item.targetPortId === 'in-text')
        .map((item) => ({
          title: item.sourceNodeName + ' · ' + item.sourcePortName,
          available:
            !!item.value &&
            (item.value.kind === 'text' || item.value.kind === 'markdown') &&
            !!item.value.text.trim()
        })),
    sameSources,
    [editor, shapeId]
  )

  const inputRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    const element = inputRef.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = Math.min(element.scrollHeight, 132) + 'px'
  }, [draft])
  function focusComposer(): void {
    const element = inputRef.current
    if (!element) return
    element.focus()
    element.setSelectionRange(element.value.length, element.value.length)
  }
  function update(next: ChatData): void {
    editor.updateShape({ id: shapeId, type: 'node-card', props: { text: serializeChat(next) } })
  }
  function save(patch: Partial<ChatData>): void {
    const current = latestEditable(false)
    if (current && !running) update({ ...current, ...patch })
  }
  function selectImageModel(modelKey: string): void {
    save({
      imageSkill: {
        ...imageSkill,
        modelKey,
        resolution: chatImageResolutionAfterModelChange(
          imageOptions,
          modelKey,
          imageSkill.resolution
        )
      }
    })
  }
  // Do not rewrite persisted resolution while providers are still loading.
  useEffect(() => {
    if (
      running ||
      !loaded ||
      !shape ||
      !imageSkill.enabled ||
      imageSkill.resolution === effectiveResolution ||
      !imageOptions.some((option) => option.key === imageSkill.modelKey)
    )
      return
    if (editor.getShape<NodeCardShape>(shapeId)?.props.text !== text) return
    editor.updateShape({
      id: shapeId,
      type: 'node-card',
      props: {
        text: serializeChat({
          ...data,
          imageSkill: { ...imageSkill, resolution: effectiveResolution }
        })
      }
    })
  }, [
    running,
    loaded,
    shape,
    imageSkill,
    effectiveResolution,
    imageOptions,
    editor,
    shapeId,
    text,
    data
  ])

  async function handleFileUpload(files: File[]): Promise<void> {
    if (importingAttachments || running || !files.length) return
    setImportingAttachments(true)
    try {
      const { documents, images } = await importChatAttachments(
        files,
        project?.id,
        draftImages.length
      )
      const current = latestEditable(false)
      if (!current) {
        if (documents.length || images.length) toast('对话已变化，请重新添加附件')
        return
      }
      if (documents.length) {
        update(updateChatDocuments(current, [...(current.documents ?? []), ...documents]))
      }
      if (images.length) setDraftImages((prev) => [...prev, ...images])
    } finally {
      setImportingAttachments(false)
    }
  }
  function removeDocument(index: number): void {
    const current = latestEditable(false)
    if (current && !importingAttachments && !running)
      update(
        updateChatDocuments(
          current,
          (current.documents ?? []).filter((_, i) => i !== index)
        )
      )
  }
  function switchSession(id?: string): void {
    const current = latestEditable(false)
    if (!current || running || importingAttachments) return
    update(id ? selectChatConversation(current, id) : createChatConversation(current))
    focusComposer()
  }
  function renameSession(id: string, title: string): boolean {
    const current = latestEditable(false)
    if (!current || running || importingAttachments) return false
    const next = renameChatConversation(current, id, title)
    if (!next) return false
    if (next !== current) update(next)
    return true
  }
  async function execute(next: ChatData, clearDraft = false): Promise<void> {
    if (!project) return toast('项目未就绪')
    if (running || importingAttachments) return
    const pending = next.messages.at(-1)
    if (pending?.intent === 'image') {
      if (
        !imageSkill.enabled ||
        !imageOptions.length ||
        (imageSkill.modelKey && !imageOptions.some((entry) => entry.key === imageSkill.modelKey))
      )
        return toast('请启用生图技能并选择可用的图片模型')
      if (pending.images?.length)
        return toast('图片附件可在对话模式中分析，生图模式暂不支持图片附件')
    } else if (!model.option) return toast(model.reason || '正在读取对话模型，请稍后重试')
    if (pending?.intent !== 'image') {
      const reason = chatVisionBlockReason(
        next.messages,
        model.option?.model,
        chatVisionWindowIsCompressed(next)
      )
      if (reason) return toast(reason)
    }
    const isCurrentNode = nodeLifetime(editor, shapeId)
    const original = editor.getShape<NodeCardShape>(shapeId)?.props.text
    if (original === undefined) return
    update(next)
    if (clearDraft) {
      setDraft('')
      setDraftImages([])
    }
    setRunning(true)
    let accepted = false
    let declinedPaidRerun = false
    let failure: ReturnType<typeof chatFailureKind> | undefined
    try {
      const result = await runNodeManually(
        editor,
        project.id,
        providers,
        shapeId,
        undefined,
        undefined,
        undefined,
        guiWorkflowInputOptions
      )
      accepted = result.status === 'done'
      // Declining the mandatory result-check dialog is a deliberate decision not to submit.
      // Do not overwrite the earlier provider failure with a synthetic cancellation.
      declinedPaidRerun =
        result.status === 'skipped' &&
        result.reason?.startsWith('原任务可能已经提交或计费。') === true
      if (!accepted && !declinedPaidRerun) failure = chatFailureKind(result.reason ?? '')
    } catch (error) {
      failure = chatFailureKind(error instanceof Error ? error.message : '')
    } finally {
      setRunning(false)
      // Rejecting an edit/retry before the provider starts must not destroy
      // later turns. Only restore an unchanged pending branch of this exact node.
      if (
        !accepted &&
        (!clearDraft || declinedPaidRerun) &&
        isCurrentNode() &&
        useAppStore.getState().currentProject?.id === project.id &&
        editor.getShape<NodeCardShape>(shapeId)?.props.text === serializeChat(next)
      ) {
        // The original revision is live again; its edit draft becomes visible.
        editor.updateShape({ id: shapeId, type: 'node-card', props: { text: original } })
        if (clearDraft && declinedPaidRerun) {
          // This exact newly entered turn was never sent or billed. Restore its original draft.
          setDraft(draft)
          setDraftImages(draftImages)
        }
      } else if (!clearDraft) {
        // The confirmed turn was kept. cancelEdit only clears this exact draft,
        // not a later edit made in another window or conversation.
        cancelEdit()
      }
      if (failure && isCurrentNode() && useAppStore.getState().currentProject?.id === project.id) {
        const latest = editor.getShape<NodeCardShape>(shapeId)
        if (latest) {
          const latestData = parseChat(latest.props.text)
          const requested = activeChatConversation(next)
          const displayed = activeChatConversation(latestData)
          const retryIndex = requested.messages.length - 1
          const requestMessage = requested.messages[retryIndex]
          const now = displayed.messages[retryIndex]
          // Preserve the original edit/retry branch on rejection. Only offer a retry when the
          // intended user message (including its attachment identity) is still the shown turn.
          const sameUserTurn =
            now?.role === 'user' &&
            now.content === requestMessage?.content &&
            JSON.stringify(now.images ?? []) === JSON.stringify(requestMessage.images ?? [])
          if (displayed.id === requested.id && (sameUserTurn || latest.props.text === original)) {
            editor.updateShape({
              id: shapeId,
              type: 'node-card',
              meta: {
                chatTurnFailure: {
                  sessionId: displayed.id,
                  revision: displayed.updatedAt,
                  kind: failure,
                  retryIndex: sameUserTurn ? retryIndex : -1
                }
              }
            })
          }
        }
      }
    }
  }
  async function send(): Promise<void> {
    if (!draft.trim() || running || importingAttachments || session.editingIndex !== null) return
    const current = latestEditable(false)
    if (!current) return toast('对话已变化，请重试')
    const content = draft.trim()
    // Persist only user input; never paste upstream text into the message, title or next turn.
    const titled =
      !messages.length && /^新会话\s*\d*$/.test(activeConversation.title)
        ? {
            ...current,
            conversations: current.conversations?.map((conversation) =>
              conversation.id === activeConversation.id
                ? { ...conversation, title: content.slice(0, 22) }
                : conversation
            )
          }
        : current
    await execute(
      updateActiveChatConversation(titled, [
        ...messages,
        {
          role: 'user',
          content,
          ...(draftImages.length ? { images: draftImages } : {}),
          ...(mode === 'image' ? { intent: 'image' as const } : {})
        }
      ]),
      true
    )
  }
  async function regenerateFrom(index: number): Promise<void> {
    if (running || importingAttachments) return
    const current = latestEditable(false)
    if (!current) return toast('对话已变化，请重试')
    const next =
      messages[index]?.role === 'assistant'
        ? prepareChatRegeneration(current, index)
        : updateActiveChatConversation(current, messages.slice(0, index + 1), '')
    if (!next) return toast('未找到可用于重新生成的上一条用户消息')
    const refs = next.messages.at(-1)?.inputRefs
    if (refs?.length) {
      // Cheap preflight only: the executor independently checks exact asset and
      // version provenance from the real ContractInputMap at dispatch time.
      const connected = readConnectedNodeInputs(editor, shapeId).filter(
        (item) =>
          item.targetPortId === 'in-text' &&
          item.value &&
          (item.value.kind === 'text' || item.value.kind === 'markdown') &&
          item.value.text.trim()
      )
      if (connected.length !== refs.length) return toast('上游引用已变更，请确认当前输入后重新发送')
      for (const [i, ref] of refs.entries()) {
        const { sourceNodeId, sourcePortId, value } = connected[i]
        if (
          sourceNodeId !== ref.nodeId ||
          sourcePortId !== ref.portId ||
          !value ||
          (value.kind !== 'text' && value.kind !== 'markdown') ||
          (await chatInputContentHash(value.text)) !== ref.contentHash
        )
          return toast('上游引用已变更，请确认当前输入后重新发送')
      }
      if (!latestEditable(false) || editor.getShape<NodeCardShape>(shapeId)?.props.text !== text)
        return toast('对话已变化，请重试')
    }
    await execute(next)
  }
  async function applyEdit(index: number, content: string): Promise<void> {
    const current = latestEditable()
    // A stale click or a confirmation that outlived its session must neither
    // submit nor erase the source session's independently-owned draft.
    if (!current || current.messages[index]?.role !== 'user') return toast('对话已变化，请重新编辑')
    const next = editChatMessage(current, index, content)
    if (next) await execute(next)
  }
  return {
    ...session,
    project,
    shape,
    data,
    activeConversation,
    messages,
    conversations,
    failureNotice: chatFailureNotice(shape?.meta.chatTurnFailure, activeConversation),
    running,
    failureMessage: currentChatFailure(shape?.meta?.nodeRun, activeConversation),
    model,
    featureKey,
    imageOptions,
    imageSkill,
    mode,
    resolutionOptions,
    effectiveResolution,
    sources,
    inputRef,
    fileInputRef,
    focusComposer,
    save,
    selectImageModel,
    handleFileUpload,
    removeDocument,
    switchSession,
    renameSession,
    send,
    regenerateFrom,
    applyEdit
  }
}
