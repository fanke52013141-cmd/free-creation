import { ReasoningEffortSchema } from '@free-creation/model-contracts'
// 聊天数据解析（从 renderer/nodes/chatData.ts 移入共享层，纯函数无环境依赖）
import type { ChatMessage } from '../types'
import { parseChatImageSkill, type ChatImageSkillSettings } from '../chat-image-skill'

export interface ChatDocument {
  name: string
  content: string
}

/**
 * A conversation is deliberately part of the node text rather than a separate
 * application store.  That keeps the currently selected conversation, its
 * history and its output reproducible when a project is reopened or exported.
 */
export type ChatOutputPolicy =
  | { mode: 'auto'; sessionId: string; versionId: string }
  | { mode: 'frozen'; sessionId: string; versionId: string; index: number; content: string }

/** Read only the new per-session record. Old delivery fields never grant output authority. */
function outputPolicyFrom(value: unknown, owner: string): ChatOutputPolicy | undefined {
  if (!value || typeof value !== 'object') return undefined
  const p = value as Record<string, unknown>
  if (p.sessionId !== owner || typeof p.versionId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(p.versionId)) return undefined
  const ref = { sessionId: owner, versionId: p.versionId }
  if (p.mode === 'auto') return { mode: 'auto', ...ref }
  if (p.mode === 'frozen' && typeof p.index === 'number' && Number.isSafeInteger(p.index) &&
      p.index >= 0 && typeof p.content === 'string' && p.content.trim())
    return { mode: 'frozen', ...ref, index: p.index, content: p.content }
  return undefined
}

export interface ChatConversation {
  outputPolicy?: ChatOutputPolicy
  id: string
  title: string
  messages: ChatMessage[]
  summary?: string
  documents?: ChatDocument[]
  createdAt: number
  updatedAt: number
}

export interface ChatData {
  system: string
  modelKey: string
  messages: ChatMessage[]
  temperature: number
  maxTokens: number
  /** 推理模型的思考强度；普通模型会忽略此配置。 */
  reasoningEffort?: import('@free-creation/model-contracts').ReasoningEffort | 'default'
  documents?: ChatDocument[]
  summary?: string
  autoCompress?: boolean
  /** Optional because pre-session chat nodes stored only `messages`. */
  conversations?: ChatConversation[]
  activeConversationId?: string
  imageSkill?: ChatImageSkillSettings
}

const EMPTY_CHAT: ChatData = {
  system: '',
  modelKey: '',
  messages: [],
  temperature: 0.7,
  maxTokens: 4096,
  reasoningEffort: 'high',
  documents: [],
  summary: '',
  autoCompress: true
}

const LEGACY_CONVERSATION_ID = 'legacy-current'

function documentsFrom(value: unknown): ChatDocument[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((document) =>
    document && typeof document.name === 'string' && typeof document.content === 'string'
      ? [{ name: document.name as string, content: document.content as string }]
      : []
  )
}

function metadataFrom(message: Record<string, unknown>): Partial<ChatMessage> {
  if (message.role === 'user') {
    const inputRefs = Array.isArray(message.inputRefs)
      ? message.inputRefs.flatMap((ref) => {
          if (
            !ref ||
            typeof ref.nodeId !== 'string' ||
            typeof ref.portId !== 'string' ||
            typeof ref.runId !== 'string' ||
            typeof ref.contentHash !== 'string' ||
            !/^sha256:[0-9a-f]{64}$/i.test(ref.contentHash)
          )
            return []
          return [
            {
              nodeId: ref.nodeId,
              portId: ref.portId,
              runId: ref.runId,
              ...(typeof ref.assetId === 'string' ? { assetId: ref.assetId } : {}),
              ...(typeof ref.versionId === 'string' ? { versionId: ref.versionId } : {}),
              contentHash: ref.contentHash
            }
          ]
        })
      : []
    return inputRefs.length ? { inputRefs } : {}
  }
  const agentSteps = Array.isArray(message.agentSteps)
    ? message.agentSteps.flatMap((step) =>
        step && typeof step.name === 'string' && ['running', 'done', 'failed'].includes(step.status)
          ? [{ name: step.name.slice(0, 160), status: step.status }]
          : []
      )
    : []
  return {
    ...(agentSteps.length ? { agentSteps } : {}),
    ...(message.completion === 'streaming' || message.completion === 'complete'
      ? { completion: message.completion }
      : {})
  }
}

