import { describe, expect, it } from 'vitest'
import { chatFailureKind, chatFailureNotice } from '../src/renderer/src/canvas/chat-turn-failure'
import type { ChatConversation } from '../src/shared/engine/chat-data'

const session: ChatConversation = {
  id: 'session',
  title: 'test',
  messages: [{ role: 'user', content: '提问' }],
  createdAt: 1,
  updatedAt: 2
}

describe('renderer safe chat failure categories', () => {
  it.each([
    ['当前连接未启用图片输入，本条消息含图片。请求未发送。', 'vision', '高级设置'],
    [
      '本条消息含图片，当前模型没有可用的图片理解能力，请改选支持识图的对话模型后重试。请求未发送。',
      'vision',
      '图片理解能力'
    ],
    [
      '历史消息含图片，当前模型无法读取这段历史。请切换到支持识图的对话模型，或新建会话继续纯文本对话。请求未发送。',
      'historyVision',
      '新建会话只聊文字'
    ],
    [
      '当前连接或模型不可用，请在模型设置中重新选择。请求未发送。',
      'missingModel',
      '没有可用的对话模型'
    ],
    [
      '供应商拒绝请求参数，请检查模型及流式、工具调用兼容性（HTTP 400）',
      'parameters',
      '供应商拒绝请求参数'
    ],
    ['HTTP 422', 'parameters', '兼容性'],
    ['unsupported image input (HTTP 400)', 'unsupported', '拒绝了图片输入'],
    ['图片附件无法读取（HTTP 400）', 'attachment', '检查格式和大小'],
    [
      '供应商找不到模型或接口，请检查模型 ID 与 API 地址（HTTP 404）',
      'missingEndpoint',
      '检查模型 ID'
    ],
    ['No output generated', 'empty', '没有返回可显示的正文'],
    ['模型返回为空', 'empty', '没有返回可显示的正文'],
    ['模型鉴权失败，请检查供应商密钥及模型访问权限（HTTP 401）', 'auth', '鉴权失败']
  ])('classifies %s as %s without retaining supplier payload', (reason, kind, explanation) => {
    const classification = chatFailureKind(`${reason} synthetic-never-display-secret`)
    expect(classification).toBe(kind)
    const notice = chatFailureNotice(
      { sessionId: session.id, revision: session.updatedAt, kind: classification, retryIndex: 0 },
      session
    )
    expect(notice?.text).toContain(explanation)
    expect(notice?.text).not.toContain('synthetic-never-display-secret')
    expect(notice?.retryIndex).toBe(0)
  })
})
