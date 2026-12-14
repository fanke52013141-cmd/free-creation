// 即梦（Dreamina）本机 CLI 通道 —— 进程与落盘层。
//
// 纯协议（子命令组装、stdout 归一化）在 @shared/dreamina-cli，这一层只负责：
//   - 找到并调用本机二进制；
//   - 登录态 / 版本 / 余额探测；
//   - 把项目相对媒体路径还原成本地绝对路径；
//   - 单机串行队列。
//
// 与 HTTP 供应商的根本差别决定了这些约束：
//   1. 凭据是本机 OAuth 登录态（~/.dreamina_cli），没有 Base URL / API Key；
//   2. stdout 的 JSON 是唯一协议（无版本契约），必须严格解析；
//   3. 提交即扣会员额度且没有幂等键——提交阶段绝不能重试（见 video.ts W1 特例）；
//   4. 只用 query_result --download_dir 提取正式产物，签名地址与本地路径不出适配器。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app } from 'electron'
import {
  buildImageArgs,
  buildVideoArgs,
  classifyDreaminaTask,
  classifyLoginCheck,
  DreaminaCliError,
  parseLoginMaterial,
  type DreaminaImageArgs,
  type DreaminaVideoArgs,
  type DreaminaLoginMaterialResult,
  type DreaminaTaskState
} from '../../shared/dreamina-cli'
import type { VideoSubmitInput } from '../../shared/contracts'
import type { DreaminaLoginCheckResult } from '../../shared/contracts'
import { dreaminaImageProfile, dreaminaVideoProfile } from '../../shared/dreamina-models'
import {
  downloadDreaminaImage,
  downloadDreaminaVideo,
  dreaminaMediaPath,
  validateDreaminaClips,
  validateDreaminaImages
} from './dreamina-media'
import { GatewayError } from './factory'
import { opaqueId } from './protocol-ids'

export { dreaminaMediaPath }

const VERSION_TIMEOUT_MS = 20_000
const RUN_TIMEOUT_MS = 120_000
const POLL_INTERVAL_MS = 2_000
const POLL_TIMEOUT_MS = 15 * 60_000

/** 安装提示只在这里写一次，避免各处错误文案漂移。 */
const INSTALL_HINT =
  '未找到即梦 CLI。请先安装：curl -s https://jimeng.jianying.com/cli | bash（Windows 需在 Git Bash 中执行），' +
  '或设置环境变量 CANVAS_STUDIO_DREAMINA_PATH 指向 dreamina 可执行文件。'

const LOGIN_HINT = '即梦尚未登录：请先执行 dreamina login 完成 OAuth 授权，再回到画布重试。'

interface RunResult {
  stdout: string
  stderr: string
  code: number | null
}

/**
 * 二进制探测顺序：环境变量 → 打包内副本 → PATH → 安装脚本的默认落点。
 * 发行安装包把即梦 CLI 放在 resources/bin（extraResources），用户无需自行下载；
 * 显式指定时只使用该程序，不悄悄切到另一账号或另一版本。
 */
function binaryCandidates(): string[] {
  const candidates: string[] = []
  const override = process.env.CANVAS_STUDIO_DREAMINA_PATH?.trim()
  if (override) return [override]
  const exe = process.platform === 'win32' ? 'dreamina.exe' : 'dreamina'
  try {
    if (app.isPackaged) candidates.push(join(process.resourcesPath, 'bin', exe))
  } catch {
    // 非 Electron 运行时（单测等）忽略打包内候选
  }
  candidates.push('dreamina')
  const home = process.env.USERPROFILE?.trim() || process.env.HOME?.trim()
  if (home) {
    candidates.push(join(home, 'bin', exe))
    candidates.push(join(home, '.local', 'bin', exe))
  }
  return [...new Set(candidates)]
}

let cachedBinary: string | undefined
let cachedVersion: string | undefined

