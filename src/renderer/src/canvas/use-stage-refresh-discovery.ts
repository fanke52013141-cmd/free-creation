import { useEffect, useState } from 'react'
import type { RefreshDiscoverResult } from '@shared/agent-flow/selective-refresh-transport'
import { unwrap } from './stage-workspace-client'
import {
  type RefreshScope,
  type SelectiveRefreshApi,
  verifiedRefreshDiscovery,
  refreshMessage
} from './stage-selective-refresh-client'
type Discovery = {
  key: string
  requestKey: string
  state: 'ready' | 'error'
  value?: RefreshDiscoverResult
  message?: string
}
export function useStageRefreshDiscovery(
  scope: RefreshScope | null,
  api: SelectiveRefreshApi | undefined,
  revision: number | undefined
): {
  value?: RefreshDiscoverResult
  failed: boolean
  ready: boolean
  message?: string
  reload: () => void
} {
  const key = JSON.stringify(scope)
  const [state, setState] = useState<Discovery>()
  const [tick, setTick] = useState(0)
  const requestKey = JSON.stringify([key, revision, tick])
  const reload = (): void => setTick((x) => x + 1)
  useEffect(() => {
    if (!scope || !api) return
    let live = true
    void api
      .flowStageRefreshDiscover(scope)
      .then(unwrap)
      .then(verifiedRefreshDiscovery)
      .then((value) => {
        if (live) setState({ key, requestKey, state: 'ready', value })
      })
      .catch((err) => {
        if (live)
          setState((s) => ({
            key,
            requestKey,
            state: 'error',
            value: s?.key === key ? s.value : undefined,
            message: refreshMessage(err)
          }))
      })
    return () => {
      live = false
    }
  }, [key, requestKey, scope, api])
  const current = state?.key === key ? state : undefined
  const currentRequest = current?.requestKey === requestKey
  return {
    value: current?.value,
    failed: currentRequest && current?.state === 'error',
    ready: currentRequest && current?.state === 'ready',
    message: current?.message,
    reload
  }
}
