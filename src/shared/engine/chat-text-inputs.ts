import type { ChatInputReference, ChatMessage } from '../types'
import { TEXT_MERGE_SEPARATOR } from './helpers'
import type { ContractInputMap } from './inputs'

export async function chatInputContentHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return (
    'sha256:' + Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, '0')).join('')
  )
}

/** Only explicitly wired text. Keep immutable provenance, not a copy per conversation turn. */
export async function chatTextInputs(inputs: ContractInputMap): Promise<{
  text: string
  refs: ChatInputReference[]
}> {
  const refs: ChatInputReference[] = []
  const parts: string[] = []
  const keys = new Set<string>()
  for (const packet of inputs.get('in-text') ?? []) {
    if (packet.value.kind !== 'text' && packet.value.kind !== 'markdown') continue
    const text = packet.value.text
    if (!text.trim()) continue
    const { nodeId, portId, runId, assetId, versionId } = packet.source
    const ref: ChatInputReference = {
      nodeId,
      portId,
      runId,
      ...(assetId ? { assetId } : {}),
      ...(versionId ? { versionId } : {}),
      contentHash: await chatInputContentHash(text)
    }
    const key = JSON.stringify(ref)
    if (keys.has(key)) continue
    keys.add(key)
    refs.push(ref)
    parts.push(text)
  }
  return { text: parts.join(TEXT_MERGE_SEPARATOR).trim(), refs }
}

/** Never serialize UI state, tool traces, partial replies or archived assistant images. */
export function currentChatRequest(
  history: ChatMessage[],
  upstream: string,
  purpose: 'user' | 'port' | 'summary'
): ChatMessage[] {
  const legacyPrefix = upstream + TEXT_MERGE_SEPARATOR
  return history.flatMap((message, index) => {
    if (message.completion === 'streaming') return []
    const { role, images } = message
    let content = message.content
    if (role === 'user' && upstream) {
      const reply = history[index + 1]
      if (purpose !== 'summary' && index === history.length - 1) {
        if (purpose === 'port' || !content) content = upstream
        else if (content !== upstream && !content.startsWith(legacyPrefix))
          content = legacyPrefix + content
      } else if (
        !message.inputRefs?.length &&
        !message.intent &&
        !images?.length &&
        reply?.role === 'assistant' &&
        reply.completion === undefined
      ) {
        // The old client stored a bare port value or prepended it to a question.
        // Reuse only the exact, still-connected material in the transient model
        // view. A new turn, marked reply, attachment or unpaired user stays intact.
        if (content === upstream) content = '（该轮用户正文与当前上游文本完全相同）'
        else if (content.startsWith(legacyPrefix)) content = content.slice(legacyPrefix.length)
      }
    }
    return [{ role, content, ...(role === 'user' && images?.length ? { images } : {}) }]
  })
}
