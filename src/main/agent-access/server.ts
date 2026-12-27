import { createServer, type Server, type Socket } from 'node:net'
import { randomBytes, randomUUID, timingSafeEqual, createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { assertLicenseActive } from '../security/license/gate'
import { COMMERCIAL_OFFLINE_EDITION } from '../../shared/edition'
import { commercialLocalEndpoint } from '../../shared/agent-access/connection'
import { tmpdir } from 'node:os'
import {
  ACCESS_MAX_BYTES,
  ACCESS_OPERATIONS,
  type AccessOperationId
} from '../../shared/agent-access/registry'
import { acquireProcessLock } from '../store/process-lock'
import { emitDomainEvent } from '../diagnostics/ipc-domain-events'
import { responseTimeoutMs } from '../../shared/agent-access/interactive'
import { LocalAccessService } from './service'
import { writeWindowsDescriptor } from './windows-descriptor-acl'
import { settleOrphanedExternalRuns } from './runs'
import type { AccessDesktop } from './desktop'
import type { DiagnosticsService } from '../diagnostics/service'

// One failed cleanup must not mask the startup error or prevent later cleanup.
// A storage failure leaves a conservative lock for the next process to reclaim.
function rollback(action: () => void): void {
  try {
    action()
  } catch {
    // Preserve the original failure.
  }
}

export interface LocalAccessServer {
  close(): void
}
export async function startLocalAccessServer(options: {
  dataDirectory: string
  appVersion: string
  activeProjectId: () => string | null
  desktop?: AccessDesktop
  diagnostics?: Pick<DiagnosticsService, 'health'> | null
  /**
   * 桌面宿主首次启动接入服务时结算遗留任务。进程锁保证此刻没有其他存活宿主，
   * 因此所有非终态 external_runs 都已失去执行者。测试内的服务重启不传。
   */
  settleOrphanedRuns?: boolean
}): Promise<LocalAccessServer> {
  // 授权守卫（方案 §3.3）：外部接入只在有效授权下开启。
  assertLicenseActive('agent.access.start')
  const sockets = new Set<Socket>()
  let server: Server | undefined
  let ownedTemporary: string | undefined
  const ownership = acquireProcessLock('local-agent-access-server')
  try {
    if (options.settleOrphanedRuns) {
      const settled = settleOrphanedExternalRuns()
      if (settled.length > 0)
        emitDomainEvent('agent.access.runs_settled', '宿主重启后结算遗留外部任务', {
          status: 'failed',
          attributes: {
            count: settled.length,
            states: [...new Set(settled.map((row) => row.from))].join(',')
          }
        })
    }
    const instanceId = randomUUID()
    const token = randomBytes(32).toString('hex')
    const endpoint = COMMERCIAL_OFFLINE_EDITION
      ? commercialLocalEndpoint(instanceId)
      : process.platform === 'win32'
        ? `\\\\.\\pipe\\canvas-studio-agent-${instanceId}`
        : join(tmpdir(), `canvas-agent-${process.getuid?.() ?? 'local'}-${instanceId}.sock`)
    const directory = join(realpathSync(options.dataDirectory), 'agent-access')
    const descriptorPath = join(directory, 'connection.json')
    const temporary = join(directory, `${instanceId}.tmp`)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const child = relative(realpathSync(options.dataDirectory), realpathSync(directory))
    if (child !== 'agent-access' || isAbsolute(child)) throw new Error('ACCESS_DIRECTORY_INVALID')
    const service = new LocalAccessService({
      ...options,
      instanceId,
      exportDirectory: join(options.dataDirectory, 'agent-exports')
    })
    server = createServer((socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      socket.on('error', () => socket.destroy())
      socket.setTimeout(15000, () => socket.destroy())
      let buffer = Buffer.alloc(0)
      let handled = false
      socket.on('data', async (chunk: Buffer) => {
        if (handled) return
        buffer = Buffer.concat([buffer, chunk])
        if (buffer.length > ACCESS_MAX_BYTES) {
          socket.destroy()
          return
        }
        const newline = buffer.indexOf(10)
        if (newline < 0) return
        handled = true
        socket.pause()
        try {
          const message = JSON.parse(buffer.subarray(0, newline).toString('utf8')) as {
            token?: unknown
            instanceId?: unknown
            request?: unknown
            actorProof?: unknown
          }
          const supplied =
            typeof message.token === 'string' ? Buffer.from(message.token) : Buffer.alloc(0)
          const expected = Buffer.from(token)
          // 必须先完成常量时间令牌与实例 ID 校验，再解析业务操作或放宽长超时，
          // 防止未认证连接借长超时参数占用 maxConnections 槽位。
          if (
            supplied.length !== expected.length ||
            !timingSafeEqual(supplied, expected) ||
            message.instanceId !== instanceId
          ) {
            socket.destroy()
            return
          }
          const request = message.request as
            { operationId?: unknown; input?: unknown; requestId?: unknown } | undefined
          const operationId = typeof request?.operationId === 'string' ? request.operationId : ''
          const waitInput = request?.input as { timeoutMs?: unknown } | undefined
          const requestedWaitMs =
            operationId === 'run.wait' && typeof waitInput?.timeoutMs === 'number'
              ? Math.min(Math.max(waitInput.timeoutMs, 0), 120_000)
              : 0
          // 已认证请求按 shared 中的操作元数据覆盖人工确认、长轮询与模型/网络长操作。
          socket.setTimeout(responseTimeoutMs(operationId, requestedWaitMs), () => socket.destroy())
          const actorScope=typeof message.actorProof==='string'&&/^[a-f0-9]{64}$/.test(message.actorProof)
            ?createHash('sha256').update(message.actorProof).digest('hex'):undefined
          const result = await service.dispatch(message.request,actorScope)
          const encoded = JSON.stringify(result)
          if (Buffer.byteLength(encoded) > ACCESS_MAX_BYTES) {
            const effect = ACCESS_OPERATIONS[operationId as AccessOperationId]?.effect
            const failure = {
              apiVersion: 1,
              requestId: result.requestId,
              operationId: result.operationId,
              traceId: result.traceId,
              status: effect && effect !== 'read' ? 'unknown' : 'failed',
              error: { code: 'RESPONSE_TOO_LARGE', phase: 'serialize', retryable: false }
            }
            socket.end(JSON.stringify(failure) + '\n')
            return
          }
          socket.end(encoded + '\n')
        } catch {
          socket.destroy()
        }
      })
    })
    server.maxConnections = 16
    const listener = server
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject)
      listener.listen(endpoint, () => {
        listener.off('error', reject)
        resolve()
      })
    })
    if (process.platform !== 'win32') chmodSync(endpoint, 0o600)
    listener.on('error', () => {
      for (const socket of sockets) socket.destroy()
    })
    const descriptor = JSON.stringify({
      ...(COMMERCIAL_OFFLINE_EDITION
        ? { apiVersion: 2, profile: 'commercial-offline' }
        : { apiVersion: 1 }),
      instanceId,
      dataStoreId: service.dataStoreId,
      token,
      endpoint,
      appVersion: options.appVersion,
      pid: process.pid
    })
    if (process.platform === 'win32') {
      // The ACL helper rolls back its own exclusive create on failure.
      writeWindowsDescriptor(temporary, descriptor)
      ownedTemporary = temporary
    } else {
      const fd = openSync(temporary, 'wx', 0o600)
      ownedTemporary = temporary
      try {
        writeFileSync(fd, descriptor)
      } catch (error) {
        rollback(() => closeSync(fd))
        throw error
      }
      closeSync(fd)
    }
    renameSync(temporary, descriptorPath)
    return {
      close(): void {
        for (const socket of sockets) socket.destroy()
        listener.close()
        try {
          ownership.release(() => {
            try {
              const current = JSON.parse(readFileSync(descriptorPath, 'utf8')) as {
                instanceId?: string
              }
              if (current.instanceId === instanceId) rmSync(descriptorPath)
            } catch {
              /* An unavailable descriptor is never a reason to delete another file. */
            }
          })
        } catch {
          // Storage failure must not prevent application exit. A dead-owner lock is
          // conservatively reclaimed on the next start; a stale endpoint cannot execute work.
        }
      }
    }
  } catch (error) {
    for (const socket of sockets) rollback(() => socket.destroy())
    rollback(() => server?.close())
    const file = ownedTemporary
    if (file) rollback(() => rmSync(file, { force: true }))
    rollback(() => ownership.release())
    throw error
  }
}