function messagesFrom(value: unknown): ChatMessage[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((message) => message !== null && typeof message === 'object')
    .map(
      (message) =>
        message as {
          role?: unknown
          content?: unknown
          reasoning?: unknown
          intent?: unknown
          images?: unknown
        }
    )
    .filter(
      (
        message
      ): message is {
        role: 'user' | 'assistant'
        content: string
        reasoning?: unknown
        intent?: unknown
        images?: unknown
      } =>
        (message.role === 'user' || message.role === 'assistant') &&
        typeof message.content === 'string'
    )
    .map((message) => ({
      ...metadataFrom(message),
      role: message.role,
      content: message.content,
      ...(message.role === 'user' && message.intent === 'image'
        ? { intent: 'image' as const }
        : {}),
      ...(Array.isArray(message.images)
        ? {
            images: message.images.flatMap((item: unknown) => {
              if (!item || typeof item !== 'object') return []
              const image = item as Record<string, unknown>
              if (
                typeof image.mediaId !== 'string' ||
                !image.mediaId ||
                typeof image.mediaPath !== 'string' ||
                !(
                  /^projects\/[^/]+\/media\/[^/]+$/.test(image.mediaPath) ||
                  (image.mediaPath.length <= 2 * 1024 * 1024 &&
                    /^data:image\/(png|jpeg|webp|gif);base64,[a-zA-Z0-9+/=]+$/.test(
                      image.mediaPath
                    ))
                ) ||
                typeof image.mime !== 'string' ||
                !image.mime.startsWith('image/')
              )
                return []
              return [
                {
                  mediaId: image.mediaId,
                  mediaPath: image.mediaPath,
                  name: typeof image.name === 'string' ? image.name : '生成图片',
                  mime: image.mime
                }
              ]
            })
          }
        : {}),
      ...(typeof message.reasoning === 'string' && message.reasoning.trim()
        ? { reasoning: message.reasoning }
        : {})
    }))
}

function conversationsFrom(value: unknown): ChatConversation[] {
  if (!Array.isArray(value)) return []
  const ids = new Set<string>()
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const conversation = item as Record<string, unknown>
    if (
      typeof conversation.id !== 'string' ||
      !conversation.id ||
      ids.has(conversation.id) ||
      typeof conversation.title !== 'string'
    ) {
      return []
    }
    ids.add(conversation.id)
    const outputPolicy = outputPolicyFrom(conversation.outputPolicy, conversation.id)
    return [
      {
        id: conversation.id,
        ...(outputPolicy ? { outputPolicy } : {}),
        title: conversation.title || '未命名会话',
        messages: messagesFrom(conversation.messages),
        ...(Array.isArray(conversation.documents)
          ? { documents: documentsFrom(conversation.documents) }
          : {}),
        ...(typeof conversation.summary === 'string' && conversation.summary.trim()
          ? { summary: conversation.summary }
          : {}),
        createdAt: typeof conversation.createdAt === 'number' ? conversation.createdAt : 0,
        updatedAt: typeof conversation.updatedAt === 'number' ? conversation.updatedAt : 0
      }
    ]
  })
}

