import { randomUUID } from 'node:crypto'
import { emitDomainEvent } from '../diagnostics/ipc-domain-events'

type Operation = 'context' | 'discuss' | 'authorizeDiscussion' | 'revokeDiscussion'
// Always report terminal state. Never emit operation input, model body, target, permission
// specifics or error text, and never convert diagnostics failure into a repeated business action.
export function workspaceAudit<T>(operation: Operation, fn: () => Promise<T>): Promise<T>
export function workspaceAudit<T>(operation: Operation, fn: () => T): T
export function workspaceAudit<T>(operation: Operation, fn: () => Promise<T> | T): Promise<T> | T {
  const context = {
    traceId: randomUUID().replaceAll('-', ''),
    spanId: randomUUID().replaceAll('-', '').slice(0, 16)
  }
  const log = (state: 'started' | 'completed' | 'failed'): void => {
    try {
      emitDomainEvent('workspace.discussion.' + state, '环节试稿讨论', {
        context,
        attributes: { operation },
        ...(state === 'started' ? {} : { status: state === 'completed' ? 'success' : 'failed' })
      })
    } catch {
      /* diagnostics only */
    }
  }
  log('started')
  try {
    const r = fn()
    if (r instanceof Promise)
      return r.then(
        (value) => {
          log('completed')
          return value
        },
        (e) => {
          log('failed')
          throw e
        }
      )
    log('completed')
    return r
  } catch (e) {
    log('failed')
    throw e
  }
}
