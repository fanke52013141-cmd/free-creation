import type { GatewayClient } from '@shared/engine/gateway-client'
import { recipeParams } from '@shared/artifact-recipe'
const MEDIA_REQUESTS = new Set<keyof GatewayClient>([
  'imageGenerate',
  'imageEdit',
  'videoSubmit',
  'audioGenerate',
  'speechGenerate',
  'voiceDesign',
  'ttsGenerate',
  'cropImage',
  'splitImageGrid',
  'extractVideoFrame',
  'clipVideo',
  'extractVideoAudio',
  'soundAdjust',
  'silenceTrim',
  'separateVocals',
  'convertVideoDepth',
  'convertVideoClay'
])
/** Adds the external Run task ID at the gateway boundary so main can persist a safe breakpoint. */
export function withExternalRunGateway(
  gateway: GatewayClient,
  taskId: string | undefined
): GatewayClient {
  if (!taskId) return gateway
  const scoped = new Set<keyof GatewayClient>([
    'imageGenerate',
    'imageEdit',
    'speechGenerate',
    'videoSubmit'
  ])
  return new Proxy(gateway, {
    get(target, key, receiver) {
      const method = Reflect.get(target, key, receiver)
      if (typeof method !== 'function' || !scoped.has(key as keyof GatewayClient)) return method
      return (input: unknown) => {
        if (!input || typeof input !== 'object') return Reflect.apply(method, target, [input])
        const request = input as Record<string, unknown>
        if (key === 'videoSubmit') return Reflect.apply(method, target, [{ ...request, externalTaskId: taskId }])
        const generation = request.generation
        if (!generation || typeof generation !== 'object') return Reflect.apply(method, target, [input])
        return Reflect.apply(method, target, [
          { ...request, generation: { ...(generation as object), externalTaskId: taskId } }
        ])
      }
    }
  })
}

/** Captures actual merged requests as private project data, never diagnostic content. */
export function recipeGateway(
  gateway: GatewayClient,
  capture: (request: { prompt: string; paramsJson: string }) => void
): GatewayClient {
  return new Proxy(gateway, {
    get(target, key, receiver) {
      const method = Reflect.get(target, key, receiver)
      if (typeof method !== 'function' || !MEDIA_REQUESTS.has(key as keyof GatewayClient)) return method
      return (...args: unknown[]) => {
        const input = args[0]
        if (input && typeof input === 'object') {
          const request = input as Record<string, unknown>
          capture({
            prompt:
              typeof request.prompt === 'string'
                ? request.prompt
                : typeof request.text === 'string'
                  ? request.text
                  : '',
            paramsJson: recipeParams(JSON.stringify(request))
          })
        }
        return Reflect.apply(method, target, args)
      }
    }
  })
}