/** 兼容旧画布中保存的聊天配置，损坏内容安全降级为空会话。 */
export function parseChat(text: string): ChatData {
  try {
    const value = JSON.parse(text) as Record<string, unknown>
    if (typeof value !== 'object' || value === null || !Array.isArray(value.messages)) {
      return { ...EMPTY_CHAT }
    }
    const messages = messagesFrom(value.messages)
    const documents = documentsFrom(value.documents)
    const conversations = conversationsFrom(value.conversations)
    const activeConversationId =
      typeof value.activeConversationId === 'string' &&
      conversations.some((conversation) => conversation.id === value.activeConversationId)
        ? value.activeConversationId
        : conversations[0]?.id
    const activeConversation = conversations.find(
      (conversation) => conversation.id === activeConversationId
    )
    // 兼容旧画布：全局文档只归迁移时的活动会话，不向其他会话广播。
    if (activeConversation && !conversations.some((item) => item.documents !== undefined)) {
      activeConversation.documents = documents
    }
    return {
      system: typeof value.system === 'string' ? value.system : '',
      modelKey: typeof value.modelKey === 'string' ? value.modelKey : '',
      // Keep top-level fields in sync with the active conversation.  They are
      // the established executor format and retain compatibility for current
      // canvases that have not created a second conversation yet.
      messages: activeConversation?.messages ?? messages,
      temperature: typeof value.temperature === 'number' ? value.temperature : 0.7,
      maxTokens: typeof value.maxTokens === 'number' ? value.maxTokens : 4096,
      reasoningEffort: value.reasoningEffort === 'default' ? 'default' : ReasoningEffortSchema.safeParse(value.reasoningEffort).data ?? 'high',
      documents: activeConversation ? (activeConversation.documents ?? []) : documents,
      summary: activeConversation
        ? (activeConversation.summary ?? '')
        : typeof value.summary === 'string'
          ? value.summary
          : '',
      autoCompress: typeof value.autoCompress === 'boolean' ? value.autoCompress : true,
      imageSkill: parseChatImageSkill(value.imageSkill),
      ...(conversations.length ? { conversations, activeConversationId } : {})
    }
  } catch {
    return { ...EMPTY_CHAT }
  }
}

/** Returns the active conversation without forcing legacy nodes into a new schema. */
export function activeChatConversation(data: ChatData): ChatConversation {
  const active = data.conversations?.find(
    (conversation) => conversation.id === data.activeConversationId
  )
  return (
    active ?? {
      id: LEGACY_CONVERSATION_ID,
      title: '当前会话',
      messages: data.messages,
      documents: data.documents ?? [],
      ...(data.summary?.trim() ? { summary: data.summary } : {}),
      createdAt: 0,
      updatedAt: 0
    }
  )
}

/** Provides menu data; legacy nodes appear as one normal, non-destructive conversation. */
export function chatConversations(data: ChatData): ChatConversation[] {
  return data.conversations?.length ? data.conversations : [activeChatConversation(data)]
}

function sessionized(data: ChatData): ChatData {
  if (data.conversations?.length) return data
  const legacy = activeChatConversation(data)
  return { ...data, conversations: [legacy], activeConversationId: legacy.id }
}

/** Switches the active session and mirrors it to the executor's established fields. */
export function selectChatConversation(data: ChatData, id: string): ChatData {
  const normalized = sessionized(data)
  const conversation = normalized.conversations?.find((item) => item.id === id)
  if (!conversation) return normalized
  return {
    ...normalized,
    activeConversationId: conversation.id,
    messages: conversation.messages,
    documents: conversation.documents ?? [],
    summary: conversation.summary ?? ''
  }
}

/** Writes active messages once, ensuring the session and executor view cannot diverge. */
export function updateActiveChatConversation(
  data: ChatData,
  messages: ChatMessage[],
  summary = data.summary ?? '',
  now = Date.now()
): ChatData {
  const normalized = sessionized(data)
  const activeId = normalized.activeConversationId ?? normalized.conversations?.[0]?.id
  const conversations = (normalized.conversations ?? []).map((conversation) =>
    conversation.id === activeId
      ? {
          ...conversation,
          messages,
          documents: data.documents ?? [],
          ...(summary.trim() ? { summary } : {}),
          ...(summary.trim() ? {} : { summary: undefined }),
          updatedAt: Math.max(now, conversation.updatedAt + 1)
        }
      : conversation
  )
  return {
    ...normalized,
    messages,
    summary,
    conversations,
    activeConversationId: activeId
  }
}

