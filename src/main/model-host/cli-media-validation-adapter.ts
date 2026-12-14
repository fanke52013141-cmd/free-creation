import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createCanvas } from '@napi-rs/canvas'
import type { ModelDefinition, ModelOperation } from '@free-creation/model-contracts'
import type { ProviderAdapter, ProviderValidationFinding, ProviderValidationRequest } from '@free-creation/model-runtime'
import { cliMediaEntry, type CliMediaProtocol } from '../../shared/cli-media-catalog'
import { newSpanId, newTraceId } from '../../shared/observability'
import { emitGatewayEvent } from '../diagnostics/gateway-events'

export type CliValidationSubmission =
  | { url: string }
  | {
      taskId: string
      poll: () => Promise<{ status: string; url?: string; downloadTo?: (target: string) => Promise<void> }>
      verifyRemoteResult?: (url: string | undefined) => Promise<void>
    }

/** Synthetic, opaque JPEGs. Never upload user assets or write fixtures to the project. */
async function fixture(directory: string, position: number): Promise<string> {
  const canvas = createCanvas(512, 512)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#eee7da'
  ctx.fillRect(0, 0, 512, 512)
  ctx.fillStyle = '#2467b2'
  ctx.beginPath()
  ctx.arc(200 + position * 120, 256, 100, 0, Math.PI * 2)
  ctx.fill()
  const path = join(directory, 'reference-' + position + '.jpg')
  await writeFile(path, canvas.toBuffer('image/jpeg'))
  return path
}

/**
 * One explicitly approved operation → at most one billable submit. Commands,
 * login, quota, task acceptance and an empty success are never model proof.
 */
export abstract class CliMediaValidationAdapter implements ProviderAdapter {
  abstract readonly id: CliMediaProtocol
  abstract readonly label: string
  protected abstract submit(
    request: ProviderValidationRequest, paths: string[], onAccepted: (taskId: string) => void
  ): Promise<CliValidationSubmission>

  supports(operation: ModelOperation, model: ModelDefinition): boolean {
    const entry = cliMediaEntry(this.id, model.modelId)
    return !!entry?.operations.includes(operation) && model.capabilities.some((item) => item.operation === operation)
  }

  async validate(request: ProviderValidationRequest): Promise<ProviderValidationFinding> {
    if (request.connection.protocol !== this.id || !this.supports(request.operation, request.model))
      return { status: 'unsupported', message: '当前 CLI 不支持该模型或调用能力' }
    const { signal, operation } = request
    const diag = { traceId: newTraceId(), spanId: newSpanId(), requestId: this.id + '-' + newSpanId() }
    const attributes = { providerId: request.connection.id, modelId: request.model.modelId, operation }
    let directory: string | undefined
    let taskId: string | undefined
    let phase = 'validation-fixture'
    emitGatewayEvent('model.request.started', this.label + ' 模型验证开始', diag, { attributes })
    try {
      signal?.throwIfAborted()
      const paths: string[] = []
      if (operation !== 'image.generate') {
        directory = await mkdtemp(join(tmpdir(), 'canvas-cli-validation-'))
        paths.push(await fixture(directory, 0))
        if (operation === 'video.generate') paths.push(await fixture(directory, 1))
      }
      signal?.throwIfAborted()
      phase = 'upload-submit'
      const onAccepted = (id: string): void => {
        if (!id) throw new Error('missing task')
        if (taskId === id) return
        if (taskId) throw new Error('task identity changed')
        taskId = id
        request.recordAccepted?.(id)
        emitGatewayEvent('model.request.accepted', this.label + ' 已受理模型验证', diag, { upstreamTaskId: taskId, attributes })
        phase = 'poll'
      }
      const submission = await this.submit(request, paths, onAccepted)
      let hasResult = false
      if ('taskId' in submission) {
        onAccepted(submission.taskId)
        const deadline = Date.now() + 15 * 60_000
        while (Date.now() < deadline) {
          signal?.throwIfAborted()
          const state = await submission.poll()
          if (state.status === 'succeeded') {
            phase = 'download'
            if (submission.verifyRemoteResult) {
              await submission.verifyRemoteResult(state.url)
              hasResult = true
            } else if (this.id === 'dreamina-cli' && directory && state.downloadTo) {
              const target = join(directory, 'output.mp4')
              await state.downloadTo(target)
              const result = await stat(target)
              hasResult = result.isFile() && result.size > 0
            }
            break
          }
          if (state.status !== 'running') throw new Error('task not completed')
          await delay(10_000, undefined, { signal })
        }
      } else {
        // Dreamina's download helper returns only decoded and validated raster files.
        hasResult = !!taskId && /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]/i.test(submission.url)
      }
      signal?.throwIfAborted()
      if (!hasResult) throw new Error('missing result')
      emitGatewayEvent('model.request.completed', this.label + ' 模型验证成功', diag, { upstreamTaskId: taskId, status: 'success', attributes })
      return { status: 'verified', message: this.label + ' ' + operation + ' 已真实生成成功' }
    } catch (error) {
      emitGatewayEvent('model.request.failed', this.label + ' 模型验证失败', diag, { phase, upstreamTaskId: taskId, status: 'failed', attributes })
      const code = String((error as { code?: string } | null)?.code ?? '')
      const message = code === 'PROVIDER_DRIFTED'
        ? '即梦账号与原连接不匹配，或配置已变化。请切回原账号或新建连接'
        : code === 'DREAMINA_AUTH_REQUIRED' ? '请先登录本机即梦 CLI'
          : code.endsWith('CLI_VERSION') ? '请先升级本机 ' + this.label + ' CLI'
            : this.label + ' 验证未完成，请核对 CLI 版本、登录或凭据、网络和模型权限'
      return {
        status: 'failed',
        message: taskId ? this.label + ' 验证未完成，原任务 ' + taskId + '；请先核对任务，避免重复计费' : message,
        action: '检查连接与原任务；状态不明时请勿重复提交'
      }
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
    }
  }
}
