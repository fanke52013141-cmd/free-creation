import { createConnection } from 'node:net'
import { readFileSync } from 'node:fs'
import { realpath,writeFile } from 'node:fs/promises'
import { dirname, join, normalize } from 'node:path'
import { randomUUID,randomBytes } from 'node:crypto'
import { COMMERCIAL_OFFLINE_EDITION, COMMERCIAL_OFFLINE_USER_DATA_DIR } from '../shared/edition'
import {
  ACCESS_MAX_BYTES,
  AccessResponseSchema,
  type AccessOperationId,
  type AccessResponse
} from '../shared/agent-access/registry'
import {
  CommercialConnectionDescriptorSchema,
  commercialLocalEndpoint,
  ConnectionDescriptorSchema,
  type CommercialConnectionDescriptor,
  type ConnectionDescriptor
} from '../shared/agent-access/connection'
import { BoundedLocalTextError, isLocalAbsolutePath, readBoundedLocalText } from '../shared/bounded-local-text'
import { RUN_WAIT_MAX_TIMEOUT_MS } from '../shared/agent-access/run-ops'
import { responseTimeoutMs } from '../shared/agent-access/interactive'
import { COMPOSITE_WAIT_MAX_TIMEOUT_MS } from '../shared/agent-access/ops/composite'

export function defaultDataDirectory(): string {
  if (COMMERCIAL_OFFLINE_EDITION) {
    const appData = process.env.APPDATA
    if (!appData || !isLocalAbsolutePath(appData)) throw new Error('LICENSE_COMMERCIAL_STORAGE_UNAVAILABLE')
    return join(appData, COMMERCIAL_OFFLINE_USER_DATA_DIR, 'data')
  }
  if (process.env.CANVAS_DATA_DIR) return process.env.CANVAS_DATA_DIR
  if (process.platform === 'darwin')
    return join(process.env.HOME ?? '.', 'Library', 'Application Support', 'canvas-studio', 'data')
  return (
    process.env.CANVAS_DATA_DIR ??
    join(
      process.env.APPDATA ??
        process.env.XDG_CONFIG_HOME ??
        join(process.env.HOME ?? '.', '.config'),
      'canvas-studio',
      'data'
    )
  )
}

class CommercialEndpointError extends Error {
  constructor(readonly code: 'PATH_NOT_ALLOWED' | 'INSTANCE_MISMATCH') {
    super(code)
    this.name = 'CommercialEndpointError'
  }
}

