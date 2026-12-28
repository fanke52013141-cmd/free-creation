import type { ChatConversation } from '../nodes/chatData'

// Store a bounded classification only, never a provider's raw error/body, prompt or credentials.
const explanations = {
  vision: '当前模型没有可用的图片理解能力。请在所选模型的高级设置中启用识图，或改选支持识图的模型；如需只聊文字，可新建会话。',
  historyVision:
    '历史消息含图片，当前模型无法读取这段历史。请切换到支持识图的模型，或新建会话只聊文字。',
  unsupported: '供应商拒绝了图片输入。请确认该模型支持识图，或换用已验证的视觉模型。',
  attachment: '图片附件无法用于本次请求。请检查格式和大小，重新添加图片。',
  empty: '模型没有返回可显示的正文。',
  auth: '供应商鉴权失败。请检查模型连接的密钥与权限。',
  parameters: '供应商拒绝请求参数。请检查模型及流式、工具调用兼容性。',
  missingEndpoint: '供应商找不到模型或接口。请检查模型 ID 与 API 地址。',
  quota: '供应商额度或请求频率受限。请检查额度或稍后再试。',
  timeout: '等待模型响应超时。请先核对本次请求的状态。',
  connection: '无法连接到模型服务。请检查网络和接口地址。',
  busy: '当前节点正在运行或排队。',
  missingModel: '没有可用的对话模型。请检查所选模型及其验证状态。',
  cancelled: '本次请求未继续，消息保留在会话中。',
  upstream: '模型服务未能完成本次请求。请查看节点运行记录。',
  other: '此轮未完成。请查看节点运行记录了解原因。'
} as const
export type ChatFailureKind = keyof typeof explanations

export function chatFailureKind(raw: string): ChatFailureKind {
  if (/历史消息含图片，当前模型无法读取这段历史/.test(raw)) return 'historyVision'
  if (
    /当前连接未启用图片输入|本条消息含图片，当前模型没有可用的图片理解能力|未验证.*(图片|识图|视觉)|(?:视觉|图片理解).*未验证/.test(
      raw
    )
  )
    return 'vision'
  if (/当前连接或模型不可用|尚未绑定|未选择模型|模型未绑定/.test(raw)) return 'missingModel'
  if (
    /(unsupported|not support|does not accept).*(image|vision)|(image|vision).*(unsupported|not support)|不支持.*(图片输入|图片理解|视觉)/i.test(
      raw
    )
  )
    return 'unsupported'
  if (/图片附件|media.*not found/i.test(raw)) return 'attachment'
  if (
    /(无|没有|为空|空的|empty|no|without).{0,12}(正文|输出|回复|text|output)|模型返回为空|没有返回可显示/i.test(
      raw
    )
  )
    return 'empty'
  if (/额度不足|余额不足|频率限制|限流|\b429\b|insufficient (credit|quota)|rate.limit/i.test(raw))
    return 'quota'
  if (/鉴权|无权限|unauthorized|forbidden|api.?key|\b(401|403)\b/i.test(raw)) return 'auth'
  if (/超时|timeout|timed out/i.test(raw)) return 'timeout'
  if (/网络|Failed to fetch|ECONN|ENOTFOUND|network/i.test(raw)) return 'connection'
  if (/当前节点已在运行或排队/.test(raw)) return 'busy'
  if (/供应商拒绝请求参数|invalid (request|parameter)|\b(400|422)\b/i.test(raw)) return 'parameters'
  if (/供应商找不到模型或接口|\b404\b/.test(raw)) return 'missingEndpoint'
  if (/已取消|原任务可能已经提交或计费/.test(raw)) return 'cancelled'
  if (/上游|供应商|\b5\d\d\b/.test(raw)) return 'upstream'
  return 'other'
}

export type ChatFailureMarker = {
  sessionId: string
  revision: number
  kind: ChatFailureKind
  retryIndex: number
}
export function chatFailureNotice(
  value: unknown,
  session: ChatConversation
): { text: string; retryIndex: number } | null {
  if (!value || typeof value !== 'object') return null
  const m = value as Partial<ChatFailureMarker>
  if (
    m.sessionId !== session.id ||
    m.revision !== session.updatedAt ||
    !m.kind ||
    !Object.hasOwn(explanations, m.kind)
  )
    return null
  const idx = m.retryIndex
  return {
    text: explanations[m.kind],
    retryIndex:
      typeof idx === 'number' &&
      Number.isSafeInteger(idx) &&
      idx >= 0 &&
      session.messages[idx]?.role === 'user' &&
      (idx === session.messages.length - 1 ||
        (idx === session.messages.length - 2 &&
          session.messages.at(-1)?.completion === 'streaming'))
        ? idx
        : -1
  }
}
