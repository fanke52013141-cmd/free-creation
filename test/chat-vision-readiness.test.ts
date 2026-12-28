import { describe, expect, it } from 'vitest'
import type { ChatMessage, GatewayModelInfo } from '../src/shared/types'
import { chatVisionBlockReason, chatVisionWindowIsCompressed } from '../src/renderer/src/canvas/chat-vision-readiness'
import { chatPromptWindow } from '../src/shared/engine/chat-prompt-window'
import { parseChat } from '../src/shared/engine/chat-data'

const image = { mediaId: 'local-fixture', mediaPath: 'media/fixture.png', mime: 'image/png', name: 'pic' }
const withImage: ChatMessage = { role: 'user', content: '这是什么？', images: [image] }
const plain: ChatMessage = { role: 'user', content: '你好' }
const text: GatewayModelInfo = { id: 'same-name', modality: 'text', operations: ['text.generate'] }
const vision: GatewayModelInfo = { ...text, verifiedImageInput: true }

describe('image question preflight agrees with actual outbound history', () => {
  it('blocks attached questions on models without image input; keeps ordinary text working', () => {
    expect(chatVisionBlockReason([withImage], text)).toContain('移除本次图片')
    expect(chatVisionBlockReason([plain], text)).toBe('')
    expect(chatVisionBlockReason([withImage], vision)).toBe('')
    expect(chatVisionBlockReason([withImage], { ...text, declaredImageInput: true })).toBe('')
    expect(chatVisionBlockReason([withImage, plain], { ...text, declaredImageInput: true })).toBe('')
    expect(chatVisionBlockReason([withImage], undefined)).toBe('') // normal no-model guard owns this
  })
  it('blocks a text follow-up when previous user picture would still be sent', () => {
    expect(chatVisionBlockReason([withImage, plain], text)).toContain('新建会话')
    expect(chatVisionBlockReason([{ ...withImage, role: 'assistant' }, plain], text)).toBe('')
    expect(chatVisionBlockReason([{ ...withImage, completion: 'streaming' }, plain], text)).toBe('')
  })
  it('does not block a text question if the only user image has just left the effective 40-turn window', () => {
    const previous = Array<ChatMessage>(39).fill(plain)
    const history = [withImage, ...previous]
    expect(chatVisionBlockReason(history, text, true)).toContain('历史')
    expect(chatVisionBlockReason([...history, plain], text, true)).toBe('')
    expect(chatVisionBlockReason([...history, { ...plain, completion: 'streaming' }], text, true)).toContain('历史')
    expect(chatVisionBlockReason([...history, plain], text, false)).toContain('历史')
    // No-image histories were never shortened by this branch.
    const texts = [...previous, ...previous]
    expect(chatPromptWindow(texts, true)).toBe(texts)
  })
  it('uses only the active conversation summary and the user compression switch', () => {
    const data = parseChat(JSON.stringify({ modelKey: '', messages: [], autoCompress: true, summary: '旧会话摘要' }))
    expect(chatVisionWindowIsCompressed(data)).toBe(true)
    expect(chatVisionWindowIsCompressed({ ...data, autoCompress: false })).toBe(false)
    const current = { id:'b', title:'new', messages:[], createdAt:1, updatedAt:1 }
    expect(chatVisionWindowIsCompressed({ ...data, activeConversationId:'b', conversations:[current] })).toBe(false)
    expect(chatVisionWindowIsCompressed({ ...data, activeConversationId:'b', conversations:[{...current, summary:'本次摘要'}] })).toBe(true)
  })
})
