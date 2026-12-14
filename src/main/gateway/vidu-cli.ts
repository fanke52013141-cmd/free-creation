import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, extname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import {
  buildViduImageArgs,
  buildViduVideoArgs,
  classifyViduTask,
  parseViduOutput,
  validateViduBaseURL,
  validateViduClipDurations,
  ViduCliError,
  type ViduImageArgs,
  type ViduVideoArgs
} from '../../shared/vidu-cli'
import { VIDU_CLI_VERSION, VIDU_Q2_PRO_MODEL, viduVideoProfile } from '../../shared/vidu-models'
import type { ProviderConfig } from '../../shared/types'
import type { VideoSubmitInput } from '../../shared/contracts'
import { probeMedia } from '../media/media-probe'
import { cliProjectMediaPath } from './cli-project-media'
import { GatewayError } from './factory'

export { validateViduBaseURL }

type ViduCredentials = Pick<ProviderConfig, 'baseURL' | 'apiKey'>
type BeforeSend = () => void | Promise<void>
const INSTALL = `请安装 npm install -g vidu-cli@${VIDU_CLI_VERSION}，或设置 CANVAS_STUDIO_VIDU_PATH 指向原生可执行文件`
const TASK_ID = /^[A-Za-z0-9_-]{1,200}$/
const STOPPED = '已停止本地 Vidu 调用；如已提交，请先核对原任务'

/** Use the native executable installed by vidu-cli, never .bat, .cmd or a shell. */
export function viduBinaryCandidates(): string[] {
  const exe = process.platform === 'win32' ? 'vidu-cli.exe' : 'vidu-cli'
  const roots = [
    process.env.APPDATA && join(process.env.APPDATA, 'npm'),
    ...(process.env.PATH || '').split(delimiter)
  ]
  const candidates = [process.env.CANVAS_STUDIO_VIDU_PATH?.trim()]
  for (const root of roots) {
    if (!root?.trim()) continue
    candidates.push(
      join(root, 'node_modules', 'vidu-cli', 'bin', exe),
      join(dirname(root), 'lib', 'node_modules', 'vidu-cli', 'bin', exe),
      join(root, exe)
    )
  }
  return [
    ...new Set(candidates.filter((item): item is string => !!item && !/\.(cmd|bat)$/i.test(item)))
  ]
}

let checkedBinary: string | undefined

async function resolveViduBinary(readTask: boolean): Promise<string> {
  const selected = viduBinaryCandidates().find((candidate) => existsSync(candidate)) || 'vidu-cli'
  if (readTask && selected === checkedBinary) return selected
  // Preserve recovery of old paid tasks without letting a successful old GET
  // bypass the v0.2.47 feature gate for the next submission.
  const minimum = readTask ? '0.2.33' : VIDU_CLI_VERSION
  await new Promise<void>((resolve, reject) => {
    const child = spawn(selected, ['--version'], {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new ViduCliError('TIMEOUT', 'Vidu CLI 版本检查超时'))
    }, 20_000)
    child.stdout.on('data', (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(0, 200)
    })
    child.stderr.on('data', () => {})
    child.on('error', () => {
      clearTimeout(timer)
      reject(new ViduCliError('VIDU_CLI_MISSING', INSTALL))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const match = /^vidu-cli\s+v?(\d+)\.(\d+)\.(\d+)$/i.exec(output.trim())
      const versions = match?.slice(1).map(Number) ?? []
      const delta = minimum
        .split('.')
        .map((v, index) => versions[index] - Number(v))
        .find((n) => n !== 0)
      if (code !== 0 || !match || (delta !== undefined && !(delta > 0)))
        reject(
          new ViduCliError('VIDU_CLI_VERSION', `Vidu 需要 CLI v${minimum} 或更新版本，${INSTALL}`)
        )
      else resolve()
    })
  })
  checkedBinary = selected
  return selected
}

/** No prompt, path, signed URL, token or raw error text leaves the subprocess. */
function localConstraint(message: unknown): string {
  const reason = typeof message === 'string' ? message : ''
  if (/alpha channel/i.test(reason))
    return 'Wan 3 不支持含透明通道的 PNG，请改用 JPEG 或无透明通道的 PNG'
  if (/video duration plus output/i.test(reason))
    return 'Wan 3 参考视频总时长与输出时长之和不能超过 30 秒'
  if (/duration/i.test(reason)) return '请检查参考音视频的单段时长、总时长和输出时长'
  if (/pixel|dimension|aspect.?ratio/i.test(reason)) return '请检查素材的像素尺寸、宽高比和输出画幅'
  if (/audio/i.test(reason)) return '请检查参考音频的大小及格式（WAV 或 MP3）'
  if (/video/i.test(reason)) return '请检查参考视频的大小、编码和格式（MP4 或 MOV）'
  if (/image/i.test(reason)) return '请检查参考图的格式、尺寸、文件大小和数量'
  return '请检查当前模型、输入素材与参数'
}

