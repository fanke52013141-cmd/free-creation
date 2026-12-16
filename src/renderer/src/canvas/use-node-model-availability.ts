import { useEffect, useMemo, useState } from 'react'
import type { ModelOperation } from '@free-creation/model-contracts'
import { CHAT_FEATURE_KEY, featureKeyOf, modelKeyOf } from '@shared/engine/models'
import { useGatewayStore } from '../stores/gateway'
import { chatModelBinding } from './chat-readiness'
import { resolveAvailableModelKey } from './model-availability'

const MODEL_CHECKS: Partial<Record<string, { feature: string; operation: ModelOperation }>> = {
  'image-gen': { feature: 'image.generate', operation: 'image.generate' },
  'image-edit': { feature: 'image.edit', operation: 'image.edit' },
  video: { feature: 'video.generate', operation: 'video.generate' },
  'ai-process': { feature: 'text.process', operation: 'text.generate' },
  chat: { feature: CHAT_FEATURE_KEY, operation: 'text.generate' }
}

/** Check only the execution target. Do not retain prompts, messages or Skill bodies
 * in a cache key, and do not re-query the catalog for each streaming token. */
export function useNodeModelAvailability(
  nodeType: string,
  config: Record<string, unknown> | null,
  text: string,
  expected?: string
): boolean | undefined {
  const providers = useGatewayStore((state) => state.providers)
  const bindings = useGatewayStore((state) => state.modelBindings)
  const target = MODEL_CHECKS[nodeType]
  const chat = useMemo(
    () => (nodeType === 'chat' ? chatModelBinding(text) : undefined),
    [nodeType, text]
  )
  const feature = target && featureKeyOf(chat ?? config, target.feature)
  const selected = modelKeyOf(chat ?? config)
  const operation = target?.operation
  const request = useMemo(
    () => ({ providers, bindings, feature, operation, selected, expected }),
    [providers, bindings, feature, operation, selected, expected]
  )
  const [checked, setChecked] = useState<{ request: typeof request; available: boolean }>()

  useEffect(() => {
    if (!request.operation || !request.feature) return
    let active = true
    void resolveAvailableModelKey(
      request.providers,
      request.feature,
      request.operation,
      request.selected,
      request.bindings
    ).then((key) => {
      if (active)
        setChecked({
          request,
          available: Boolean(key && (!request.expected || request.expected === key))
        })
    })
    return () => {
      active = false
    }
  }, [request])

  return checked?.request === request ? checked.available : undefined
}