/** Starts a blank session while retaining every existing conversation in node text. */
export function createChatConversation(data: ChatData, now = Date.now()): ChatData {
  const normalized = sessionized(data)
  const existing = normalized.conversations ?? []
  let suffix = 1
  let id = `chat-${now}`
  while (existing.some((conversation) => conversation.id === id)) id = `chat-${now}-${suffix++}`
  const conversation: ChatConversation = {
    id,
    title: `新会话 ${existing.length + 1}`,
    messages: [],
    documents: [],
    createdAt: now,
    updatedAt: now
  }
  return {
    ...normalized,
    messages: [],
    documents: [],
    summary: '',
    conversations: [...existing, conversation],
    activeConversationId: id
  }
}

/**
 * Editing any message starts a new context branch: retain that message and
 * discard the following turns.  Compression summaries are cleared because they
 * may contain wording from a now-invalid branch.
 */
export function editChatMessage(
  data: ChatData,
  index: number,
  content: string,
  now = Date.now()
): ChatData | null {
  const messages = activeChatConversation(data).messages
  if (index < 0 || index >= messages.length || !content.trim()) return null
  const next = messages.slice(0, index + 1)
  const previous = next[index]
  // Reasoning is an immutable model-originated artifact. Once an assistant
  // message is manually edited it no longer describes that message, so do not
  // misrepresent it as real model reasoning.
  next[index] =
    previous.role === 'assistant'
      ? { role: 'assistant', content: content.trim() }
      : { ...previous, content: content.trim(), inputRefs: undefined }
  return updateActiveChatConversation(data, next, '', now)
}

/**
 * Regeneration always restarts from the user turn that produced the assistant
 * reply.  The executor then sees a pending user message and owns model calls.
 */
export function prepareChatRegeneration(
  data: ChatData,
  assistantIndex: number,
  now = Date.now()
): ChatData | null {
  const messages = activeChatConversation(data).messages
  if (messages[assistantIndex]?.role !== 'assistant') return null
  let userIndex = assistantIndex - 1
  while (userIndex >= 0 && messages[userIndex]?.role !== 'user') userIndex -= 1
  if (userIndex < 0) return null
  return updateActiveChatConversation(data, messages.slice(0, userIndex + 1), '', now)
}

/** 文档和消息属于同一会话，跨会话结果写入前由 sameChatSession 同时校验。 */
export function updateChatDocuments(data: ChatData, documents: ChatDocument[]): ChatData {
  return updateActiveChatConversation({ ...data, documents }, activeChatConversation(data).messages)
}

export function renameChatConversation(
  data: ChatData,
  sessionId: string,
  title: string
): ChatData | null {
  const name = title.trim()
  const conversations = chatConversations(data)
  const conversation = conversations.find(item => item.id === sessionId)
  if (!name || name.length > 120 || !conversation) return null
  if (name === conversation.title) return data
  return {
    ...data,
    conversations: conversations.map(item => item.id === sessionId
      ? { ...item, title: name, updatedAt: Math.max(Date.now(), item.updatedAt + 1) }
      : item)
  }
}

export function isCompletedChatReply(message?: ChatMessage): boolean {
  return (
    message?.role === 'assistant' &&
    message.completion !== 'streaming' &&
    !message.agentSteps?.some((step) => step.status === 'running') &&
    !!message.content.trim()
  )
}

export type ChatOutputChange =
  | { action: 'chat.output.freeze'; sessionId: string; index: number; expectedUpdatedAt: number; expectedVersion: string | null }
  | { action: 'chat.output.auto'; sessionId: string; expectedVersion: string }

/** GUI and graph.patch use the same CAS on the currently selected conversation.
 * Keep policy revisions separate from message revisions: switching the output during
 * generation must neither overwrite the snapshot nor invalidate the incoming reply.
 * Auto keeps a fresh token, so a delayed pre-freeze request cannot replay after thaw.
 */
