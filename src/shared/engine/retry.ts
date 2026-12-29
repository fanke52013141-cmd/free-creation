// AI 处理的请求重放需要可验证的执行边界；错误文本和本地任务号都不是受理证明。

export interface RetryConfig {
  /** 最大重试次数（不含首次）；0 表示关闭重试，保持既有行为。 */
  maxRetries: number
  /** 首次重试的退避基数（毫秒），按 2^(attempt-1) 指数递增。 */
  backoffMs: number
}

/** 节点 config 中 retry 字段的解析与钳制：缺省 / 非法值安全降级为关闭。 */
export function parseRetryConfig(value: unknown): RetryConfig {
  const raw =
    value && typeof value === 'object'
      ? (value as Record<string, unknown>).retry
      : undefined
  if (!raw || typeof raw !== 'object') return { maxRetries: 0, backoffMs: 2000 }
  const record = raw as Record<string, unknown>
  const clamp = (v: unknown, min: number, max: number, fallback: number): number => {
    const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : fallback
    return Math.min(max, Math.max(min, n))
  }
  return {
    maxRetries: clamp(record.maxRetries, 0, 5, 0),
    backoffMs: clamp(record.backoffMs, 500, 30000, 2000)
  }
}

/** Only the boundary that actually observed a local refusal or matching terminal
 * event may construct these facts. Never parse them out of provider or IPC text. */
export class ChatRetryFact extends Error {
  readonly fact: 'local-not-sent' | 'completed-invalid'
  constructor(fact: 'local-not-sent' | 'completed-invalid', message: string) {
    super(message)
    this.fact = fact
    this.name = 'ChatRetryFact'
  }
}

export function isRetryableError(error: unknown): error is ChatRetryFact {
  return error instanceof ChatRetryFact
}

/** 可中断的退避等待：每 100ms 检查一次取消信号，取消即以「已取消」拒绝。 */
export function backoffDelay(ms: number, signal: { cancelled: boolean }): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.cancelled) {
      reject(new Error('已取消'))
      return
    }
    let waited = 0
    const timer = setInterval(() => {
      if (signal.cancelled) {
        clearInterval(timer)
        reject(new Error('已取消'))
        return
      }
      waited += 100
      if (waited >= ms) {
        clearInterval(timer)
        resolve()
      }
    }, 100)
  })
}

export interface RetryOptions {
  retry: RetryConfig
  signal: { cancelled: boolean }
  /** The original input, owner and budget must still match after backoff.
   * A completed invalid output is a new paid generation, never an automatic replay. */
  authorizeRegeneration?: (nextAttempt: number) => Promise<boolean>
  /** 每次决定重试时回调（写节点 trace 用）；可省略。 */
  onRetry?: (attempt: number, reason: string, delayMs: number) => void
}

/**
 * 对「瞬时可重试」的异步操作做指数退避重试。
 * fn 的 attempt 从 1 开始计（首次调用即 attempt=1）；总调用次数最多 maxRetries+1。
 * 最终失败抛出最后一次错误；此前有过其他尝试时，把历史原因聚合进错误消息。
 * 取消立即以「已取消」抛出，不等待退避结束。
 */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  const { retry, signal, onRetry } = opts
  const reasons: string[] = []
  for (let attempt = 1; ; attempt += 1) {
    if (signal.cancelled) throw new Error('已取消')
    try {
      return await fn(attempt)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (signal.cancelled) throw new Error('已取消')
      if (!isRetryableError(error) || attempt > retry.maxRetries ||
          (error.fact === 'completed-invalid' && !opts.authorizeRegeneration)) {
        // Preserve the last typed fact. Never append raw provider messages to diagnostic history.
        throw error instanceof Error ? error : new Error(message)
      }
      reasons.push(message)
      const delay = retry.backoffMs * 2 ** (attempt - 1)
      onRetry?.(attempt, error.fact, delay)
      await backoffDelay(delay, signal)
      if (signal.cancelled) throw new Error('已取消')
      if (error.fact === 'completed-invalid' && !await opts.authorizeRegeneration?.(attempt + 1))
        throw error
      if (signal.cancelled) throw new Error('已取消')
    }
  }
}
