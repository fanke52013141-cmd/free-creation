import type { ProviderConfig } from '../../shared/types'
import { isReadyVolcFlashAsr, supportsVolcFlashAsr } from '../../shared/volc-asr-provider'
import { getProvider, listProviders } from '../gateway/providers.repo'

export async function resolveVolcProvider(providerId?: string): Promise<ProviderConfig> {
  if (providerId) {
    const exact = await getProvider(providerId)
    if (!exact) throw new Error(`未找到指定的火山引擎供应商：${providerId}`)
    if (!supportsVolcFlashAsr(exact)) throw new Error('所选连接不支持 OpenSpeech 极速识别，请改用 OpenSpeech 连接，而非方舟生成模型')
    if (!exact.apiKey) throw new Error('所选火山引擎供应商尚未配置 API Key')
    return exact
  }
  const ready = (await listProviders()).filter(isReadyVolcFlashAsr)
  const summary = ready.find((p) => p.specId === 'volc-speech') ?? ready[0]
  if (!summary) {
    throw new Error('未找到可用于极速识别的 OpenSpeech 连接，请先配置识别连接，或切换为本地离线模式')
  }
  const found = await getProvider(summary.id)
  if (!found?.apiKey || !supportsVolcFlashAsr(found)) {
    throw new Error('火山引擎供应商密钥不可用，请检查「模型设置」')
  }
  return found
}