function readCliResponse(
  stdout: string,
  code: number | null,
  submit: boolean
): Record<string, unknown> {
  const data = parseViduOutput(stdout)
  if (data.ok !== false && !data.error) {
    if (code === 0 || (submit && typeof data.task_id === 'string' && TASK_ID.test(data.task_id)))
      return data
    throw new ViduCliError('VIDU_BAD_OUTPUT', 'Vidu CLI 异常退出，请先核对原任务')
  }
  const error =
    data.error && typeof data.error === 'object' ? (data.error as Record<string, unknown>) : {}
  const status = Number(error.http_status)
  if (error.type === 'client_error')
    throw new ViduCliError(
      'INVALID_INPUT',
      'Vidu 本地校验未通过：' + localConstraint(error.message)
    )
  if (status === 429) throw new ViduCliError('UPSTREAM_RATE_LIMIT', 'Vidu 请求触发限流，请稍后重试')
  if (status === 401 || status === 403)
    throw new ViduCliError('UPSTREAM_AUTH', 'Vidu 拒绝授权，请检查 Token、会员权益和模型权限')
  if (submit) {
    if ([400, 402, 404, 413, 422].includes(status))
      throw new ViduCliError(
        'INVALID_INPUT',
        `Vidu 未接受请求（HTTP ${status}），请检查模型参数、额度与权限`
      )
    // Transport failures and ambiguous HTTP responses cannot prove no work was created.
    throw new ViduCliError(
      'TASK_OUTCOME_UNKNOWN',
      'Vidu 提交状态未知，请先核对原任务，避免重复计费'
    )
  }
  if (status >= 500) throw new ViduCliError('TIMEOUT', 'Vidu 暂时无法查询，请稍后继续核对')
  throw new ViduCliError('VIDU_CLI_FAILED', 'Vidu 查询未成功，请检查 Token、网络与任务状态')
}

function stopped(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ViduCliError('CANCELLED', STOPPED)
}

export async function runViduJson(
  credentials: ViduCredentials,
  args: string[],
  signal?: AbortSignal,
  timeoutMs = 120_000,
  beforeSend?: BeforeSend
): Promise<Record<string, unknown>> {
  const baseURL = validateViduBaseURL(credentials.baseURL)
  if (!credentials.apiKey.trim()) throw new ViduCliError('PROVIDER_NO_KEY', '请配置 Vidu Token')
  stopped(signal)
  const selected = await resolveViduBinary(args[0] === 'task' && args[1] === 'get')
  const submit = args[0] === 'task' && args[1] === 'submit'
  let directory: string | undefined
  try {
    // Long Unicode prompts + 70 Windows paths can exceed CreateProcess's UTF-16
    // command line limit. Do not truncate the prompt or drop any references.
    if (process.platform === 'win32' && submit && args.join(' ').length > 24_000) {
      const index = args.findIndex((arg) => arg.startsWith('--prompt='))
      if (index >= 0) {
        try {
          directory = await mkdtemp(join(tmpdir(), 'canvas-vidu-'))
          const file = join(directory, 'prompt.txt')
          await writeFile(file, args[index].slice('--prompt='.length), { mode: 0o600, flag: 'wx' })
          args = args.map((arg, i) => (i === index ? `--prompt-path=${file}` : arg))
        } catch {
          throw new ViduCliError('INVALID_INPUT', 'Vidu 长提示词准备失败，请检查本机临时目录')
        }
      }
      if (args.join(' ').length + selected.length + args.length * 2 >= 32_767)
        throw new ViduCliError(
          'INVALID_INPUT',
          '参考素材路径总长度超出 Windows 限制，请缩短项目路径'
        )
    }
    stopped(signal)
    await beforeSend?.()
    stopped(signal)
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const child = spawn(selected, args, {
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, VIDU_TOKEN: credentials.apiKey, VIDU_BASE_URL: baseURL }
      })
      const chunks: Buffer[] = []
      let bytes = 0
      let settled = false
      const finish = (error?: Error, data?: Record<string, unknown>): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve(data!)
      }
      const abort = (): void => {
        child.kill()
        finish(new ViduCliError('CANCELLED', STOPPED))
      }
      const timer = setTimeout(() => {
        child.kill()
        finish(new ViduCliError('TIMEOUT', 'Vidu CLI 调用超时，请核对原任务，避免重复提交'))
      }, timeoutMs)
      signal?.addEventListener('abort', abort, { once: true })
      child.stdout.on('data', (chunk: Buffer) => {
        if (settled) return
        bytes += chunk.length
        if (bytes <= 2 * 1024 * 1024) chunks.push(chunk)
        else {
          child.kill()
          finish(new ViduCliError('VIDU_BAD_OUTPUT', 'Vidu CLI 输出超过限制，请核对原任务'))
        }
      })
      child.stderr.on('data', () => {})
      child.on('error', () => finish(new ViduCliError('VIDU_CLI_MISSING', INSTALL)))
      child.on('close', (code) => {
        if (settled) return
        try {
          finish(undefined, readCliResponse(Buffer.concat(chunks).toString('utf8'), code, submit))
        } catch (error) {
          finish(error as Error)
        }
      })
      if (signal?.aborted) abort()
    })
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
  }
}

