import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'

export type WireMeasurement = { digest: string; bytes: number }
export type WorkspaceWireSend = { wireDigest: string; limit: number; authorize: () => void }
type WireState = {
  mode: 'measure' | 'send'
  seen?: WireMeasurement
  failure?: AgentRuntimeError
  send?: WorkspaceWireSend
}
function fail(code: string): AgentRuntimeError {
  return new AgentRuntimeError(code, 'workspace-wire')
}
/** Per-transport async context: intercepts ONLY explicitly armed workspace calls. Inspection
 * always stops BEFORE finalFetch; no synthetic success, billing, headers or body in a log. */
export type WorkspaceWireBoundary = {
  inspect: (input: RequestInfo | URL, init?: RequestInit) => void
  measure: (action: () => Promise<unknown>) => Promise<WireMeasurement>
  send: <T>(spec: WorkspaceWireSend, action: () => Promise<T>) => Promise<T>
}
export function workspaceWireBoundary(): WorkspaceWireBoundary {
  const local = new AsyncLocalStorage<WireState>()
  function inspect(input: RequestInfo | URL, init?: RequestInit): void {
    const state = local.getStore()
    if (!state) return
    const deny = (code: string): never => {
      throw (state.failure = fail(code))
    }
    if (state.failure) throw state.failure
    if (state.seen) deny('AGENT_MODEL_REQUEST_REPEATED')
    const body = init?.body
    if (typeof body !== 'string' || !body.length) return deny('AGENT_MODEL_BODY_UNMEASURABLE')
    const endpoint =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const bytes = Buffer.byteLength(body, 'utf8')
    const digest =
      'sha256:' + createHash('sha256').update(endpoint).update('\0').update(body).digest('hex')
    state.seen = { bytes, digest }
    if (state.mode === 'measure') throw fail('FLOW_WORKSPACE_PREVIEW_ONLY')
    if (!state.send || bytes > state.send.limit) return deny('AGENT_CONTEXT_TOO_LARGE')
    if (digest !== state.send.wireDigest) deny('FLOW_DISCUSSION_SELECTION_STALE')
    try {
      state.send.authorize()
    } catch {
      deny('FLOW_WORKSPACE_SEND_NOT_AUTHORIZED')
    }
  }
  return {
    inspect,
    async measure(action: () => Promise<unknown>): Promise<WireMeasurement> {
      const state: WireState = { mode: 'measure' }
      return local.run(state, async () => {
        try {
          await action()
        } catch {
          /* SDK wraps the deliberate pre-network stop. */
        }
        if (state.failure) throw state.failure
        if (!state.seen) throw fail('AGENT_MODEL_BODY_UNMEASURABLE')
        return state.seen
      })
    },
    async send<T>(spec: WorkspaceWireSend, action: () => Promise<T>): Promise<T> {
      if (!Number.isSafeInteger(spec.limit) || spec.limit < 1 || spec.limit > 262144)
        throw fail('AGENT_MODEL_REQUEST_BUDGET_INVALID')
      const state: WireState = { mode: 'send', send: spec }
      return local.run(state, async () => {
        try {
          const result = await action()
          if (state.failure) throw state.failure
          if (!state.seen) throw fail('AGENT_MODEL_BODY_UNMEASURABLE')
          return result
        } catch (e) {
          throw state.failure ?? e
        }
      })
    }
  }
}
