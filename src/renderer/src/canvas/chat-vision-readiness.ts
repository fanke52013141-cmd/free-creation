import type { ChatMessage, GatewayModelInfo } from '@shared/types'
import { activeChatConversation, type ChatData } from '@shared/engine/chat-data'
import { chatPromptWindow } from '@shared/engine/chat-prompt-window'

export function chatVisionWindowIsCompressed(data: ChatData): boolean {
  return !!(data.autoCompress &&
    (activeChatConversation(data).summary ?? (data.conversations?.length ? '' : data.summary)))
}

type MessageShape = Pick<ChatMessage, 'role' | 'images' | 'completion'>

/** A negative hint only. The main process still verifies the current model/account and project assets. */
export function chatVisionImageSource(messages: MessageShape[], compressed = false): 'current' | 'history' | null {
  const visible = messages.filter(m => m.completion !== 'streaming')
  const effective = chatPromptWindow(visible, compressed)
  if (effective.slice(0, -1).some(m => m.role === 'user' && m.images?.length)) return 'history'
  const last = effective.at(-1)
  return last?.role === 'user' && last.images?.length ? 'current' : null
}
export function chatVisionBlockReason(
  messages: MessageShape[],
  model: Pick<GatewayModelInfo, 'verifiedImageInput'> | null | undefined,
  compressed = false
): string {
  if (!model || model.verifiedImageInput === true) return ''
  const source = chatVisionImageSource(messages, compressed)
  if (source === 'history') return '本次会话的历史中含有图片。请切换到已验证识图的模型，或新建会话只聊文字。'
  if (source === 'current') return '当前模型未验证识图。请切换到已验证识图的模型，或移除本次图片。'
  return ''
}
