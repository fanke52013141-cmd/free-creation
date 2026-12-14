import type { ProviderConfig } from '../../shared/types'
import { cliMediaEntry, cliProtocolForSpec } from '../../shared/cli-media-catalog'
import { GatewayError } from './factory'

/** Saved templates and CLI discovery are not permission to spend. Check exactly the
 * selected connection, model, modality and operation, including direct IPC calls.
 * Reading a previously submitted receipt is separate from authorizing a new write. */
export function requireVerifiedCliOperation(
  provider: ProviderConfig,
  modelId: string,
  operation: 'image.generate' | 'image.edit' | 'video.generate'
): void {
  const protocol = cliProtocolForSpec(provider.specId)
  if (!protocol) return
  const entry = cliMediaEntry(protocol, modelId)
  if (!entry || !entry.operations.includes(operation))
    throw new GatewayError('INVALID_INPUT', '所选 CLI 模型不支持当前操作，请重新选择')
  if (provider.specId === 'dreamina' && !provider.dreaminaAccountFingerprint)
    throw new GatewayError('DREAMINA_AUTH_REQUIRED', '请先在模型设置中验证即梦登录账号')
  if (
    !provider.models.some(
      (model) =>
        model.id === modelId &&
        model.modality === entry.modality &&
        model.operations?.includes(operation)
    )
  )
    throw new GatewayError(
      'MODEL_NOT_VERIFIED',
      operation === 'image.edit'
        ? '此模型尚未验证参考图生成（image.edit），请先在模型设置验证或移除参考图'
        : `该连接未验证所选模型的 ${operation} 能力，请先在模型设置中验证`
    )
}
