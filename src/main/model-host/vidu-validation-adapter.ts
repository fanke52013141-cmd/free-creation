import type { ProviderValidationRequest } from '@free-creation/model-runtime'
import { VIDU_Q3_MODEL, viduVideoProfile } from '../../shared/vidu-models'
import { boundedBytes, verifiedImage } from '../gateway/image-protocol'
import { fetchUpstream } from '../gateway/upstream-fetch'
import { pollVidu, submitViduImageWithPaths, submitViduWithPaths } from '../gateway/vidu-cli'
import { safeViduArtifactUrl, validateViduVideoArtifact } from '../gateway/vidu-video-artifact'
import { CliMediaValidationAdapter, type CliValidationSubmission } from './cli-media-validation-adapter'

export class ViduValidationAdapter extends CliMediaValidationAdapter {
  readonly id = 'vidu-cli'
  readonly label = 'Vidu'

  private async verifyResult(url: string | undefined, request: ProviderValidationRequest): Promise<void> {
    if (!safeViduArtifactUrl(url)) throw new Error('invalid Vidu artifact URL')
    if (request.operation === 'video.generate') return validateViduVideoArtifact(url, request.signal)

    // A successful task containing a URL is not proof: the result must be a
    // bounded, decodable image. Never attach the Vidu token to a CDN request.
    const response = await fetchUpstream(
      url,
      { credentials: 'omit', redirect: 'error', signal: request.signal },
      90_000,
      '验证图片下载'
    )
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new Error('Vidu artifact unavailable')
    }
    await verifiedImage(await boundedBytes(response), response.headers.get('content-type') ?? undefined)
  }

  protected async submit(request: ProviderValidationRequest, paths: string[]): Promise<CliValidationSubmission> {
    const credentials = { baseURL: request.connection.baseUrl, apiKey: request.secret }
    const { modelId } = request.model
    let taskId: string
    if (request.operation === 'video.generate') {
      const mode = modelId === VIDU_Q3_MODEL ? 'first-last-frame' : 'reference'
      const profile = viduVideoProfile(modelId, mode)
      if (!profile) throw new Error('unsupported video')
      taskId = await submitViduWithPaths(credentials, {
        modelId, mode, prompt: 'A blue ball gently moves to the right. Static camera.',
        duration: profile.defaultDuration, resolution: profile.defaultResolution,
        ...(profile.frameRatioDerived ? {} : { ratio: '1:1' }),
        imagePaths: mode === 'first-last-frame' ? paths : paths.slice(0, 1)
      }, request.signal, request.beforeSubmit)
    } else {
      taskId = await submitViduImageWithPaths(credentials, {
        modelId, prompt: paths.length ? 'Change the ball to green.' : 'A blue ball on a plain beige background.',
        resolution: '1k', ratio: '1:1', referencePaths: paths
      }, request.signal, request.beforeSubmit)
    }
    return {
      taskId,
      poll: () => pollVidu(credentials, taskId, request.signal, request.operation === 'video.generate' ? 'video' : 'image'),
      verifyRemoteResult: (url) => this.verifyResult(url, request)
    }
  }
}
