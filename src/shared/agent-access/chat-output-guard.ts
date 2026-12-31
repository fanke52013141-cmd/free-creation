import { chatConversations, parseChat } from '../engine/chat-data'
import type { GraphPatchOp } from './graph-ops'

/** Generic graph edits may update ordinary chat settings, not history or output
 * authority. Compare against the actual node (including same-batch duplicates).
 * Typed chat.patch remains the only external path that changes these records. */
export function chatBodySettingsOnly(previous: string, next: string): boolean {
  if (previous === next) return true
  const signature = (text: string): string => {
    const chat = parseChat(text)
    return JSON.stringify([chat.activeConversationId ?? null, chatConversations(chat)])
  }
  if (next) {
    try {
      const raw = JSON.parse(next)
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.messages)) return false
      if ('delivery' in raw || 'outputPolicy' in raw ||
          (raw.conversations !== undefined && !Array.isArray(raw.conversations))) return false
      const sessions = [raw, ...(raw.conversations ?? [])]
      if (sessions.some(s => !s || !Array.isArray(s.messages) ||
          s.messages.some((m: unknown) => !m || typeof m !== 'object' || 'deliveryVersion' in m))) return false
    } catch { return false }
  }
  return signature(previous) === signature(next)
}

export function chatBodyEditIssue(
  nodes: ReadonlyArray<{id:string;type:string;content?:{kind:string;text?:string}}>,
  ops: readonly GraphPatchOp[]
): number | undefined {
  if (!ops.some(op => (op.action === 'node.create' || op.action === 'node.update') && op.text !== undefined)) return undefined
  const records = new Map(nodes.map(n => [n.id,{ type:n.type,text:n.content?.text ?? '' }]))
  for (const [i, op] of ops.entries()) {
    if (op.action === 'node.duplicate' && op.ref) {
      const source = records.get(op.nodeId)
      if (source) records.set(op.ref, {...source})
    } else if (op.action === 'node.create' || op.action === 'node.update') {
      const record = op.action === 'node.create' ? {type:op.nodeType,text:''} : records.get(op.nodeId)
      if (!record) continue
      if (record.type === 'chat' && op.text !== undefined && !chatBodySettingsOnly(record.text,op.text)) return i
      if (op.text !== undefined) record.text = op.text
      if (op.action === 'node.create' && op.ref) records.set(op.ref,record)
    }
  }
  return undefined
}
