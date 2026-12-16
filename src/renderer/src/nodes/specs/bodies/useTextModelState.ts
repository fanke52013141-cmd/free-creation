import { useEffect, useMemo, useState } from 'react'
import { matchesModelKey, modelsByModality, type ModelOption } from '@shared/engine/models'
import { resolveAvailableModelKey } from '../../../canvas/model-availability'
import { useGatewayStore } from '../../../stores/gateway'

export type TextModelOption = ModelOption

/** Keep the selection and the execution target distinct. An empty key means a live
 * feature binding, not a request to write the first available provider into the node. */
export function useTextModelState(
  value: string,
  featureKey: string
): {
  option: ModelOption | null
  options: ModelOption[]
  loading: boolean
  reason: string
} {
  const providers = useGatewayStore((state) => state.providers)
  const bindings = useGatewayStore((state) => state.modelBindings)
  const loaded = useGatewayStore((state) => state.loaded)
  const load = useGatewayStore((state) => state.load)
  const [loadFailed, setLoadFailed] = useState(false)
  const selected = value.trim()
  const options = useMemo(
    () =>
      modelsByModality(providers, 'text').filter(
        ({ model }) => !model.operations || model.operations.includes('text.generate')
      ),
    [providers]
  )
  const request = useMemo(
    () => ({ providers, bindings, featureKey, selected, loaded }),
    [providers, bindings, featureKey, selected, loaded]
  )
  const [resolved, setResolved] = useState<{ request: typeof request; key: string | null }>()

  useEffect(() => {
    if (loaded) return
    let active = true
    void load()
      .catch(() => {})
      .then(() => {
        if (active && !useGatewayStore.getState().loaded) setLoadFailed(true)
      })
    return () => {
      active = false
    }
  }, [loaded, load])

  useEffect(() => {
    if (!request.loaded || request.selected) return
    let active = true
    void resolveAvailableModelKey(
      request.providers,
      request.featureKey,
      'text.generate',
      undefined,
      request.bindings
    ).then((key) => {
      if (active) setResolved({ request, key })
    })
    return () => {
      active = false
    }
  }, [request])

  const current = request === resolved?.request ? resolved : undefined
  const loading = loaded ? !selected && !current : !loadFailed
  const option = loaded
    ? (options.find((entry) =>
        selected ? matchesModelKey(entry, selected) : entry.key === current?.key
      ) ?? null)
    : null
  const reason =
    loading || option
      ? ''
      : !loaded
        ? '无法加载模型列表'
        : selected
          ? '原模型不可用，请重新选择'
          : options.length
            ? '默认模型不可用，请选择模型或检查绑定'
            : '尚未配置可用的文本模型'
  return { option, options, loading, reason }
}
