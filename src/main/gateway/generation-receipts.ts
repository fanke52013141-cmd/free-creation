import { createHash } from 'node:crypto'
import type {
  ImageEditInput,
  ImageGenerateInput,
  SpeechGenerateInput
} from '../../shared/contracts'
import type { MediaAsset, ProviderConfig } from '../../shared/types'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import { getDb } from '../store/db'
import { getMediaAsset } from '../store/media.repo'
import { GatewayError } from './factory'
import { opaqueId } from './protocol-ids'
import {
  beginExternalRunGatewayCall,
  markExternalRunGatewaySubmitted,
  settleExternalRunGatewayCall
} from '../agent-access/run-recovery-store'

type Request = ImageEditInput | ImageGenerateInput | SpeechGenerateInput
type Operation = 'image.generate' | 'image.edit' | 'speech.synthesize'

export interface RemoteReceipt {
  taskId?: string
  fileId?: string
  referenceHashes?: string[]
  /** Non-secret format hint so original-task recovery can materialize audio correctly. */
  audioFormat?: string
}

export interface GenerationJournal {
  original?: RemoteReceipt
  reserve(): void
  accepted(receipt: RemoteReceipt): void
  rejected(): void
}

/** Main-owned human decision; never supplied by the generation request. */
export type ConfirmUnacceptedSpeech = (createdAt: number) => Promise<boolean>

/** 回执占位行是否仍在本进程飞行中；5xx/断网后残留的占位属于待人工核对事实，不是活跃执行。 */
export function isGenerationReceiptTaskActive(taskRowId: string): boolean {
  return active.has(taskRowId)
}

export const digest = (value: unknown): string =>
  createHash('sha256').update(canonicalFlowJson(value)).digest('hex')

const active = new Set<string>()

export function generationConnectionDigest(provider: ProviderConfig): string {
  return digest([
    provider.specId,
    provider.baseURL,
    provider.apiKey,
    provider.headers ?? {},
    ...(provider.dreaminaAccountFingerprint ? [provider.dreaminaAccountFingerprint] : []),
    ...(provider.customHttp ? [provider.customHttp] : [])
  ])
}


/**
 * Only unresolved intents occupy the queue. Identical requests after a complete
 * batch are new work. Partial batches retain their completed media IDs. IDs,
 * connection hashes and reference hashes only: no prompts, audio or signed URLs.
 */