function receipt(data: Record<string, unknown>): string {
  if (typeof data.task_id !== 'string' || !TASK_ID.test(data.task_id))
    throw new ViduCliError('VIDU_BAD_OUTPUT', 'Vidu 未返回有效任务 ID，请核对原任务，避免重复提交')
  return data.task_id
}

export async function submitViduImageWithPaths(
  credentials: ViduCredentials,
  input: ViduImageArgs,
  signal?: AbortSignal,
  beforeSend?: BeforeSend
): Promise<string> {
  return receipt(
    await runViduJson(credentials, buildViduImageArgs(input), signal, 300_000, beforeSend)
  )
}

async function preflightClips(
  input: ViduVideoArgs,
  kind: 'audio' | 'video',
  signal?: AbortSignal
): Promise<void> {
  const paths = kind === 'audio' ? input.audioPaths : input.videoPaths
  if (!paths?.length) return
  const durations: number[] = []
  for (const path of paths) {
    stopped(signal)
    const ext = extname(path).toLowerCase()
    if (kind === 'audio' && !['.mp3', '.wav'].includes(ext))
      throw new ViduCliError('INVALID_INPUT', 'Vidu 参考音频须为 WAV 或 MP3')
    if (kind === 'video' && input.modelId !== VIDU_Q2_PRO_MODEL && !['.mp4', '.mov'].includes(ext))
      throw new ViduCliError('INVALID_INPUT', '该模型参考视频须为 MP4 或 MOV')
    const result = await probeMedia(path)
    // The official CLI has native parsers and checks all media before upload.
    // Only Q2 Pro depends on us to prevent silent truncation of its references.
    if (!result.ok && result.missingTool && input.modelId !== VIDU_Q2_PRO_MODEL) continue
    if (!result.ok || result.meta.kind !== kind || !result.meta.durationMs)
      throw new ViduCliError('INVALID_INPUT', '无法核算 Vidu 参考音视频时长，请检查素材和 FFprobe')
    durations.push(result.meta.durationMs)
  }
  validateViduClipDurations(input, kind, durations)
}

export async function submitViduWithPaths(
  credentials: ViduCredentials,
  input: ViduVideoArgs,
  signal?: AbortSignal,
  beforeSend?: BeforeSend
): Promise<string> {
  const args = buildViduVideoArgs(input)
  await preflightClips(input, 'video', signal)
  await preflightClips(input, 'audio', signal)
  return receipt(await runViduJson(credentials, args, signal, 600_000, beforeSend))
}

export async function pollVidu(
  credentials: ViduCredentials,
  taskId: string,
  signal?: AbortSignal,
  kind?: 'image' | 'video'
): Promise<ReturnType<typeof classifyViduTask>> {
  if (!TASK_ID.test(taskId)) throw new ViduCliError('INVALID_INPUT', 'Vidu 任务 ID 无效')
  const data = await runViduJson(credentials, ['task', 'get', taskId, '--details'], signal, 45_000)
  if (data.task_id !== taskId || (kind && data.type && !String(data.type).endsWith('2' + kind)))
    throw new ViduCliError('VIDU_BAD_OUTPUT', 'Vidu 返回的任务 ID 或类型不匹配')
  return classifyViduTask(data)
}

function asGatewayError(error: unknown): GatewayError {
  if (error instanceof GatewayError) return error
  if (error instanceof ViduCliError) return new GatewayError(error.code, error.message)
  return new GatewayError('VIDU_CLI_FAILED', 'Vidu 调用未完成，请核对原任务')
}

