import type { CompositeDispatchGate } from '@shared/engine/composite-run-contract'

/** Close only admission / unsent work. This is deliberately not a user cancel signal. */
export function createCompositeDispatchGate(parent?: CompositeDispatchGate): {
  gate: CompositeDispatchGate
  stop: () => void
  dispose: () => void
} {
  let stopped = false
  const listeners = new Set<() => void>()
  const stop = (): void => {
    if (stopped) return
    stopped = true
    for (const listener of listeners) {
      try {
        listener()
      } catch {
        // A failed queue/observer callback must not reopen admission or prevent
        // the remaining listeners from withdrawing their tasks.
      }
    }
    listeners.clear()
  }
  const detach = parent?.onStop(stop)
  return {
    gate: {
      get stopped() {
        return stopped
      },
      onStop(listener) {
        if (stopped) {
          listener()
          return () => undefined
        }
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }
    },
    stop,
    dispose: () => {
      detach?.()
      listeners.clear()
    }
  }
}

export const COMPOSITE_DISPATCH_STOPPED = '节点流已停止派发，当前步骤未执行'
