// 模型网关 IPC handlers（信封规范见《技术框架与规范》§10）
import { dialog, shell, type BrowserWindow } from 'electron'
import { ipcMain } from '../security/license/business-ipc'
import { IPC } from '../../shared/contracts'
import { LITE_IMAGE_EDITION } from '../../shared/edition'
import type {
  DreaminaLoginCheckResult,
  DreaminaLoginMaterial,
  GatewayEvent,
  IpcEnvelope,
  ProbeProviderInput,
  ProbeProviderResult,
  SaveProviderInput,
  TestProviderResult,
  VideoSubmitResult
} from '../../shared/contracts'
import type { MediaAsset, ProviderSummary, VideoTaskInfo } from '../../shared/types'
import { driverForSpec } from '../../shared/provider-driver'
import { startChat, cancelChat } from '../gateway/chat'
import { GatewayError, testProvider } from '../gateway/factory'
import { draftToConfig, freeConnectionMessage, probeProvider } from '../gateway/provider-check'
import { checkDreaminaLogin, logoutDreamina, startDreaminaLogin } from '../gateway/dreamina-cli'
import {
  hideQianwenLoginWindow,
  logoutQianwen,
  openQianwenLoginWindow,
  qianwenSessionStatus
} from '../gateway/qianwen-web-bridge'
import { generateImageToAsset } from '../gateway/image'
import { transformImageEdit } from '../media/image-edit'
import {
  deleteProvider,
  listProviders,
  listVerifiedProviders,
  saveProvider
} from '../gateway/providers.repo'
import { exportProviders, importProviders } from '../gateway/provider-transfer'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { newTraceId, newSpanId } from '../../shared/observability'
import {
  cancelVideoTask,
  getVideoTask,
  controlVideoTask,
  resumePendingVideoTasks,
  submitVideoTask
} from '../gateway/video'
import { generateAudioToAsset, generateSpeechToAsset } from '../gateway/audio'
import { designMiniMaxVoice } from '../gateway/voice'
import { cancelPendingGenerationRequest } from '../gateway/generation-admission'
import { runGenerationRequest } from './generation-requests'

async function readPackageViaDialog(win: BrowserWindow): Promise<string | null> {
  const opened = await dialog.showOpenDialog(win, {
    title: '选择密钥包文件',
    filters: [{ name: '密钥包', extensions: ['cskeys'] }],
    properties: ['openFile']
  })
  if (opened.canceled || !opened.filePaths[0]) return null
  const { readFile } = await import('node:fs/promises')
  return readFile(opened.filePaths[0], 'utf8')
}

function errorCodeOf(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code: unknown }).code === 'string') {
    return (error as { code: string }).code
  }
  return 'UNKNOWN'
}

function ok<T>(data: T): IpcEnvelope<T> {
  return { ok: true, data }
}

function err(code: string, message: string): IpcEnvelope<never> {
  return { ok: false, error: { code, message } }
}

/** 错误 → 稳定原因码信封（GatewayError 保留码；其余归一 GATEWAY_ERROR）。 */
function errOf(error: unknown): IpcEnvelope<never> {
  const message = String((error as Error)?.message ?? error).slice(0, 300)
  if (error instanceof GatewayError) return err(error.code, message)
  return err('GATEWAY_ERROR', message)
}

function wrap<T>(fn: () => T): IpcEnvelope<T> {
  try {
    return ok(fn())
  } catch (e) {
    if (e instanceof GatewayError) return err(e.code, e.message)
    return err('GATEWAY_ERROR', e instanceof Error ? e.message : String(e))
  }
}

async function wrapAsync<T>(fn: () => Promise<T>): Promise<IpcEnvelope<T>> {
  try {
    return ok(await fn())
  } catch (e) {
    if (e instanceof GatewayError) return err(e.code, e.message)
    return err('GATEWAY_ERROR', e instanceof Error ? e.message : String(e))
  }
}

