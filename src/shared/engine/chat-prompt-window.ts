/** Applied after currentChatRequest has removed partial replies and assistant-only image previews. */
export function chatPromptWindow<T extends { role: string; images?: readonly unknown[] }>(
  messages: T[], compressed: boolean
): T[] {
  return compressed && messages.some((m) => m.role === 'user' && m.images?.length)
    ? messages.slice(-40) : messages
}
