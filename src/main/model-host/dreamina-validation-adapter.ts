import type { ProviderValidationRequest } from '@free-creation/model-runtime'
import { imageCapabilitiesFor } from '../../shared/image-capabilities'
import { videoCapabilitiesFor } from '../../shared/video-capabilities'
import {
  assertDreaminaAccount,
  generateImageWithDreamina,
  pollVideoWithDreamina,
  submitDreaminaVideoWithPaths
} from '../gateway/dreamina-cli'
import { CliMediaValidationAdapter, type CliValidationSubmission } from './cli-media-validation-adapter'
import type { SqliteModelHost } from './sqlite-model-host'

export class DreaminaValidationAdapter extends CliMediaValidationAdapter {
  readonly id = 'dreamina-cli'
  readonly label = '即梦'

  constructor(private readonly host: SqliteModelHost) { super() }

  protected async submit(request: ProviderValidationRequest, paths: string[], onAccepted: (id: string) => void): Promise<CliValidationSubmission> {
    const { modelId } = request.model
    const account = await assertDreaminaAccount()
    request.signal?.throwIfAborted()
    await request.beforeSubmit?.()
    if (!this.host.claimDreaminaAccount(
      request.connection.id, request.model.id, request.operation, account, request.admissionToken
    ))
      throw Object.assign(new Error('account or validation changed'), { code: 'PROVIDER_DRIFTED' })

    if (request.operation !== 'video.generate') {
      const profile = imageCapabilitiesFor('dreamina', modelId, { hasReferences: paths.length > 0 })
      if (!profile.defaultResolution) throw new Error('unsupported image')
      const url = await generateImageWithDreamina({
        modelId, prompt: paths.length ? '将蓝色小球改为绿色。' : '浅米色背景上的蓝色小球。',
        resolution: profile.defaultResolution, ratio: '1:1', referencePaths: paths
      }, request.signal, onAccepted, undefined, request.beforeSubmit, undefined, account)
      return { url }
    }
    const profile = videoCapabilitiesFor('dreamina', modelId)
    const mode = profile.supportsFirstLastFrames ? 'first-last-frame' : 'first-frame'
    const taskId = await submitDreaminaVideoWithPaths({
      modelId, mode, prompt: '镜头固定，蓝色小球向右轻轻滚动。',
      resolution: profile.defaultResolution, duration: profile.defaultDuration,
      firstFramePath: paths[0], ...(mode === 'first-last-frame' ? { lastFramePath: paths[1] } : {}),
      ...(profile.frameRatioDerived ? {} : { ratio: '1:1' })
    }, request.signal, account, request.beforeSubmit)
    return { taskId, poll: () => pollVideoWithDreamina(taskId, account) }
  }
}