function spawnDreamina(
  binary: string,
  args: string[],
  signal?: AbortSignal,
  timeoutMs = RUN_TIMEOUT_MS
): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binary, args, {
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch {
      reject(new GatewayError('DREAMINA_CLI_FAILED', '即梦 CLI 启动失败'))
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (error: Error | null, result?: RunResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(result as RunResult)
    }
    let interrupted: GatewayError | undefined
    const stop = (error: GatewayError): void => {
      if (settled || interrupted) return
      interrupted = error
      // 等 close 再释放串行槽与下载目录，否则被终止的 CLI 可能继续写入。
      child.kill('SIGKILL')
    }
    const onAbort = (): void => stop(new GatewayError('CANCELLED', '已取消'))
    const timer = setTimeout(() => {
      stop(
        new GatewayError('DREAMINA_TIMEOUT', `即梦 CLI 调用超过 ${Math.round(timeoutMs / 1000)} 秒`)
      )
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length + chunk.length > 4 * 1024 * 1024)
        stop(new GatewayError('DREAMINA_BAD_OUTPUT', '即梦 CLI 返回内容过大'))
      else stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-64 * 1024)
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish(
        new GatewayError(
          error.code === 'ENOENT' ? 'DREAMINA_CLI_MISSING' : 'DREAMINA_CLI_FAILED',
          error.code === 'ENOENT' ? INSTALL_HINT : '即梦 CLI 运行失败'
        )
      )
    })
    child.on('close', (code) => finish(interrupted ?? null, { stdout, stderr, code }))
  })
}