export function changeChatOutput(data: ChatData, change: ChatOutputChange): ChatData | null {
  const active = activeChatConversation(data)
  const prior = active.outputPolicy
  if (active.id !== change.sessionId || (prior?.versionId ?? null) !== change.expectedVersion) return null
  let policy: ChatOutputPolicy
  if (change.action === 'chat.output.freeze') {
    const message = active.messages[change.index]
    if (active.updatedAt !== change.expectedUpdatedAt || !Number.isSafeInteger(change.index) ||
        !message || !isCompletedChatReply(message)) return null
    policy = { mode: 'frozen', sessionId: active.id, versionId: crypto.randomUUID(),
      index: change.index, content: message.content }
  } else {
    if (prior?.mode !== 'frozen') return null
    policy = { mode: 'auto', sessionId: active.id, versionId: crypto.randomUUID() }
  }
  const normalized = sessionized(data)
  return { ...normalized, conversations: normalized.conversations!.map(item =>
    item.id === active.id ? { ...item, outputPolicy: policy } : item) }
}

/** Only an explicit, same-session snapshot replaces the default latest completed answer. */
export function chatOutputText(data: ChatData): string {
  const session = activeChatConversation(data)
  if (session.outputPolicy?.mode === 'frozen') return session.outputPolicy.content
  return session.messages.slice().reverse().find(isCompletedChatReply)?.content ?? ''
}

export function serializeChat(data: ChatData): string {
  return JSON.stringify(data)
}

/** Compare the immutable original session, including message order, content and version. */
export function sameChatSession(left: ChatConversation, right: ChatConversation): boolean {
  return (
    left.id === right.id &&
    left.updatedAt === right.updatedAt &&
    left.createdAt === right.createdAt &&
    left.summary === right.summary &&
    JSON.stringify(left.documents ?? []) === JSON.stringify(right.documents ?? []) &&
    JSON.stringify(left.messages) === JSON.stringify(right.messages)
  )
}

/**
 * A stream is a patch to its originating conversation, not a document replacement.
 * expectedText is the previous executor snapshot, never a noisy copy of unrelated
 * conversations. A same-session edit or deletion ends the stream's write authority.
 */
export function mergeChatReply(
  currentText: string,
  expectedText: string,
  incomingText: string
): string | null {
  if (currentText === expectedText) return incomingText
  const expected = parseChat(expectedText)
  const origin = activeChatConversation(expected)
  const current = parseChat(currentText)
  const target = chatConversations(current).find((session) => session.id === origin.id)
  if (!target || !sameChatSession(origin, target)) return null
  const patch = parseChat(incomingText)
  const reply = activeChatConversation(patch)
  if (reply.id !== origin.id) return null
  const selectedId = activeChatConversation(current).id
  const merged = updateActiveChatConversation(
    selectChatConversation(current, origin.id),
    reply.messages,
    reply.summary ?? '',
    reply.updatedAt
  )
  return serializeChat(
    selectChatConversation(
      {
        ...merged,
        modelKey: expected.modelKey === current.modelKey ? patch.modelKey : current.modelKey
      },
      selectedId
    )
  )
}

/** Only strip declared attachment fields. Ordinary chat prose and configuration are not media. */
export function withoutChatAttachments(nodeType: string, text: string): string {
  if (nodeType !== 'chat' || !text || !text.includes('"images"')) return text
  try {
    const data = JSON.parse(text)
    const clear = (messages: unknown): void => {
      if (!Array.isArray(messages)) return
      for (const message of messages) {
        if (message && typeof message === 'object') delete message.images
      }
    }
    clear(data?.messages)
    if (Array.isArray(data?.conversations)) {
      for (const conversation of data.conversations) clear(conversation?.messages)
    }
    return JSON.stringify(data)
  } catch {
    return text
  }
}

export function templateWithoutChatAttachments(node: unknown): unknown {
  if (!node || typeof node !== 'object') return node
  const entry = node as Record<string, unknown>
  if (entry.nodeType !== 'chat' || typeof entry.text !== 'string') return node
  return { ...entry, text: withoutChatAttachments('chat', entry.text) }
}