function samePath(left: string, right: string): boolean {
  const [a, b] = [normalize(left), normalize(right)]
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** Resolve only the validated paid namespace; the caller supplies no endpoint or token. */
async function paidDescriptor(dataDirectory?: string): Promise<CommercialConnectionDescriptor> {
  const configuredAppData = process.env.APPDATA
  if (configuredAppData && !isLocalAbsolutePath(configuredAppData)) {
    throw new CommercialEndpointError('PATH_NOT_ALLOWED')
  }
  const expected = defaultDataDirectory()
  if (dataDirectory !== undefined &&
      (!isLocalAbsolutePath(dataDirectory) || !samePath(dataDirectory, expected))) {
    throw new CommercialEndpointError('PATH_NOT_ALLOWED')
  }
  const appData = await realpath(dirname(dirname(expected)))
  if (!isLocalAbsolutePath(appData)) throw new CommercialEndpointError('PATH_NOT_ALLOWED')
  const fixedDirectory = join(appData, COMMERCIAL_OFFLINE_USER_DATA_DIR, 'data')
  const directory = await realpath(expected)
  if (!samePath(directory, fixedDirectory)) throw new CommercialEndpointError('PATH_NOT_ALLOWED')
  const expectedAccess = join(directory, 'agent-access')
  const access = await realpath(expectedAccess)
  if (!samePath(access, expectedAccess)) throw new CommercialEndpointError('PATH_NOT_ALLOWED')

  let raw: string
  try {
    raw = await readBoundedLocalText(join(access, 'connection.json'), 4096)
  } catch (error) {
    if (error instanceof BoundedLocalTextError && error.code !== 'UNREADABLE') {
      throw new CommercialEndpointError('INSTANCE_MISMATCH')
    }
    throw error
  }
  try {
    const descriptor = CommercialConnectionDescriptorSchema.parse(JSON.parse(raw))
    if (descriptor.endpoint !== commercialLocalEndpoint(descriptor.instanceId)) {
      throw new CommercialEndpointError('INSTANCE_MISMATCH')
    }
    return descriptor
  } catch {
    throw new CommercialEndpointError('INSTANCE_MISMATCH')
  }
}

const processReceiptOwner=randomBytes(32).toString('hex')
async function receiptOwner(clientId:string,directory:string):Promise<string> {
  if(clientId!=='cli') {
    const credential=process.env.CANVAS_AGENT_MCP_RECEIPT_CREDENTIAL
    if(credential!==undefined&&!/^[a-f0-9]{64}$/.test(credential))throw Error('ACTOR_SCOPE_REQUIRED')
    return credential??processReceiptOwner
  }
  const root=await realpath(directory),access=join(root,'agent-access')
  if(!samePath(await realpath(access),access))throw Error('ACTOR_SCOPE_REQUIRED')
  const file=join(access,'cli-continuation-v2.key')
  try {await writeFile(file,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600})}
  catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error}
  if(!samePath(await realpath(file),file))throw Error('ACTOR_SCOPE_REQUIRED')
  const proof=await readBoundedLocalText(file,64)
  if(!/^[a-f0-9]{64}$/.test(proof))throw Error('ACTOR_SCOPE_REQUIRED')
  return proof
}
import {stageActionFor} from '../shared/agent-flow/workspace-transport'
import {isRefreshAction} from '../shared/agent-flow/selective-refresh-transport'
export async function callLocalOperation(
  operationId: AccessOperationId,
  args: { input: unknown; requestId?: string; idempotencyKey?: string },
  dataDirectory: string | undefined = undefined,
  clientId = 'cli',
  workspaceMcpSession?: string
): Promise<AccessResponse> {
  const requestId = args.requestId ?? randomUUID()
  const failure = (code: string, unknown = false): AccessResponse => ({
    apiVersion: 1,
    requestId,
    operationId,
    traceId: 'unavailable',
    status: unknown ? 'unknown' : 'failed',
    ...(args.idempotencyKey ? { idempotencyKey: args.idempotencyKey } : {}),
    error: { code, phase: 'connect', retryable: false }
  })
  let descriptor: ConnectionDescriptor | CommercialConnectionDescriptor
  try {
    descriptor = COMMERCIAL_OFFLINE_EDITION
      ? await paidDescriptor(dataDirectory)
      : ConnectionDescriptorSchema.parse(JSON.parse(readFileSync(
          join(dataDirectory ?? defaultDataDirectory(), 'agent-access', 'connection.json'), 'utf8'
        )))
  } catch (error) {
    return failure(error instanceof CommercialEndpointError ? error.code : 'APP_NOT_RUNNING')
  }
  const request = {
    apiVersion: 1,
    operationVersion: 1,
    operationId,
    requestId,
    expectedDataStoreId: descriptor.dataStoreId,
    clientId,
    ...args
  }
  let actorProof:string|undefined
  const sessionScoped = Boolean(stageActionFor(operationId)) || operationId==='flowPlan.suggest'
  if(sessionScoped||(operationId==='flowAgent.run'&&(args.input as {action?:unknown}|null)?.action==='continue')) {
    try {
      if(sessionScoped&&clientId!=='cli'){
        const action=stageActionFor(operationId)
        // Only explicit D5 refresh-receipt credentials establish cross-reconnect ownership.
        // All other workspace and D6 suggestion calls require the current MCP session.
        if(action&&isRefreshAction(action)&&process.env.CANVAS_AGENT_MCP_RECEIPT_CREDENTIAL!==undefined){
          actorProof=await receiptOwner(clientId,dataDirectory??defaultDataDirectory())
        }else{
          if(!workspaceMcpSession||!/^[a-f0-9]{64}$/.test(workspaceMcpSession))return failure('ACTOR_SCOPE_REQUIRED')
          actorProof=workspaceMcpSession
        }
      }else actorProof=await receiptOwner(clientId,dataDirectory??defaultDataDirectory())
    }
    catch{return failure('ACTOR_SCOPE_REQUIRED')}
  }
  const payload =
    JSON.stringify({ token: descriptor.token, instanceId: descriptor.instanceId,...(actorProof?{actorProof}:{}), request }) + '\n'
  if (Buffer.byteLength(payload) > ACCESS_MAX_BYTES) return failure('INPUT_TOO_LARGE')
  return await new Promise<AccessResponse>((resolve) => {
    let sent = false
    let finished = false
    let buffer = Buffer.alloc(0)
    const socket = createConnection(descriptor.endpoint)
    const finish = (response: AccessResponse): void => {
      if (finished) return
      finished = true
      resolve(response)
      socket.destroy()
    }
    const disconnected = (): void =>
      finish(failure(sent ? 'OUTCOME_UNKNOWN' : 'APP_NOT_RUNNING', sent))
    // run.wait 与 composite.execute.wait 都是长轮询；等待期间没有下行流量。
    const waitInput = args.input as { timeoutMs?: unknown }
    const requestedWaitMs =
      (operationId === 'run.wait' || operationId === 'composite.execute.wait') &&
      typeof waitInput?.timeoutMs === 'number'
        ? Math.min(
            waitInput.timeoutMs,
            operationId === 'composite.execute.wait'
              ? COMPOSITE_WAIT_MAX_TIMEOUT_MS
              : RUN_WAIT_MAX_TIMEOUT_MS
          )
        : 0
    // 交互式操作（人工决定）在返回前要等人点确认，这段等待没有下行流量；
    // 用 15s 默认超时会把「人还没点」误报成 OUTCOME_UNKNOWN。口径见 shared/agent-access/interactive。
    socket.setTimeout(responseTimeoutMs(operationId, requestedWaitMs), disconnected)
    socket.on('error', disconnected)
    socket.on('close', disconnected)
    socket.on('connect', () => {
      sent = true
      socket.write(payload)
    })
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > ACCESS_MAX_BYTES) {
        disconnected()
        return
      }
      const end = buffer.indexOf(10)
      if (end < 0) return
      try {
        const response = AccessResponseSchema.parse(
          JSON.parse(buffer.subarray(0, end).toString('utf8'))
        )
        if (response.requestId !== requestId || response.operationId !== operationId) {
          disconnected()
          return
        }
        finish(response)
      } catch {
        disconnected()
      }
    })
  })
}

/** One closure per initialized SDK server. In SSE mode two sessions share a process but
 * never a workspace identity, even when both clients self-report the exact same name. */
export function createMcpOperationCaller(call:typeof callLocalOperation=callLocalOperation): typeof callLocalOperation {
  const workspacePrincipal=randomBytes(32).toString('hex')
  return (id,args,directory,clientId='mcp')=>call(id,args,directory,clientId,workspacePrincipal)
}