export async function withGenerationReceipt(
  operation: Operation,
  input: Request,
  provider: ProviderConfig,
  execute: (journal?: GenerationJournal) => Promise<MediaAsset>,
  confirmUnacceptedSpeech?: ConfirmUnacceptedSpeech
): Promise<MediaAsset> {
  // Low-level protocol probes have neither a node nor an intent to recover.
  const scope = input.generation
  if (!scope) return execute()
  const { iteration, nodeId, index = 0, count = 1 } = scope
  if (
    !nodeId ||
    !Number.isSafeInteger(index) ||
    !Number.isSafeInteger(count) ||
    index < 0 ||
    count <= index ||
    count > 100
  )
    throw new GatewayError('INVALID_INPUT', '无效的生成批次标识')
  const externalTaskId =
    typeof scope.externalTaskId === 'string' &&
    /^[a-zA-Z0-9_:-]{1,160}$/.test(scope.externalTaskId)
      ? scope.externalTaskId
      : undefined
  if (scope.externalTaskId !== undefined && !externalTaskId)
    throw new GatewayError('INVALID_INPUT', '无效的外部任务标识')
  const batch =
    'rg-' +
    digest({
      operation,
      ...input,
      diagnostics: undefined,
      generation: {
        nodeId,
        count,
        loop: iteration?.loopId,
        item: iteration?.itemId,
        ...(externalTaskId ? { externalTaskId } : {})
      }
    })
  const connection = generationConnectionDigest(provider)
  const id = batch + ':' + index
  const db = getDb()
  let ledgerStarted = false
  const startLedgerCall = (): void => {
    if (!externalTaskId || ledgerStarted) return
    if (
      !beginExternalRunGatewayCall({
        taskId: externalTaskId,
        projectId: input.projectId,
        nodeId,
        gatewayTaskId: id,
        kind: operation,
        providerId: input.providerId,
        modelId: input.modelId,
        connectionDigest: connection
      })
    )
      throw new GatewayError('GENERATION_REJECTED', '所属外部任务已不在执行中，未提交请求')
    ledgerStarted = true
  }
  if (active.has(id)) throw new GatewayError('TASK_IN_FLIGHT', '该生成任务正在执行，请等待原任务')
  active.add(id)
  try {
    const row = db
      .prepare('SELECT input, output, status, created_at, updated_at, project_id, kind, node_id, provider_id, model_id FROM tasks WHERE id=?')
      .get(id) as
      { input: string; output: string | null; status: string; created_at: number; updated_at: number
        project_id: string; kind: string; node_id: string; provider_id: string; model_id: string } | undefined
    // A conflicting existing ID must block before any reference-upload POST,
    // not merely at the subsequent reservation INSERT. No cross-owner readback.
    if (row && (row.project_id !== input.projectId || row.kind !== operation ||
        row.node_id !== nodeId || row.provider_id !== input.providerId || row.model_id !== input.modelId))
      throw new GatewayError('TASK_OUTCOME_UNKNOWN', '原生成任务归属或模型不一致，未重新提交')
    let original: RemoteReceipt | undefined
    if (scope.recoveryOnly && (!row || !['running','success'].includes(row.status)))
      throw new GatewayError('TASK_OUTCOME_UNKNOWN', '没有可核验的原生成任务回执，未重新提交')
    if (row) {
      const saved = JSON.parse(row.input) as { connection: string; receipt?: RemoteReceipt }
      if (saved.connection !== connection)
        throw new GatewayError('PROVIDER_DRIFTED', '原生成任务尚未取回，请恢复原供应商连接后核对')
      if (row.status === 'success' && row.output) {
        const asset = getMediaAsset(JSON.parse(row.output).mediaId)
        if (asset?.path.startsWith('projects/' + input.projectId + '/media/'))
          return scope.recoveryOnly ? { ...asset, generationRecovered: true } : asset
        throw new GatewayError('MEDIA_NOT_FOUND', '批次中已完成的素材不存在，未重复提交')
      }
      original = saved.receipt
      if (scope.recoveryOnly && (row.status !== 'running' || !opaqueId(original?.taskId)))
        throw new GatewayError('TASK_OUTCOME_UNKNOWN', '原生成任务缺少有效任务号，未重新提交')
      if (!original || (!opaqueId(original.taskId) && !opaqueId(original.fileId))) {
        if (
          operation === 'speech.synthesize' && row.status === 'submitted' &&
          row.output === null && !original && confirmUnacceptedSpeech
        ) {
          const diagnostics = {
            ...('diagnostics' in input ? input.diagnostics : undefined),
            projectId: input.projectId,
            nodeId,
            taskId: id
          }
          emitGatewayEvent('task.control.started', '请求人工核对未受理的配音任务', diagnostics)
          const confirmed = await confirmUnacceptedSpeech(row.created_at).catch(() => false)
          const released = confirmed && db.prepare(
            "DELETE FROM tasks WHERE id=? AND project_id=? AND kind=? AND status='submitted' AND output IS NULL AND input=? AND updated_at=?"
          ).run(id, input.projectId, operation, row.input, row.updated_at).changes === 1
          emitGatewayEvent('task.control.completed', released ? '人工确认解除配音任务占位' : '配音任务占位保留', diagnostics, {
            status: released ? 'success' : 'failed', state: released ? 'released' : 'unknown'
          })
          if (released)
            throw new GatewayError('GENERATION_REJECTED', '已按人工确认解除原配音任务拦截，请再次点击生成')
        }
        throw new GatewayError(
          'TASK_OUTCOME_UNKNOWN',
          '原生成请求结果不明且缺少任务号，请到原供应商核对，未重复提交'
        )
      }
    }
    // Only a durable receipt may be exposed as safe to reconcile. A lost POST
    // before its receipt is always ambiguous, including timeouts and 5xx responses.
    let reserved = false
    let recoverable = Boolean(original)
    let rejected = false
    if (original) {
      startLedgerCall()
      emitGatewayEvent('task.control.started', '按原任务回执恢复取回', undefined, {
        upstreamTaskId: original.taskId,
        attributes: { operation, state: 'resuming' }
      })
    }
    const journal: GenerationJournal = {
      original,
      reserve() {
        if (scope.recoveryOnly)
          throw new GatewayError('TASK_OUTCOME_UNKNOWN', '原单恢复不允许发起新生成请求')
        const now = Date.now()
        const inserted = db
          .prepare(
            `INSERT INTO tasks
          (id,provider_id,model_id,node_id,project_id,kind,status,input,attempts,created_at,updated_at)
          VALUES (?,?,?,?,?,?,'submitted',?,0,?,?) ON CONFLICT DO NOTHING`
          )
          .run(
            id,
            input.providerId,
            input.modelId,
            nodeId,
            input.projectId,
            operation,
            JSON.stringify({ connection }),
            now,
            now
          )
        if (inserted.changes !== 1)
          throw new GatewayError('TASK_IN_FLIGHT', '原生成任务已被接管，未重复提交')
        try {
          startLedgerCall()
        } catch (error) {
          db.prepare(
            "DELETE FROM tasks WHERE id=? AND project_id=? AND kind=? AND status='submitted' AND output IS NULL AND input=?"
          ).run(id, input.projectId, operation, JSON.stringify({ connection }))
          throw error
        }
        reserved = true
      },
      accepted(receipt) {
        const changed = db
          .prepare(
            "UPDATE tasks SET input=?,status='running',updated_at=? WHERE id=? AND status='submitted'"
          )
          .run(JSON.stringify({ connection, receipt }), Date.now(), id)
        if (changed.changes !== 1)
          throw new GatewayError('TASK_OUTCOME_UNKNOWN', '任务回执未能保存，请核对原任务')
        recoverable = true
        if (externalTaskId) {
          const providerTaskId = opaqueId(receipt.taskId) ?? opaqueId(receipt.fileId)
          if (providerTaskId)
            markExternalRunGatewaySubmitted(externalTaskId, id, providerTaskId)
        }
        if (operation === 'speech.synthesize')
          emitGatewayEvent('model.request.accepted', '配音任务回执已保存', undefined, {
            upstreamTaskId: receipt.taskId,
            attributes: { operation, state: 'accepted' }
          })
      },
      rejected() {
        db.prepare("DELETE FROM tasks WHERE id=? AND status IN ('submitted','running')").run(id)
        rejected = true
        if (externalTaskId && ledgerStarted)
          settleExternalRunGatewayCall(externalTaskId, id, 'failed', 'GENERATION_REJECTED')
      }
    }
    const asset = await execute(journal).catch((error: unknown) => {
      if (original)
        emitGatewayEvent('task.control.completed', '原单取回未完成', undefined, {
          upstreamTaskId: original.taskId,
          status: 'failed',
          attributes: { operation, state: rejected ? 'failed' : 'unknown' }
        })
      const detail =
        error instanceof GatewayError
          ? error.message
          : error instanceof Error && error.message.includes('不一致')
            ? '原任务回执或结果标识不一致'
            : '未能确认上游响应或产物'
      if (externalTaskId && ledgerStarted && !rejected) {
        try {
          settleExternalRunGatewayCall(
            externalTaskId,
            id,
            'unknown',
            error instanceof GatewayError ? error.code : 'TASK_OUTCOME_UNKNOWN'
          )
        } catch {
          // A trace write must not mask the recoverable generation error.
        }
      }
      if (rejected) throw new GatewayError('GENERATION_REJECTED', detail)
      if (recoverable)
        throw new GatewayError(
          'TASK_RECOVERABLE',
          detail + '；原任务号已保留，按原输入再次执行只取回此任务'
        )
      if (reserved)
        throw new GatewayError(
          'TASK_OUTCOME_UNKNOWN',
          detail + '；未确认受理结果，请先到供应商核对'
        )
      throw error
    })
    // One local transaction: a crash cannot leave a fully completed batch masking a new intent.
    db.exec('SAVEPOINT complete_generation_receipt')
    try {
      db.prepare("UPDATE tasks SET output=?,status='success',updated_at=? WHERE id=?").run(
        JSON.stringify({ mediaId: asset.id }),
        Date.now(),
        id
      )
      db.prepare(
        `DELETE FROM tasks WHERE id GLOB ? AND status='success' AND
        (SELECT count(*) FROM tasks WHERE id GLOB ? AND status='success')=?`
      ).run(batch + ':*', batch + ':*', count)
      db.exec('RELEASE complete_generation_receipt')
    } catch (error) {
      db.exec('ROLLBACK TO complete_generation_receipt; RELEASE complete_generation_receipt')
      throw error
    }
    if (externalTaskId && ledgerStarted) {
      try {
        settleExternalRunGatewayCall(externalTaskId, id, 'succeeded')
      } catch {
        // The provider result is already committed; never turn a successful receipt into a paid retry.
      }
    }
    if (original)
      emitGatewayEvent('task.control.completed', '原单取回完成', undefined, {
        upstreamTaskId: original.taskId,
        status: 'success',
        attributes: { operation, state: 'success' }
      })
    return original ? { ...asset, generationRecovered: true } : asset
  } finally {
    active.delete(id)
  }
}
