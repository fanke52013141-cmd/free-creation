/** IDs are opaque even when the upstream uses JSON numbers. Never round them via Number(). */
const ID_FIELD = /^(?:id|task_?id|file_?id|submit_?id)$/i

export function parseProtocolJson(text: string): Record<string, unknown> {
  return JSON.parse(text, (key, value, context?: { source?: string }) => {
    if (!ID_FIELD.test(key) || typeof value !== 'number') return value
    const source = context?.source
    if (source && /^\d+$/.test(source)) return source
    if (!source && Number.isSafeInteger(value) && value >= 0) return String(value)
    throw new Error('供应商未返回可精确读取的标识，已停止处理')
  }) as Record<string, unknown>
}

export function opaqueId(value: unknown): string | undefined {
  if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value)) return value
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value)
  return undefined
}

export function assertMatchingId(
  receipt: Record<string, unknown>,
  expected: string,
  keys: string[] = ['task_id', 'taskId', 'id']
): void {
  for (const key of keys) {
    const id = receipt[key]
    if (id !== undefined && opaqueId(id) !== expected)
      throw new Error('供应商回执标识与原任务不一致，已停止处理')
  }
}

/** MiniMax requires file_id as an unquoted integer. Do not send the rounded neighbouring ID. */
export function exactJsonInteger(id: string): unknown {
  if (!/^(?:0|[1-9]\d*)$/.test(id)) throw new Error('供应商返回的文件标识无效')
  if (Number.isSafeInteger(Number(id))) return Number(id)
  const raw = (JSON as typeof JSON & { rawJSON?: (source: string) => unknown }).rawJSON
  if (!raw) throw new Error('当前环境无法精确发送此文件标识')
  return raw(id)
}
