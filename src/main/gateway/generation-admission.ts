import {
  DEFAULT_PROJECT_CONCURRENCY, DEFAULT_PROVIDER_CONCURRENCY,
  normalizeProjectConcurrency, PROCESS_GENERATION_CONCURRENCY
} from '../../shared/engine/generation-concurrency'

import { GatewayError } from './gateway-error'
import { emitGatewayEvent, ensureRequestId } from '../diagnostics/gateway-events'
import type { GatewayDiagnosticsContext } from '../../shared/contracts'

interface Admission {
  projectId?: string
  providerId: string
  signal?: AbortSignal
  queuePhase?: (phase: 'queued' | 'admitted') => void
  diagnostics?: GatewayDiagnosticsContext
  /** The bounded chat-image tool can use one reserved provider without acquiring a second slot. */
  imageTool?: { projectId: string; providerId: string }
}
/** Only constructed while acquiring a local slot, before work() can be called. */
export class ChatAdmissionDbBusy extends Error {
  constructor() { super('本地准入繁忙，本次请求尚未发出') }
}
type Release = () => void
interface Waiter {
  projects: string[]
  providers: string[]
  signal?: AbortSignal
  resolve: (release: Release) => void
  reject: (reason: unknown) => void
  onAbort: () => void
}

const pendingSignals = new WeakMap<AbortSignal, { started: boolean }>()
const cancelled = (): Error => new GatewayError('GENERATION_QUEUE_CANCELLED', '任务在提交供应商前已取消')

/** FIFO among eligible jobs: a saturated account/project cannot block another one.
 * Atomically acquire all required dimensions; never own a partial slot while waiting. */
export class GenerationAdmission {
  private active = 0
  private projects = new Map<string, number>()
  private providers = new Map<string, number>()
  private waiting: Waiter[] = []
  private readonly imageTools = new WeakMap<AbortSignal, { projectId: string; providerId: string; used: boolean }>()

  constructor(
    private readonly projectLimit: (projectId: string) => number = () => DEFAULT_PROJECT_CONCURRENCY,
    private readonly providerLimit = DEFAULT_PROVIDER_CONCURRENCY,
    private readonly processLimit = PROCESS_GENERATION_CONCURRENCY
  ) {}

  refresh(): void {
    const limits = new Map<string, number>()
    const limitFor = (id: string): number => {
      let n = limits.get(id)
      if (n === undefined) {
        n = normalizeProjectConcurrency(this.projectLimit(id))
        limits.set(id, n)
      }
      return n
    }
    for (let i = 0; i < this.waiting.length && this.active < this.processLimit;) {
      const w = this.waiting[i]
      if (w.providers.some((p) => (this.providers.get(p) ?? 0) >= this.providerLimit)) { i++; continue }
      let blocked: boolean
      try {
        blocked = w.projects.some((p) => (this.projects.get(p) ?? 0) >= limitFor(p))
      } catch (err) {
        this.waiting.splice(i, 1)
        w.signal?.removeEventListener('abort', w.onAbort)
        w.reject(err instanceof Error && (err as Error & { code?: string }).code === 'SQLITE_BUSY'
          ? new ChatAdmissionDbBusy() : err) // Do not dispatch with an unreadable policy.
        continue
      }
      if (blocked) { i++; continue }
      this.waiting.splice(i, 1)
      w.signal?.removeEventListener('abort', w.onAbort)
      this.active++
      this.bump(this.projects, w.projects, 1)
      this.bump(this.providers, w.providers, 1)
      w.resolve(() => {
        this.active--
        this.bump(this.projects, w.projects, -1)
        this.bump(this.providers, w.providers, -1)
        this.refresh()
      })
    }
  }

  private bump(map: Map<string, number>, keys: string[], by: 1 | -1): void {
    for (const k of keys) {
      const n = (map.get(k) ?? 0) + by
      if (n) map.set(k, n)
      else map.delete(k)
    }
  }