/** Exactly one write. Once an ID exists all further operations are read-only. */
export async function generateImageWithVidu(
  credentials: ViduCredentials,
  input: ViduImageArgs,
  signal?: AbortSignal,
  onAccepted?: (taskId: string) => void | Promise<void>,
  resumeTaskId?: string,
  beforeSend?: BeforeSend,
  onRejected?: () => void
): Promise<string> {
  try {
    let id = resumeTaskId
    if (id === undefined) {
      let reserved = false
      try {
        id = await submitViduImageWithPaths(credentials, input, signal, async () => {
          await beforeSend?.()
          reserved = true
        })
      } catch (error) {
        // Release a journal reservation only for an explicit rejection. Never
        // clear an active receipt because a query failed or the user stopped.
        if (
          reserved &&
          error instanceof ViduCliError &&
          ['INVALID_INPUT', 'UPSTREAM_AUTH', 'UPSTREAM_RATE_LIMIT'].includes(error.code)
        )
          onRejected?.()
        throw error
      }
      await onAccepted?.(id)
    }
    const deadline = Date.now() + 15 * 60_000
    let transientFailures = 0
    while (Date.now() < deadline) {
      stopped(signal)
      try {
        const state = await pollVidu(credentials, id, signal, 'image')
        transientFailures = 0
        if (state.status === 'succeeded' && state.url) return state.url
        if (state.status === 'failed') {
          onRejected?.()
          throw new ViduCliError('GEN_FAILED', 'Vidu 远端图片任务失败')
        }
        if (state.status === 'cancelled')
          throw new ViduCliError('CANCELLED', 'Vidu 远端图片任务已取消')
        if (state.status === 'unknown')
          throw new ViduCliError('VIDU_BAD_OUTPUT', 'Vidu 图片任务未返回有效产物')
      } catch (error) {
        if (
          !(error instanceof ViduCliError) ||
          !['TIMEOUT', 'UPSTREAM_RATE_LIMIT', 'VIDU_CLI_FAILED'].includes(error.code) ||
          ++transientFailures >= 5
        )
          throw error
      }
      await wait(2_000 * (1 + transientFailures), undefined, { signal }).catch(() =>
        stopped(signal)
      )
    }
    throw new ViduCliError('TIMEOUT', 'Vidu 图片任务等待超时，请继续核对原任务')
  } catch (error) {
    throw asGatewayError(error)
  }
}

export function viduMediaPath(
  id: string,
  kind: 'image' | 'audio' | 'video',
  projectId: string
): string {
  return cliProjectMediaPath(id, kind, projectId, 'Vidu 参考素材')
}

export async function submitVideoWithVidu(
  provider: ProviderConfig,
  input: VideoSubmitInput,
  beforeSend?: BeforeSend
): Promise<string> {
  try {
    const imageIds = input.referenceImageMediaIds ?? []
    const videoIds = [...(input.referenceVideoMediaIds ?? [])]
    if (input.referenceVideoMediaId && !videoIds.includes(input.referenceVideoMediaId))
      videoIds.push(input.referenceVideoMediaId)
    const audioIds = input.referenceAudioMediaIds ?? []
    const hasReferences = imageIds.length + videoIds.length + audioIds.length > 0
    const mode =
      input.mode ??
      (input.lastFrameMediaId
        ? 'first-last-frame'
        : input.firstFrameMediaId
          ? 'first-frame'
          : hasReferences
            ? 'reference'
            : 'text')
    const profile = viduVideoProfile(input.modelId, mode)
    if (!profile) throw new ViduCliError('VIDU_MODEL_UNSUPPORTED', '不支持该 Vidu 视频模型')
    if (
      (hasReferences && mode !== 'reference') ||
      (input.firstFrameMediaId && mode !== 'first-frame' && mode !== 'first-last-frame') ||
      (input.lastFrameMediaId && mode !== 'first-last-frame')
    )
      throw new ViduCliError('INVALID_INPUT', 'Vidu 首尾帧与多参考不能混用')
    const images =
      mode === 'first-last-frame'
        ? [input.firstFrameMediaId, input.lastFrameMediaId]
        : mode === 'first-frame'
          ? [input.firstFrameMediaId]
          : imageIds
    return await submitViduWithPaths(
      provider,
      {
        modelId: input.modelId,
        mode,
        prompt: input.prompt,
        duration: input.params?.duration ?? profile.defaultDuration,
        resolution: input.params?.resolution ?? profile.defaultResolution,
        ratio: input.params?.ratio,
        generateAudio: input.params?.generateAudio,
        imagePaths: images.map((id) => viduMediaPath(id ?? '', 'image', input.projectId)),
        videoPaths: videoIds.map((id) => viduMediaPath(id, 'video', input.projectId)),
        audioPaths: audioIds.map((id) => viduMediaPath(id, 'audio', input.projectId))
      },
      undefined,
      beforeSend
    )
  } catch (error) {
    throw asGatewayError(error)
  }
}

export async function pollVideoWithVidu(
  provider: ProviderConfig,
  taskId: string
): Promise<ReturnType<typeof classifyViduTask>> {
  try {
    return await pollVidu(provider, taskId, undefined, 'video')
  } catch (error) {
    throw asGatewayError(error)
  }
}
