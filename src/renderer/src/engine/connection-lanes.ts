// Scheduling hints only. Never use these to select a paid model: executors revalidate
// the actual binding, and the main gateway atomically admits the actual connection.
import type { CanvasNode, ProviderSummary } from '@shared/types'
import type { GatewayClient } from '@shared/engine/gateway-client'
import type { ModelOperation } from '@free-creation/model-contracts'
import { featureKeyOf, modelKeyOf, resolveFeatureOption } from '@shared/engine/models'
import { parseImageGen } from '@shared/engine/executors/imageGen'
import { parseImageEditConfig } from '@shared/image-edit'
import { parseAiProcess } from '@shared/engine/ai-process-policy'
import { parseSpeechConfig } from '@shared/speech'
import { parseVoiceDesignConfig } from '@shared/voice-design'
import { parseTtsConfig } from '@shared/tts'
import { cloneVoiceOption } from '@shared/engine/executors/tts'

// Hints must not make a broken/slow catalog stall unrelated jobs. The executor
// still performs its authoritative lookup and fails closed at its normal boundary.
function boundedHint(lookup: Promise<string | undefined>): Promise<string | undefined> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(undefined), 1000)
    void lookup.then(id => { clearTimeout(timer); resolve(id) }, () => { clearTimeout(timer); resolve(undefined) })
  })
}

export function connectionLaneResolver(providers: ProviderSummary[], gateway: GatewayClient):
  (node: CanvasNode) => string | undefined | Promise<string | undefined> {
  // One read per distinct catalog selector per schedule; payload, prompt and API key
  // never participate. If unavailable, the existing executor produces its normal error.
  const routes = new Map<string, Promise<string | undefined>>()
  const feature = (config: unknown, fallback: string, operation: ModelOperation, selected?: string): Promise<string | undefined> => {
    const key = featureKeyOf(config, fallback)
    const identity = JSON.stringify([operation, key, selected])
    let route = routes.get(identity)
    if (!route) {
      route = boundedHint(resolveFeatureOption(gateway, providers, key, operation, selected)
        .then(option => option?.provider.id))
      routes.set(identity, route)
    }
    return route
  }
  return node => {
    const raw = String(node.params.config ?? '')
    switch (node.type) {
      case 'image-gen': {
        const cfg = parseImageGen(raw)
        return feature(cfg, 'image.generate', 'image.generate', modelKeyOf(cfg))
      }
      case 'image-edit': {
        const cfg = parseImageEditConfig(raw)
        return feature(cfg, 'image.edit', 'image.edit', modelKeyOf(cfg))
      }
      case 'ai-process': {
        const cfg = parseAiProcess(raw)
        return feature(cfg, 'text.process', 'text.generate', modelKeyOf(cfg))
      }
      case 'speech':
      case 'voice-design': {
        const cfg = node.type === 'speech' ? parseSpeechConfig(raw) : parseVoiceDesignConfig(raw)
        if ('backend' in cfg && cfg.backend === 'indextts') return undefined
        const op = node.type === 'speech' ? 'speech.synthesize' : 'voice.design'
        return feature(cfg, op, op, cfg.providerId && cfg.modelId ? cfg.providerId + '::' + cfg.modelId : undefined)
      }
      case 'tts': return cloneVoiceOption(providers, parseTtsConfig(raw))?.provider.id
      // Video polls independently; do not change its existing per-project lifecycle.
      // Orchestration/control, local engines and multi-connection chat keep their own policies.
      default: return undefined
    }
  }
}