/** P2 密钥包服务（index.ts 在模型宿主就绪后构造并注入）。 */
export interface GatewayKeysService {
  exportReceiveCredential(): Promise<{ credentialText: string; deviceSummary: string; expiresAt: number | null }>
  listExportableConnections(): Promise<Array<{ id: string; name: string; protocol: string; baseUrl: string; modelCount: number; hasKey: boolean }>>
  sealKeyPackageForRecipient(input: { password: string; recipientCredentialText: string; connectionIds: string[] }): Promise<{ packageText: string; packageId: string; expiresAt: number; connectionCount: number }>
  openKeyPackagePreview(input: { packageText: string; password: string }): Promise<{ packageId: string; expiresAt: number; issuerDeviceSummary: string; connections: Array<{ id: string; name: string; protocol: string; baseUrl: string; modelCount: number; hasKey: boolean }>; alreadyImported: boolean; existingConnections: string[] }>
  applyKeyPackageImport(input: { packageText: string; password: string; overwriteConfirmed: boolean }): Promise<{ packageId: string; added: number; updated: number; modelCount: number }>
}

export function registerGatewayIpc(
  source: BrowserWindow | (() => BrowserWindow | null),
  keysService?: GatewayKeysService,
  options?: { deferVideoRecovery?: boolean }
): () => Promise<void> {
  const getWindow = typeof source === 'function' ? source : () => source
  const currentWindow = (): BrowserWindow => {
    const win = getWindow()
    if (!win || win.isDestroyed()) throw new Error('GATEWAY_WINDOW_UNAVAILABLE')
    return win
  }
  // Re-resolve on every admission. Late chunks from a previous window must
  // never be redirected into an unrelated session after window recreation.
  const eventSink = (sender?: BrowserWindow['webContents']) => {
    const owner = currentWindow()
    if (sender && owner.webContents !== sender) throw new Error('GATEWAY_WINDOW_REPLACED')
    return (event: GatewayEvent): void => {
      if (getWindow() === owner && !owner.isDestroyed() && !owner.webContents.isDestroyed?.())
        owner.webContents.send(IPC.gateway.event, event)
    }
  }

  ipcMain.handle(IPC.gateway.providers, async (): Promise<IpcEnvelope<ProviderSummary[]>> => {
    const trace = { traceId: newTraceId(), spanId: newSpanId() }
    const started = Date.now()
    emitGatewayEvent('configuration.provider_list_started', '开始读取供应商设置', trace)
    const result = await wrapAsync(() => listProviders({ metadataOnly: true }))
    emitGatewayEvent('configuration.provider_list_completed', '供应商设置读取结束', trace, {
      status: result.ok ? 'success' : 'failed',
      durationMs: Date.now() - started
    })
    return result
  })
  ipcMain.handle(IPC.gateway.executableProviders, async (): Promise<IpcEnvelope<ProviderSummary[]>> =>
    ok(await listVerifiedProviders())
  )

  // ── P2 密钥包（.cskeys v2）──────────────────────────────────────────
  // 全程不向 renderer 返回明文 Key；诊断事件只含连接数/包 ID/阶段与原因码。
  ipcMain.handle(IPC.gateway.keys.exportCredential, async () => {
    if (!keysService) return err('KEYS_SERVICE_MISSING', '密钥包服务未就绪')
    const traceId = newTraceId()
    const startedAt = Date.now()
    try {
      const result = await keysService.exportReceiveCredential()
      const save = await dialog.showSaveDialog(currentWindow(), {
        title: '导出接收设备凭证',
        defaultPath: 'device.csdevcred',
        filters: [{ name: '接收设备凭证', extensions: ['csdevcred'] }],
        properties: ['createDirectory', 'showOverwriteConfirmation']
      })
      if (save.canceled || !save.filePath) {
        emitGatewayEvent('keys.credential.completed', '接收设备凭证导出', { traceId }, { status: 'cancelled', attributes: { component: 'keys' } })
        return err('CANCELLED', '已取消')
      }
      const { writeFile } = await import('node:fs/promises')
      await writeFile(save.filePath, result.credentialText, { mode: 0o600 })
      emitGatewayEvent('keys.credential.completed', '接收设备凭证导出', { traceId }, {
        status: 'success',
        durationMs: Date.now() - startedAt,
        attributes: { component: 'keys', deviceSummary: result.deviceSummary }
      })
      return ok({ path: save.filePath, deviceSummary: result.deviceSummary, expiresAt: result.expiresAt })
    } catch (error) {
      emitGatewayEvent('keys.credential.completed', '接收设备凭证导出', { traceId }, {
        status: 'failed',
        level: 'warn',
        durationMs: Date.now() - startedAt,
        attributes: { component: 'keys', code: errorCodeOf(error) }
      })
      return errOf(error)
    }
  })

  ipcMain.handle(IPC.gateway.keys.listConnections, async () => {
    if (!keysService) return err('KEYS_SERVICE_MISSING', '密钥包服务未就绪')
    try {
      return ok(await keysService.listExportableConnections())
    } catch (error) {
      return errOf(error)
    }
  })

  ipcMain.handle(IPC.gateway.keys.sealPackage, async (_event, input: { password?: string; connectionIds?: string[] }) => {
    if (!keysService) return err('KEYS_SERVICE_MISSING', '密钥包服务未就绪')
    const traceId = newTraceId()
    const startedAt = Date.now()
    let phase = 'validation'
    try {
      if (typeof input?.password !== 'string' || !Array.isArray(input.connectionIds) || input.connectionIds.length === 0) {
        throw new GatewayError('INVALID_INPUT', '请设置密码并选择要发放的连接')
      }
      phase = 'destination'
      const opened = await dialog.showOpenDialog(currentWindow(), {
        title: '选择接收设备凭证',
        filters: [{ name: '接收设备凭证', extensions: ['csdevcred'] }],
        properties: ['openFile']
      })
      if (opened.canceled || !opened.filePaths[0]) {
        emitGatewayEvent('keys.package.completed', '密钥包发放', { traceId }, { status: 'cancelled', attributes: { component: 'keys', phase: 'destination' } })
        return err('CANCELLED', '已取消')
      }
      const { readFile } = await import('node:fs/promises')
      const recipientCredentialText = await readFile(opened.filePaths[0], 'utf8')
      phase = 'write'
      const sealed = await keysService.sealKeyPackageForRecipient({
        password: input.password,
        recipientCredentialText,
        connectionIds: input.connectionIds
      })
      const save = await dialog.showSaveDialog(currentWindow(), {
        title: '导出密钥包',
        defaultPath: 'device-keys.cskeys',
        filters: [{ name: '密钥包', extensions: ['cskeys'] }],
        properties: ['createDirectory', 'showOverwriteConfirmation']
      })
      if (save.canceled || !save.filePath) {
        emitGatewayEvent('keys.package.completed', '密钥包发放', { traceId }, { status: 'cancelled', attributes: { component: 'keys', phase: 'destination' } })
        return err('CANCELLED', '已取消')
      }
      const { writeFile } = await import('node:fs/promises')
      await writeFile(save.filePath, sealed.packageText, { mode: 0o600 })
      emitGatewayEvent('keys.package.completed', '密钥包发放', { traceId }, {
        status: 'success',
        durationMs: Date.now() - startedAt,
        attributes: { component: 'keys', packageId: sealed.packageId, connectionCount: sealed.connectionCount, expiresAt: sealed.expiresAt }
      })
      return ok({ path: save.filePath, packageId: sealed.packageId, connectionCount: sealed.connectionCount, expiresAt: sealed.expiresAt })
    } catch (error) {
      emitGatewayEvent('keys.package.completed', '密钥包发放', { traceId }, {
        status: 'failed',
        level: 'warn',
        durationMs: Date.now() - startedAt,
        attributes: { component: 'keys', phase, code: errorCodeOf(error) }
      })
      return errOf(error)
    }
  })

  ipcMain.handle(IPC.gateway.keys.previewPackage, async (_event, input: { password?: string }) => {
    if (!keysService) return err('KEYS_SERVICE_MISSING', '密钥包服务未就绪')
    try {
      if (typeof input?.password !== 'string') throw new GatewayError('INVALID_INPUT', '请输入解封密码')
      const packageText = await readPackageViaDialog(currentWindow())
      if (packageText === null) return err('CANCELLED', '已取消')
      return ok(await keysService.openKeyPackagePreview({ packageText, password: input.password }))
    } catch (error) {
      return errOf(error)
    }
  })

  ipcMain.handle(IPC.gateway.keys.importPackage, async (_event, input: { password?: string; overwriteConfirmed?: boolean }) => {
    if (!keysService) return err('KEYS_SERVICE_MISSING', '密钥包服务未就绪')
    const traceId = newTraceId()
    const startedAt = Date.now()
    try {
      if (typeof input?.password !== 'string') throw new GatewayError('INVALID_INPUT', '请输入解封密码')
      const packageText = await readPackageViaDialog(currentWindow())
      if (packageText === null) return err('CANCELLED', '已取消')
      const result = await keysService.applyKeyPackageImport({
        packageText,
        password: input.password,
        overwriteConfirmed: input.overwriteConfirmed === true
      })
      emitGatewayEvent('keys.package.completed', '密钥包导入', { traceId }, {
        status: 'success',
        durationMs: Date.now() - startedAt,
        attributes: { component: 'keys', packageId: result.packageId, added: result.added, updated: result.updated, modelCount: result.modelCount }
      })
      return ok(result)
    } catch (error) {
      emitGatewayEvent('keys.package.completed', '密钥包导入', { traceId }, {
        status: 'failed',
        level: 'warn',
        durationMs: Date.now() - startedAt,
        attributes: { component: 'keys', code: errorCodeOf(error) }
      })
      return errOf(error)
    }
  })

  ipcMain.handle(
    IPC.gateway.exportProviders,
    async (
      _e,
      input: { password: string; providerIds: string[] }
    ): Promise<IpcEnvelope<{ path: string; count: number }>> => {
      const diagnostics = { traceId: newTraceId(), spanId: newSpanId() }
      emitGatewayEvent('provider.export.started', '开始导出供应商配置', diagnostics, {
        phase: 'validation'
      })
      if (typeof input?.password !== 'string' || input.password.length < 8) {
        emitGatewayEvent('provider.export.failed', '供应商导出校验失败', diagnostics, {
          phase: 'validation',
          attributes: { code: 'INVALID_PASSWORD' }
        })
        return err('INVALID_INPUT', '加密密码至少需要 8 个字符')
      }
      if (
        !Array.isArray(input.providerIds) ||
        input.providerIds.length === 0 ||
        input.providerIds.length > 500 ||
        input.providerIds.some((id) => typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)) ||
        new Set(input.providerIds).size !== input.providerIds.length
      ) {
        emitGatewayEvent('provider.export.failed', '供应商导出校验失败', diagnostics, {
          phase: 'validation',
          attributes: { code: 'INVALID_SELECTION' }
        })
        return err('INVALID_INPUT', '请选择需要导出的供应商')
      }
      try {
        const result = await dialog.showSaveDialog(currentWindow(), {
          title: '导出加密的供应商配置',
          defaultPath: 'Canvas Studio 供应商配置.canvasproviders',
          filters: [{ name: 'Canvas Studio 供应商配置（已加密）', extensions: ['canvasproviders'] }]
        })
        if (result.canceled || !result.filePath) {
          emitGatewayEvent('provider.export.cancelled', '已取消供应商导出', diagnostics, {
            phase: 'destination'
          })
          return err('CANCELLED', '已取消导出')
        }
        const output = {
          path: result.filePath,
          count: await exportProviders(result.filePath, input.password, input.providerIds)
        }
        emitGatewayEvent('provider.export.completed', '供应商导出完成', diagnostics, {
          phase: 'write',
          attributes: { count: output.count }
        })
        return ok(output)
      } catch (error) {
        emitGatewayEvent('provider.export.failed', '供应商导出失败', diagnostics, {
          phase: 'export',
          attributes: { code: 'EXPORT_FAILED' }
        })
        // 业务校验类错误（选择无效/密钥不可读等）带原因返回，便于界面直接提示。
        const message = String((error as Error)?.message ?? '')
        const business = message && !/ENOENT|EACCES|EPERM/.test(message)
        return err('EXPORT_FAILED', business ? message.slice(0, 300) : '导出失败，请检查所选供应商密钥和目标位置后重试')
      }
    }
  )

  ipcMain.handle(
    IPC.gateway.importProviders,
    async (
      _e,
      input: { password: string }
    ): Promise<IpcEnvelope<{ added: number; updated: number; count: number }>> => {
      if (typeof input?.password !== 'string' || input.password.length < 8) {
        return err('INVALID_INPUT', '密码至少需要 8 个字符')
      }
      const result = await dialog.showOpenDialog(currentWindow(), {
        title: '导入供应商配置',
        properties: ['openFile'],
        filters: [{ name: 'Canvas Studio 供应商配置（已加密）', extensions: ['canvasproviders'] }]
      })
      if (result.canceled || result.filePaths.length === 0) return err('CANCELLED', '已取消导入')
      return wrapAsync(() => importProviders(result.filePaths[0], input.password))
    }
  )

  ipcMain.handle(IPC.gateway.saveProvider, (_e, input: SaveProviderInput) =>
    wrapAsync(() => {
      if (!input?.name?.trim()) throw new GatewayError('INVALID_NAME', '供应商名称不能为空')
      // 本机 CLI 通道（即梦）没有 Base URL 与 API Key，凭据是本机登录态。
      const localCli = driverForSpec(input.specId) === 'local-cli'
      if (!localCli && !input?.baseURL?.trim())
        throw new GatewayError('INVALID_INPUT', 'Base URL 不能为空')
      if (!localCli && !input.id && !input.apiKey?.trim()) {
        throw new GatewayError('PROVIDER_NO_KEY', '新建供应商必须填写 API Key')
      }
      return saveProvider(input)
    })
  )

  ipcMain.handle(IPC.gateway.deleteProvider, (_e, id: string) =>
    wrapAsync(() => deleteProvider(id ?? ''))
  )

  // openai-compatible 走 /models；原生协议没有 /models，改用只读的协议探测，
  // 这样「测试」按钮对视频/语音供应商也能给出一句可行动的结论，而不是「首次生成时验证」。
  ipcMain.handle(IPC.gateway.testProvider, (_e, input: SaveProviderInput) =>
    wrapAsync<TestProviderResult>(async () => {
      if (driverForSpec(input.specId) === 'openai-compatible') return testProvider(input)
      return { models: [], message: await freeConnectionMessage(await draftToConfig(input)) }
    })
  )

  // 协议自检：默认只做请求构造 + 零计费只读探测；带 runItemId 且 allowCost 才真实提交。
  ipcMain.handle(IPC.gateway.probeProvider, (_e, input: ProbeProviderInput) =>
    wrapAsync<ProbeProviderResult>(() => probeProvider(input))
  )

  // 即梦本机 CLI 的 OAuth 设备流：发起后直接把浏览器打开，用户在网页上授权，
  // 面板再按自己的节奏轮询 checklogin——主进程不阻塞等待，也不接触任何 token。
  ipcMain.handle(IPC.gateway.dreaminaLogout, () => wrapAsync(async () => {
    const diagnostics = { traceId: newTraceId(), spanId: newSpanId() }
    emitGatewayEvent('dreamina.logout.started', '开始退出即梦', diagnostics)
    try {
      const result = await logoutDreamina()
      emitGatewayEvent('dreamina.logout.completed', '即梦已退出', diagnostics, { status: 'success' })
      return result
    } catch (error) {
      emitGatewayEvent('dreamina.logout.failed', '即梦退出失败', diagnostics, { status: 'failed', phase: 'local-cli' })
      throw error
    }
  }))

  ipcMain.handle(IPC.gateway.dreaminaLoginStart, () =>
    wrapAsync<DreaminaLoginMaterial>(async () => {
      const material = await startDreaminaLogin()
      if (material.status === 'pending' && material.verificationUri)
        void shell.openExternal(material.verificationUri)
      return material
    })
  )

  ipcMain.handle(IPC.gateway.dreaminaLoginCheck, (_e, deviceCode: string) =>
    wrapAsync<DreaminaLoginCheckResult>(() => checkDreaminaLogin(deviceCode ?? ''))
  )

  // 千问创作网页会话桥：登录窗由用户本人扫码，主进程只负责打开/隐藏/查询会话与积分。
  ipcMain.handle(IPC.gateway.qianwenStatus, () =>
    wrapAsync(async () => qianwenSessionStatus())
  )
  ipcMain.handle(IPC.gateway.qianwenLoginOpen, () =>
    wrapAsync(async () => openQianwenLoginWindow())
  )
  ipcMain.handle(IPC.gateway.qianwenLoginHide, () =>
    wrapAsync(async () => {
      hideQianwenLoginWindow()
      return { hidden: true }
    })
  )
  ipcMain.handle(IPC.gateway.qianwenLogout, () =>
    wrapAsync(async () => logoutQianwen())
  )

  ipcMain.handle(IPC.gateway.chatStart, (event, input: Parameters<typeof startChat>[1]) =>
    wrap(() => {
      // eventSink binds the active window. Pi grants additionally require that
      // window's top-level frame, not a child frame within the same webContents.
      const send = eventSink(event.sender)
      if (input.nodeAgent !== undefined && (!event.senderFrame || event.senderFrame !== event.sender.mainFrame))
        throw new GatewayError('GATEWAY_FRAME_REJECTED', '当前页面不能调用节点 Agent')
      return { taskId: startChat(send, input) }
    })
  )

  ipcMain.handle(IPC.gateway.chatCancel, (event, { taskId }: { taskId: string }) =>
    wrap(() => {
      if (event.sender !== currentWindow().webContents || !event.senderFrame || event.senderFrame !== event.sender.mainFrame)
        throw new GatewayError('GATEWAY_FRAME_REJECTED', '当前页面不能停止节点任务')
      return cancelChat(taskId ?? '')
    })
  )

  ipcMain.handle(IPC.gateway.cancelPendingGeneration, (event, requestId: string) =>
    wrap(() => {
      if (event.sender !== currentWindow().webContents || !event.senderFrame || event.senderFrame !== event.sender.mainFrame)
        throw new GatewayError('GATEWAY_FRAME_REJECTED', '当前页面不能取消排队任务')
      return cancelPendingGenerationRequest(event.sender.id, requestId)
    })
  )

  ipcMain.handle(
    IPC.gateway.imageGenerate,
    (event, input: Parameters<typeof generateImageToAsset>[0], requestId?: string) =>
      wrapAsync<MediaAsset>(() => runGenerationRequest(event, requestId,
        (signal) => generateImageToAsset(input, signal)))
  )

  ipcMain.handle(IPC.gateway.imageEdit, (event, input: Parameters<typeof transformImageEdit>[0], requestId?: string) =>
    wrapAsync<MediaAsset>(() => runGenerationRequest(event, requestId,
      (signal) => transformImageEdit(input, signal)))
  )

  ipcMain.handle(IPC.gateway.videoSubmit, (_e, input: Parameters<typeof submitVideoTask>[1]) =>
    wrapAsync<VideoSubmitResult>(() => submitVideoTask(eventSink(_e.sender), input))
  )

  ipcMain.handle(
    IPC.gateway.videoCancel,
    (_e, { taskId, traceId }: { taskId: string; traceId?: string }) =>
      wrapAsync(() => cancelVideoTask(taskId ?? '', traceId))
  )

  ipcMain.handle(
    IPC.gateway.videoTask,
    (_e, { taskId, traceId }: { taskId: string; traceId?: string }) =>
      wrapAsync<VideoTaskInfo | null>(() =>
        getVideoTask(taskId ?? '')?.status === 'unknown'
          ? controlVideoTask(taskId ?? '', false, traceId)
          : Promise.resolve(getVideoTask(taskId ?? ''))
      )
  )

  ipcMain.handle(
    IPC.gateway.audioGenerate,
    (event, input: Parameters<typeof generateAudioToAsset>[0], requestId?: string) =>
      wrapAsync<MediaAsset>(() => runGenerationRequest(event, requestId,
        (signal) => generateAudioToAsset(input, signal)))
  )

  // 配音节点：协议由 config.backend 决定（MiniMax 异步 / 火山语音合成 1.0）。
  ipcMain.handle(
    IPC.gateway.speechGenerate,
    (event, input: Parameters<typeof generateSpeechToAsset>[0], requestId?: string) =>
      wrapAsync(() => runGenerationRequest(event, requestId,
        (pendingSignal) => generateSpeechToAsset(input, async createdAt => {
        const win = getWindow()
        if (!win || win.isDestroyed() || win.webContents !== event.sender ||
          !event.senderFrame || event.senderFrame !== event.sender.mainFrame) return false
        const signal = AbortSignal.timeout(60_000)
        const result = await dialog.showMessageBox(win, {
          type: 'warning',
          title: '解除配音任务拦截',
          message: '原配音任务没有返回任务号。请确认 MiniMax 没有受理该任务。',
          detail: `原请求时间：${new Date(createdAt).toLocaleString()}\n如果原任务已受理，再次生成可能重复计费。解除拦截本身不会发送请求。`,
          buttons: ['确认未受理，解除拦截', '保留原任务'],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
          signal
        })
        return !signal.aborted && !win.isDestroyed() && getWindow() === win &&
          event.senderFrame === event.sender.mainFrame && result.response === 0
      }, pendingSignal)))
  )

  // 音色设计节点：返回试听音频资产与可复用的 voice_id。
  ipcMain.handle(IPC.gateway.voiceDesign, (event, input: Parameters<typeof designMiniMaxVoice>[0], requestId?: string) =>
    wrapAsync(() => runGenerationRequest(event, requestId,
      (signal) => designMiniMaxVoice(input, signal)))
  )

  // 注册 handler 不应该要求一个已经存在的窗口。完整版仍在注册时
  // 自动恢复；便携版由启动器在首窗创建之后调用。恢复只轮询既有任务，不提交新任务。
  // 捕获当前窗口并一次性消费，避免 macOS 再次打开窗口时重复轮询。
  let recoveryStarted = false
  const startVideoRecovery = (): Promise<void> => {
    if (LITE_IMAGE_EDITION || recoveryStarted) return Promise.resolve()
    const sink = eventSink()
    recoveryStarted = true
    return resumePendingVideoTasks(sink)
  }
  if (!options?.deferVideoRecovery) void startVideoRecovery()
  // 把同步 window admission 失败也归为 rejection，供延迟启动者统一处理。
  return async () => { await startVideoRecovery() }
}