  async run<T>(input: Admission, work: () => Promise<T>): Promise<T> {
    const { projectId, providerId, signal, imageTool } = input
    signal?.throwIfAborted()
    const enteredAt = performance.now()
    let didWait = false
    const announce = (phase: 'queued' | 'admitted'): void => {
      try { input.queuePhase?.(phase) } catch { /* observer unavailable */ }
    }
    const diagnostics = {
      ...input.diagnostics, projectId,
      requestId: ensureRequestId(input.diagnostics)
    }
    const report = (outcome: 'waiting' | 'admitted' | 'cancelled' | 'failed', message: string): void => {
      emitGatewayEvent(`generation.queue.${outcome}`, message, diagnostics, {
        durationMs: Math.max(0, Math.round(performance.now() - enteredAt)),
        attributes: { providerId },
        ...(outcome === 'cancelled' || outcome === 'failed' ? { status: outcome } : {})
      })
    }
    const acquisition = new Promise<Release>((resolve, reject) => {
      const w: Waiter = {
        projects: [...new Set([projectId, imageTool?.projectId].filter((p): p is string => !!p))],
        providers: [...new Set([providerId, ...(imageTool ? [imageTool.providerId] : [])])],
        signal, resolve, reject,
        onAbort: () => {
          const i = this.waiting.indexOf(w)
          if (i < 0) return
          this.waiting.splice(i, 1)
          reject(cancelled())
        }
      }
      signal?.addEventListener('abort', w.onAbort, { once: true })
      this.waiting.push(w)
      this.refresh()
      didWait = this.waiting.includes(w)
      if (didWait) {
        report('waiting', '模型任务等待连接或项目额度')
        announce('queued')
      }
    })
    let release: Release
    try {
      release = await acquisition
    } catch (error) {
      if (didWait) report(signal?.aborted ? 'cancelled' : 'failed', '排队请求未提交模型')
      throw error
    }
    try {
      if (signal?.aborted && didWait) report('cancelled', '排队请求在提交模型前取消')
      signal?.throwIfAborted() // grant and cancellation may have arrived in the same tick
      if (didWait) {
        report('admitted', '模型任务取得连接和项目额度')
        announce('admitted')
      }
      const registered = signal && pendingSignals.get(signal)
      if (registered) registered.started = true
      if (imageTool && signal) this.imageTools.set(signal, { projectId: imageTool.projectId, providerId: imageTool.providerId, used: false })
      return await work()
    } finally {
      if (imageTool && signal) this.imageTools.delete(signal)
      release()
    }
  }

  async image<T>(input: Admission, work: () => Promise<T>): Promise<T> {
    const tool = input.signal && this.imageTools.get(input.signal)
    if (!tool) return this.run(input, work)
    input.signal?.throwIfAborted()
    if (tool.used || tool.providerId !== input.providerId || tool.projectId !== input.projectId)
      throw new Error('对话生图超出本轮预留范围')
    tool.used = true
    return work()
  }
}

// Boot installs the real SQLite reader. Tests/isolated hosts have conservative defaults and
// needn't open a real user database just to exercise a mocked gateway.
let readLimit: (projectId: string) => number = () => DEFAULT_PROJECT_CONCURRENCY
export const generationAdmission = new GenerationAdmission((id) => readLimit(id))
export function configureGenerationAdmission(reader: (projectId: string) => number): void {
  readLimit = reader
  generationAdmission.refresh()
}
export function refreshGenerationAdmission(): void { generationAdmission.refresh() }

const pendingByRequest = new Map<string, { signal: AbortSignal; abort: () => void }>()
const valid = (id: string): boolean => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)

/** A private per-window cancellation handle, never part of provider payloads or authorization. */
export async function withPendingGenerationRequest<T>(
  senderId: number, requestId: string | undefined, work: (signal?: AbortSignal) => Promise<T>
): Promise<T> {
  if (requestId === undefined) return work()
  if (!valid(requestId)) throw new Error('排队请求编号无效')
  const key = senderId + ':' + requestId
  if (pendingByRequest.has(key)) throw new Error('排队请求编号已在使用中')
  const controller = new AbortController()
  const { signal } = controller
  pendingSignals.set(signal, { started: false })
  pendingByRequest.set(key, { signal, abort: () => controller.abort(cancelled()) })
  try { return await work(signal) } finally {
    pendingByRequest.delete(key)
    pendingSignals.delete(signal)
  }
}

export function cancelPendingGenerationRequest(senderId: number, requestId: string): boolean {
  if (!valid(requestId)) return false
  const request = pendingByRequest.get(senderId + ':' + requestId)
  if (!request || request.signal.aborted || pendingSignals.get(request.signal)?.started !== false) return false
  request.abort()
  return true
}

/** Renderer teardown: discard only that window's unsent work. Accepted requests keep their receipts. */
export function cancelPendingGenerationRequestsForSender(senderId: number): number {
  let count = 0
  const prefix = senderId + ':'
  for (const [key, request] of pendingByRequest) {
    if (key.startsWith(prefix) && !request.signal.aborted && pendingSignals.get(request.signal)?.started === false) {
      request.abort()
      count++
    }
  }
  return count
}