function parseJsonOutput(stdout: string): Record<string, unknown> {
  const text = stdout.trim()
  if (!text) return {}
  const parse = (candidate: string): Record<string, unknown> | null => {
    try {
      const value = JSON.parse(candidate, (key, item, context?: { source?: string }) => {
        // Go JSON 可能直接输出超出 Number 安全范围的整型用户 / 任务 ID。
        if ((key !== 'user_id' && key !== 'submit_id') || typeof item !== 'number') return item
        const exact = context?.source ?? (Number.isSafeInteger(item) ? String(item) : '')
        return /^\d+$/.test(exact) ? exact : null
      }) as unknown
      return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
  const direct = parse(text)
  if (direct) return direct
  // CLI 偶尔会在 JSON 之外打印一句提示；只截取最外层对象，不做宽松猜测。
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    const nested = parse(text.slice(start, end + 1))
    if (nested) return nested
  }
  throw new GatewayError('DREAMINA_BAD_OUTPUT', '即梦 CLI 返回无法解析')
}

function failureFrom(result: RunResult): GatewayError {
  const text = `${result.stderr}\n${result.stdout}`.trim()
  if (/ExceedConcurrencyLimit|ret["\s:=]+1310\b/i.test(text))
    return new GatewayError(
      'DREAMINA_CONCURRENCY_LIMIT',
      '即梦并发已达上限，请等待其他任务结束，未自动重投'
    )
  if (text.includes('AigcComplianceConfirmationRequired'))
    return new GatewayError(
      'DREAMINA_COMPLIANCE_REQUIRED',
      '该模型首次使用需要在即梦 Web 端先用它生成一次，然后回到画布重试'
    )
  if (text.includes('未检测到有效登录态') || /please\s+log\s*in|not\s+logged/i.test(text))
    return new GatewayError('DREAMINA_AUTH_REQUIRED', LOGIN_HINT)
  if (
    /ret["\s:=]+1015\b|get_history_by_ids failed|ECONNRESET|ETIMEDOUT|timeout|EOF|\b50[234]\b/i.test(
      text
    )
  )
    return new GatewayError('DREAMINA_TRANSIENT', '即梦 CLI 暂时无法查询任务')
  return new GatewayError('DREAMINA_CLI_FAILED', `即梦 CLI 执行失败（exit ${result.code ?? '?'}）`)
}

async function resolveBinary(): Promise<string> {
  if (cachedBinary) return cachedBinary
  let lastError: unknown
  for (const candidate of binaryCandidates()) {
    try {
      const result = await spawnDreamina(candidate, ['--version'], undefined, VERSION_TIMEOUT_MS)
      if (result.code === 0) {
        try {
          cachedVersion = parseVersion(parseJsonOutput(result.stdout))
        } catch {
          cachedVersion = undefined
        }
        cachedBinary = candidate
        return candidate
      }
    } catch (error) {
      lastError = error
    }
  }
  if (lastError instanceof GatewayError && lastError.code !== 'DREAMINA_CLI_MISSING')
    throw lastError
  throw new GatewayError('DREAMINA_CLI_MISSING', INSTALL_HINT)
}

function parseVersion(info: Record<string, unknown>): string | undefined {
  if (typeof info.version !== 'string') return undefined
  return /^v?(\d{1,6}\.\d{1,6}\.\d{1,6})$/i.exec(info.version)?.[1]
}

function hasCurrentCli(): boolean {
  if (!cachedVersion) return false
  const [major, minor, patch] = cachedVersion.split('.').map(Number)
  return major > 1 || (major === 1 && (minor > 4 || (minor === 4 && patch >= 22)))
}

// 历史六款继续兼容原客户端；扩展目录的最低版本是本次实际核过命令帮助的版本，
// 不是声称更早版本一定不支持。恢复原单不走此门槛。
const LEGACY_MODELS = new Set([
  '5.0',
  '5.0Pro',
  'seedance2.0_vip',
  'seedance2.0fast_vip',
  'seedance2.0mini',
  'seedance2.5'
])

function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new GatewayError('CANCELLED', '已取消')
}

interface RunOptions {
  signal?: AbortSignal
  timeoutMs?: number
  beforeSend?: () => void | Promise<void>
  submitModel?: string
}

async function runJson(args: string[], options: RunOptions = {}): Promise<Record<string, unknown>> {
  checkCancelled(options.signal)
  const binary = await resolveBinary()
  if (options.submitModel && !LEGACY_MODELS.has(options.submitModel) && !hasCurrentCli())
    throw new GatewayError(
      'DREAMINA_CLI_VERSION',
      '此模型需要可识别的即梦 CLI 1.4.22 或更高版本，请先更新本机 CLI'
    )
  checkCancelled(options.signal)
  if (options.beforeSend) await options.beforeSend()
  checkCancelled(options.signal)
  // 提交已经记账后不 kill，优先收回 submit_id。取消只终止后续查询，不能丢失可恢复的上游 ID。
  const result = await spawnDreamina(
    binary,
    args,
    options.submitModel ? undefined : options.signal,
    options.timeoutMs
  )
  let data: Record<string, unknown>
  try {
    data = parseJsonOutput(result.stdout)
  } catch (error) {
    if (result.code !== 0) throw failureFrom(result)
    throw error
  }
  // 进程退码与协议状态不是一回事。有 ID 的付费提交即便进程退码非零也须保存原单。
  if (
    options.submitModel &&
    (opaqueId(data.submit_id) || classifyDreaminaTask(data).status === 'failed')
  )
    return data
  if (
    result.code !== 0 ||
    (data.ret !== undefined && String(data.ret) !== '0') ||
    (data.error && !data.gen_status)
  )
    throw failureFrom(result)
  return data
}

/** 纯协议层抛的是 DreaminaCliError；在 main 边界统一收敛成网关错误码。 */
function toGatewayError(error: unknown): never {
  if (error instanceof DreaminaCliError) throw new GatewayError(error.code, error.message)
  throw error
}

/**
 * 刚提交后的一小段时间里，CLI 的 query_result 会返回 `get_history_by_ids failed: ret=1015`，
 * 稍后同一 submit_id 又能正常查出——这是记录尚未可查的瞬时错误，不能当成任务失败。
 */
export function isTransientQueryError(error: unknown): boolean {
  if (!(error instanceof GatewayError)) return false
  return (
    error.code === 'DREAMINA_TRANSIENT' ||
    error.code === 'DREAMINA_TIMEOUT' ||
    (error.code === 'DREAMINA_CLI_FAILED' &&
      /ret=1015|get_history_by_ids failed|ECONNRESET|ETIMEDOUT|timeout|EOF|502|503|504/i.test(
        error.message
      ))
  )
}

export interface DreaminaProbe {
  version: string
  loggedIn: boolean
  accountFingerprint?: string
  vipLevel?: string
  credit?: number
  message: string
}

async function readCredit(): Promise<Omit<DreaminaProbe, 'version' | 'message'>> {
  const info = await runJson(['user_credit'], { timeoutMs: VERSION_TIMEOUT_MS })
  const userId = opaqueId(info.user_id)
  const credit =
    typeof info.total_credit === 'number' && Number.isFinite(info.total_credit)
      ? info.total_credit
      : undefined
  if (!userId && credit === undefined)
    throw new GatewayError('DREAMINA_BAD_OUTPUT', '无法确认即梦账号状态，请检查 CLI 版本与登录状态')
  return {
    loggedIn: true,
    ...(userId
      ? {
          accountFingerprint: createHash('sha256')
            .update('dreamina:' + userId)
            .digest('hex')
        }
      : {}),
    ...(credit !== undefined ? { credit } : {}),
    ...(typeof info.vip_level === 'string' && /^[\p{L}\d _-]{1,24}$/u.test(info.vip_level)
      ? { vipLevel: info.vip_level }
      : {})
  }
}

/** 不读取 OAuth 凭据文件。余额或版本会变，禁止将其用作账号身份。 */
async function checkAccountInSlot(expected?: string): Promise<string> {
  const { accountFingerprint } = await readCredit()
  if (!accountFingerprint)
    throw new GatewayError(
      'DREAMINA_BAD_OUTPUT',
      '即梦 CLI 未提供可用于校验的账号标识，请检查版本或重新登录'
    )
  if (expected !== undefined && expected !== accountFingerprint)
    throw new GatewayError('PROVIDER_DRIFTED', '即梦已切换账号，请切回原账号后继续')
  return accountFingerprint
}

/** 付费前的只读检查失败与已发单但回执损坏必须分开，前者可安全提示用户重新检查。 */
async function checkSubmissionAccount(expected?: string): Promise<void> {
  if (expected === undefined) return
  try {
    await checkAccountInSlot(expected)
  } catch (error) {
    if (
      error instanceof GatewayError &&
      ['PROVIDER_DRIFTED', 'DREAMINA_CLI_MISSING', 'DREAMINA_AUTH_REQUIRED'].includes(error.code)
    )
      throw error
    throw new GatewayError(
      'DREAMINA_ACCOUNT_UNVERIFIED',
      '暂时无法核对即梦登录账号，未提交生成任务'
    )
  }
}

export function assertDreaminaAccount(expected?: string): Promise<string> {
  return withDreaminaSlot(() => checkAccountInSlot(expected))
}

/** 只读探测版本、登录态、余额；历史 CLI 缺少 user_id 时只展示状态，不构造绑定。 */
export function probeDreamina(): Promise<DreaminaProbe> {
  return withDreaminaSlot(async () => {
    cachedVersion = parseVersion(await runJson(['--version'], { timeoutMs: VERSION_TIMEOUT_MS }))
    const version = cachedVersion ?? 'unknown'
    try {
      const account = await readCredit()
      const { vipLevel, credit } = account
      const hint = hasCurrentCli() ? '' : '；扩展模型需即梦 CLI 1.4.22 或以上'
      const message = `即梦 CLI ${version} · 已登录${vipLevel ? `（${vipLevel}）` : ''}${credit !== undefined ? `，额度 ${credit}` : ''}${hint}`
      return { version, ...account, message }
    } catch (error) {
      if (!(error instanceof GatewayError) || error.code !== 'DREAMINA_AUTH_REQUIRED') throw error
      return { version, loggedIn: false, message: `即梦 CLI ${version} · ${LOGIN_HINT}` }
    }
  })
}

/**
 * CLI 是单机单登录态的进程：画布多选运行与循环并发都会打到这里，
 * 用一个串行队列兜住，避免两个子进程同时操作同一份登录态。
 */
let slot: Promise<unknown> = Promise.resolve()
export function withDreaminaSlot<T>(task: () => Promise<T>): Promise<T> {
  const result = slot.then(task, task)
  slot = result.then(
    () => undefined,
    () => undefined
  )
  return result
}

function taskId(value: unknown): string {
  const id = opaqueId(value)
  if (!id)
    throw new GatewayError(
      'DREAMINA_BAD_OUTPUT',
      '即梦未返回有效任务号，请先在即梦端核对任务，勿重复提交'
    )
  return id
}

/** 每个子进程独占本机 OAuth 槽；排队等待时不占槽，避免长任务堵住所有其他节点。 */
async function queryTask(
  submitId: string,
  expectedAccount?: string,
  signal?: AbortSignal,
  directory?: string
): Promise<DreaminaTaskState> {
  const id = taskId(submitId)
  try {
    return await withDreaminaSlot(async () => {
      checkCancelled(signal)
      if (expectedAccount !== undefined) await checkAccountInSlot(expectedAccount)
      const args = ['query_result', `--submit_id=${id}`]
      if (directory) args.push(`--download_dir=${directory}`)
      const data = await runJson(args, { signal })
      if (opaqueId(data.submit_id) !== id)
        throw new GatewayError('TASK_OUTCOME_UNKNOWN', '即梦回执任务号缺失或不一致，请续查原任务')
      return classifyDreaminaTask(data)
    })
  } catch (error) {
    if (error instanceof GatewayError && ['CANCELLED', 'TASK_OUTCOME_UNKNOWN'].includes(error.code))
      throw error
    if (!directory && isTransientQueryError(error)) return { status: 'running' }
    // 上游已经受理，账号漂移或查询失败不能把任务写为确定失败或触发重新计费。
    const reason =
      error instanceof GatewayError &&
      ['PROVIDER_DRIFTED', 'DREAMINA_AUTH_REQUIRED'].includes(error.code)
        ? '请确认即梦登录状态并切回原账号'
        : '即梦任务暂时无法确认'
    throw new GatewayError('TASK_OUTCOME_UNKNOWN', reason + '，请续查原任务，勿重复提交')
  }
}

async function downloadTask(
  id: string,
  directory: string,
  expectedAccount?: string,
  signal?: AbortSignal
): Promise<void> {
  const state = await queryTask(id, expectedAccount, signal, directory)
  if (state.status !== 'succeeded')
    throw new GatewayError('DOWNLOAD_FAILED', '即梦正式产物尚未就绪，请续查原任务，勿重复提交')
  checkCancelled(signal)
}

async function pollImage(
  id: string,
  initial: DreaminaTaskState | undefined,
  signal?: AbortSignal,
  onRejected?: () => void,
  expectedAccount?: string
): Promise<string> {
  const deadline = Date.now() + POLL_TIMEOUT_MS
  let state = initial ?? (await queryTask(id, expectedAccount, signal))
  for (;;) {
    checkCancelled(signal)
    if (state.status === 'succeeded')
      return downloadDreaminaImage((directory) =>
        downloadTask(id, directory, expectedAccount, signal)
      )
    if (state.status === 'failed') {
      onRejected?.()
      throw new GatewayError('DREAMINA_TASK_FAILED', state.error ?? '即梦生图失败')
    }
    if (state.status === 'cancelled') throw new GatewayError('CANCELLED', '即梦任务已取消')
    if (state.status === 'unknown' || Date.now() > deadline)
      throw new GatewayError('TASK_OUTCOME_UNKNOWN', '即梦任务结果未确认，请续查原任务，勿重复提交')
    // 尊重供应商的排队估计，但不要把估计时间误当终态；取消无需等待下个轮询周期。
    const waitMs = Math.min(
      30_000,
      Math.max(POLL_INTERVAL_MS, (state.estimatedSeconds ?? 0) * 1000)
    )
    await delay(waitMs, undefined, { signal }).catch((error: unknown) => {
      checkCancelled(signal)
      throw error
    })
    state = await queryTask(id, expectedAccount, signal)
  }
}

/** 回调次序为：记账 → 唯一一次提交 → 保存原单 ID。续查绕开提交及原素材的读取。 */
export async function generateImageWithDreamina(
  req: DreaminaImageArgs,
  signal?: AbortSignal,
  onAccepted?: (taskId: string) => void,
  resumeTaskId?: string,
  beforeSend?: () => void | Promise<void>,
  onRejected?: () => void,
  expectedAccountFingerprint?: string
): Promise<string> {
  checkCancelled(signal)
  if (resumeTaskId !== undefined)
    return pollImage(
      taskId(resumeTaskId),
      undefined,
      signal,
      onRejected,
      expectedAccountFingerprint
    )
  let args: string[]
  try {
    args = buildImageArgs(req)
  } catch (error) {
    toGatewayError(error)
  }
  await validateDreaminaImages(req.referencePaths)
  const submitted = await withDreaminaSlot(async () => {
    checkCancelled(signal)
    await checkSubmissionAccount(expectedAccountFingerprint)
    try {
      return await runJson(args, {
        signal,
        beforeSend,
        submitModel: dreaminaImageProfile(req.modelId)!.id
      })
    } catch (error) {
      if (
        error instanceof GatewayError &&
        [
          'DREAMINA_CONCURRENCY_LIMIT',
          'DREAMINA_COMPLIANCE_REQUIRED',
          'DREAMINA_AUTH_REQUIRED'
        ].includes(error.code)
      )
        onRejected?.()
      throw error
    }
  })
  const state = classifyDreaminaTask(submitted)
  if (state.status === 'failed' && !opaqueId(submitted.submit_id)) {
    onRejected?.()
    throw new GatewayError('DREAMINA_TASK_FAILED', state.error ?? '即梦生图失败')
  }
  const id = taskId(submitted.submit_id)
  onAccepted?.(id)
  // 部分提交只回任务号；有号无状态也只查询原单。
  return pollImage(
    id,
    state.status === 'unknown' ? undefined : state,
    signal,
    onRejected,
    expectedAccountFingerprint
  )
}

/**
 * Main 内部也供用户明确确认的单项模型验证使用，验证方传临时合成素材，不写入媒体库。
 * 此函数不接受 IPC 调用；画布、Agent 和节点流必须先用下方的项目级 mediaId 接口。
 */
export async function submitDreaminaVideoWithPaths(
  req: DreaminaVideoArgs,
  signal?: AbortSignal,
  expectedAccountFingerprint?: string,
  beforeSend?: () => Promise<void>
): Promise<string> {
  checkCancelled(signal)
  let args: string[]
  try {
    args = buildVideoArgs(req)
  } catch (error) {
    toGatewayError(error)
  }
  const profile = dreaminaVideoProfile(req.modelId)!
  await validateDreaminaImages([
    ...(req.firstFramePath ? [req.firstFramePath] : []),
    ...(req.lastFramePath ? [req.lastFramePath] : []),
    ...(req.referenceImagePaths ?? [])
  ])
  await validateDreaminaClips(req.referenceVideoPaths ?? [], 'video', profile.maxReferenceDuration)
  await validateDreaminaClips(req.referenceAudioPaths ?? [], 'audio', profile.maxReferenceDuration)
  return withDreaminaSlot(async () => {
    checkCancelled(signal)
    await checkSubmissionAccount(expectedAccountFingerprint)
    const submitted = await runJson(args, { signal, beforeSend, submitModel: profile.id })
    const state = classifyDreaminaTask(submitted)
    // 一旦有 ID，交给统一视频任务管线记录并按该 ID 确认终态。
    if (state.status === 'failed' && !opaqueId(submitted.submit_id))
      throw new GatewayError('DREAMINA_TASK_FAILED', state.error ?? '即梦视频生成失败')
    return taskId(submitted.submit_id)
  })
}

export async function submitVideoWithDreamina(
  input: VideoSubmitInput,
  beforeSend?: () => Promise<void>,
  expectedAccountFingerprint?: string
): Promise<string> {
  const { projectId, params } = input
  const videos = [
    ...new Set([
      ...(input.referenceVideoMediaIds ?? []),
      ...(input.referenceVideoMediaId ? [input.referenceVideoMediaId] : [])
    ])
  ]
  const images = input.referenceImageMediaIds ?? []
  const audios = input.referenceAudioMediaIds ?? []
  const mode =
    input.mode ??
    (input.lastFrameMediaId
      ? 'first-last-frame'
      : input.firstFrameMediaId
        ? 'first-frame'
        : images.length + audios.length + videos.length
          ? 'reference'
          : 'text')
  if (!params?.resolution) throw new GatewayError('INVALID_INPUT', '即梦视频必须指定清晰度')
  return submitDreaminaVideoWithPaths(
    {
      modelId: input.modelId,
      mode,
      prompt: input.prompt.trim(),
      resolution: params.resolution,
      ratio: params.ratio,
      duration: params.duration,
      ...(input.firstFrameMediaId
        ? {
            firstFramePath: dreaminaMediaPath(input.firstFrameMediaId, '首帧', projectId, 'image')
          }
        : {}),
      ...(input.lastFrameMediaId
        ? {
            lastFramePath: dreaminaMediaPath(input.lastFrameMediaId, '尾帧', projectId, 'image')
          }
        : {}),
      referenceImagePaths: images.map((id) => dreaminaMediaPath(id, '参考图', projectId, 'image')),
      referenceVideoPaths: videos.map((id) =>
        dreaminaMediaPath(id, '参考视频', projectId, 'video')
      ),
      referenceAudioPaths: audios.map((id) => dreaminaMediaPath(id, '参考音频', projectId, 'audio'))
    },
    undefined,
    expectedAccountFingerprint,
    beforeSend
  )
}

type DreaminaVideoState = DreaminaTaskState & { downloadTo?: (target: string) => Promise<void> }

/** 只在视频统一入库路径拿到锁和暂存位置后才下载，恢复时绝不重新提交。 */
export async function pollVideoWithDreamina(
  upstreamId: string,
  expectedAccountFingerprint?: string
): Promise<DreaminaVideoState> {
  const state = await queryTask(upstreamId, expectedAccountFingerprint)
  if (state.status !== 'succeeded') return state
  return {
    status: 'succeeded',
    downloadTo: (target) =>
      downloadDreaminaVideo(target, (directory) =>
        downloadTask(upstreamId, directory, expectedAccountFingerprint)
      )
  }
}

/** 供诊断/设置面板展示当前 CLI 版本；未探测过时为 undefined。 */
export function currentDreaminaVersion(): string | undefined {
  return cachedVersion
}

// ── OAuth 设备流登录（设置面板一键登录） ───────────────────────────

/**
 * 发起设备流登录：`login --headless` 只打印授权材料就退出，不在主进程里阻塞等待。
 * 浏览器由 IPC 层调用 shell.openExternal 打开；面板随后用 checklogin 轮询结果。
 */
export function logoutDreamina(): Promise<{ loggedOut: true }> {
  return withDreaminaSlot(async () => {
    const binary = await resolveBinary()
    const result = await spawnDreamina(binary, ['logout'], undefined, 60_000)
    if (result.code !== 0) throw new GatewayError('DREAMINA_LOGOUT_FAILED', '即梦退出登录失败')
    allowPreviousLoginCodes = false
    currentLoginCode = undefined
    return { loggedOut: true }
  })
}

let allowPreviousLoginCodes = true
let currentLoginCode: string | undefined

export function startDreaminaLogin(): Promise<DreaminaLoginMaterialResult> {
  return withDreaminaSlot(startDreaminaLoginInSlot)
}

async function startDreaminaLoginInSlot(): Promise<DreaminaLoginMaterialResult> {
  const binary = await resolveBinary()
  const result = await spawnDreamina(binary, ['login', '--headless'], undefined, 60_000)
  const text = `${result.stdout}\n${result.stderr}`
  const parsed = parseLoginMaterial(text)
  if (parsed.status === 'pending') {
    currentLoginCode = parsed.deviceCode
    return parsed
  }
  if (result.code === 0) return parsed
  return {
    status: 'failed',
    message: '即梦登录发起失败，请检查本机 CLI'
  }
}

/**
 * 查询一次授权结果（poll=0，由面板按自己的节奏轮询，便于 UI 显示与取消）。
 */
export function checkDreaminaLogin(deviceCode: string): Promise<DreaminaLoginCheckResult> {
  return withDreaminaSlot(() => checkDreaminaLoginInSlot(deviceCode))
}

async function checkDreaminaLoginInSlot(deviceCode: string): Promise<DreaminaLoginCheckResult> {
  const code = deviceCode.trim()
  if (!code) return { status: 'failed', message: '缺少 device_code，请重新发起登录' }
  if (!allowPreviousLoginCodes && code !== currentLoginCode)
    return { status: 'expired', message: '该登录请求已失效，请重新发起登录' }
  const binary = await resolveBinary()
  const result = await spawnDreamina(
    binary,
    ['login', 'checklogin', `--device_code=${code}`, '--poll=0'],
    undefined,
    60_000
  )
  return classifyLoginCheck(`${result.stdout}\n${result.stderr}`, result.code)
}
