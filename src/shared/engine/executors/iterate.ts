// 循环节点执行器（原迭代节点）
//
// 把 `in-list`（list.items@1）里的每个元素作为一次「循环体」执行：
// 对每一项，经 runSubflow 把当前项注入由 out-item 明确标记的循环体执行一次，
// 收集每项结果并输出结构化的 `{ items: [...] }` 列表（out-items）。
//
// 多产物收集：每项执行后收集循环体中所有节点的所有输出端口值，
// 按 { nodeId: { portId: value } } 结构化聚合，不再只取首个非空值。
//
// 完成标准：20 个镜头可受控批量执行、单项失败不丢其它成功结果、中止后可恢复未完成项。
// 每项结果带 source（index / itemId）与 status，失败的项保留原因；中止后续跑时，
// 已成功项的复用只发生在本节点的 nodeResult 记录内（resume 模式按 identity 跳过），
// 不存在下游节点「已生成则复用」机制，跨运行复用不被假设。
import { FRAME_ITEM_KIND } from '../storyboard-frames'
import { inputJson } from '../inputs'
import { readNodeConfig } from '../node-config'
import type { NodeExecutionContext, NodeExecutionResult, SubflowOutput } from '../executor-types'

export interface IterateConfig {
  /** 单项失败策略：skip 跳过继续 / fail 立即中止 / retry 重试后仍失败则跳过。 */
  onFailure: 'skip' | 'fail' | 'retry'
  /** retry 模式每项最多重试次数（不含首次）。 */
  maxRetries: number
  /** 最大处理条数；0 表示不限。 */
  limit: number
  /** 全部重跑 / 复用已成功项继续 / 只重跑上轮失败项。 */
  runMode: 'all' | 'resume' | 'failed' | 'changed'
  /**
   * 并行处理条数 1–4（W2）。只有宿主声明支持并行循环项（ctx.parallelItems）时才
   * 真正并行；否则自动降级为 1（顺序执行）。
   */
  concurrency: number
}

export type IterateItemStatus = 'pending' | 'done' | 'reused' | 'failed' | 'skipped'

export interface IterateItemSource {
  index: number
  itemId?: string
  /** 基于内容的稳定指纹；只和 itemId 一起用于恢复校验。 */
  fingerprint?: string
}

export interface IterateItemResult {
  /** 原始列表元素（作为子流程输入）。 */
  item: Record<string, unknown>
  /** 处理状态。 */
  status: IterateItemStatus
  /** 循环体所有节点所有输出端口的结构化聚合：{ nodeId: { portId: value } }。 */
  outputs?: Record<string, Record<string, unknown>>
  /** 仅供同输入的续跑校验，不能当成该项的完整输出提供给下游。 */
  partialOutputs?: SubflowOutput
  /** 远端是否受理无法确认时，不在续跑或重试中再次提交。 */
  remoteUnknown?: true
  /** Only this image node may perform original-task-only recovery. */
  recoverableImageNode?: string
  /** A complete paid reply failed the output contract. Nested replay cannot authorize repurchase. */
  completedInvalid?: true
  /** Missing paid output: ordinary resume must not silently purchase a replacement. */
  frameOutputMissing?: true
  /** 失败 / 跳过原因。 */
  error?: string
  /** 本项实际执行时使用的独立运行 ID；复用旧产物时保留原 ID 以便追溯。 */
  runId?: string
  /** 不把旧版成功记录重新标记成本轮模板的产物。 */
  bodyFingerprint?: string
  /** 来源追踪：序号 + 可选稳定 id（如镜头 id）。 */
  source: IterateItemSource
}

export interface IterateProgress {
  total: number
  completed: number
  pending: number
  done: number
  reused: number
  failed: number
  skipped: number
  mode: IterateConfig['runMode']
  concurrency?: number
  unmatchedFailures?: number
}

export interface IterationSlot {
  /** Null if this slot will not be run. */
  runId: string | null
  retainedRunId?: string
  /** A restored step can still point to a paid artifact from an earlier invocation. */
  retainedMediaIds?: string[]
}

export interface IterationCheckpoint {
  id: string
  progress: IterateProgress
  /** One stable page per 32 positions, each cell holds just its own JSON result. */
  pages: Record<string, Record<string, string>>
}

export interface IterateResult {
  checkpointId?: string
  items: IterateItemResult[]
  progress?: IterateProgress
  /**
   * 循环体指纹：renderer 对语义拓扑、输出归属及外部输入的版本摘要，经
   * NodeExecutionContext 注入（shared 侧拿不到循环体节点，headless / 单测路径可能缺省）。
   * 每轮写入结果头部；resume 时与上轮记录比对，不一致即拒绝续跑。无法校验旧记录时提示完整重跑。
   */
  bodyFingerprint?: string
}

export function parseIterate(text: string): IterateConfig {
  if (!text) {
    return { onFailure: 'skip', maxRetries: 0, limit: 0, runMode: 'all', concurrency: 2 }
  }
  try {
    const value = JSON.parse(text) as Record<string, unknown>
    return {
      onFailure:
        value.onFailure === 'fail' || value.onFailure === 'retry' ? value.onFailure : 'skip',
      maxRetries:
        typeof value.maxRetries === 'number' ? Math.min(10, Math.max(0, value.maxRetries)) : 0,
      limit: typeof value.limit === 'number' ? Math.max(0, value.limit) : 0,
      runMode:
        value.runMode === 'resume' || value.runMode === 'failed' || value.runMode === 'changed'
          ? value.runMode
          : 'all',
      // W2：并行数钳制 1–4；缺省 / 非法值回退 2（用户裁决 D2：默认并发 2，宿主已按项隔离）。
      concurrency:
        typeof value.concurrency === 'number' && Number.isFinite(value.concurrency)
          ? Math.min(4, Math.max(1, Math.round(value.concurrency)))
          : 2
    }
  } catch {
    return { onFailure: 'skip', maxRetries: 0, limit: 0, runMode: 'all', concurrency: 2 }
  }
}

/** 把对象序列化为键顺序稳定的字符串，确保恢复判定不受 JSON 字段顺序影响。 */
function stableSerialize(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
    .join(',')}}`
}

/** FNV-1a：足够用于本地运行记录的变更检测，不承担安全或加密用途。 */
function contentFingerprint(item: Record<string, unknown>): string {
  let hash = 0x811c9dc5
  const encoded = stableSerialize(item)
  for (let i = 0; i < encoded.length; i += 1) {
    hash ^= encoded.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function sourceFor(item: Record<string, unknown>, index: number): IterateItemSource {
  const itemId = typeof item.id === 'string' && item.id.trim() ? item.id : undefined
  return {
    index,
    ...(itemId ? { itemId, fingerprint: contentFingerprint(item) } : {})
  }
}

function progressFor(entries: IterateItemResult[], config: IterateConfig): IterateProgress {
  const counts: Record<IterateItemStatus, number> = {
    pending: 0,
    done: 0,
    reused: 0,
    failed: 0,
    skipped: 0
  }
  for (const entry of entries) counts[entry?.status ?? 'pending'] += 1
  return {
    total: entries.length,
    completed: entries.length - counts.pending,
    ...counts,
    mode: config.runMode
  }
}

function isSameItem(
  previous: IterateItemResult | undefined,
  item: Record<string, unknown>,
  source: IterateItemSource
): previous is IterateItemResult {
  const previousSource = previous?.source
  if (!previous || !previousSource?.itemId || !previousSource.fingerprint) return false
  return (
    previousSource.itemId === source.itemId &&
    previousSource.fingerprint === source.fingerprint &&
    stableSerialize(previous.item) === stableSerialize(item)
  )
}

/** A checkpoint can only modify the dense baseline created in that same invocation. */
export function parseIterateResult(text: string, stored?: unknown): IterateResult | null {
  if (!text) return null
  try {
    const value = JSON.parse(text) as IterateResult
    if (!Array.isArray(value.items)) return null
    const result: IterateResult = {
      items: value.items,
      ...(typeof value.checkpointId === 'string' ? { checkpointId: value.checkpointId } : {}),
      ...(value.progress && typeof value.progress === 'object' ? { progress: value.progress } : {}),
      ...(typeof value.bodyFingerprint === 'string'
        ? { bodyFingerprint: value.bodyFingerprint }
        : {})
    }
    const checkpoint = stored as Partial<IterationCheckpoint> | undefined
    if (value.checkpointId && checkpoint?.id === value.checkpointId && checkpoint.pages) {
      for (const page of Object.values(checkpoint.pages)) {
        for (const [position, cell] of Object.entries(page ?? {})) {
          const index = Number(position)
          const baseline = result.items[index]
          if (!Number.isInteger(index) || !baseline || typeof cell !== 'string') continue
          try {
            const entry = JSON.parse(cell) as IterateItemResult
            if (
              entry?.source?.index !== index ||
              entry.bodyFingerprint !== result.bodyFingerprint ||
              stableSerialize(entry.item) !== stableSerialize(baseline.item)
            )
              continue
            result.items[index] = entry
          } catch {
            // One damaged cell must not discard other successful items.
          }
        }
      }
      result.progress = progressFor(
        result.items,
        parseIterate(JSON.stringify({ runMode: value.progress?.mode }))
      )
      result.progress.concurrency = value.progress?.concurrency
      result.progress.unmatchedFailures = value.progress?.unmatchedFailures
    }
    return result
  } catch {
    return null
  }
}

/**
 * 从循环体输出里收集所有节点所有输出端口的结构化值。
 * 输入格式：{ nodeId: { portId: [{ value: ... }, ...] } }
 * 输出格式：{ nodeId: { portId: value } }（每个端口取首个值，多值端口取数组）
 */
function collectAllOutputs(
  output: Record<string, unknown>
): Record<string, Record<string, unknown>> | undefined {
  const result: Record<string, Record<string, unknown>> = {}
  let hasAny = false
  for (const [nodeId, portMap] of Object.entries(output)) {
    if (!portMap || typeof portMap !== 'object') continue
    const ports = portMap as Record<string, unknown>
    const portValues: Record<string, unknown> = {}
    for (const [portId, packets] of Object.entries(ports)) {
      if (Array.isArray(packets) && packets.length > 0) {
        const packetArr = packets as Array<{ value?: unknown }>
        const values = packetArr.map((p) => p?.value).filter((v) => v !== undefined)
        if (values.length > 0) {
          portValues[portId] = values.length === 1 ? values[0] : values
          hasAny = true
        }
      } else if (packets && typeof packets === 'object' && 'value' in packets) {
        const value = (packets as { value?: unknown }).value
        if (value !== undefined) {
          portValues[portId] = value
          hasAny = true
        }
      }
    }
    if (Object.keys(portValues).length > 0) {
      result[nodeId] = portValues
    }
  }
  return hasAny ? result : undefined
}

function retainedMediaIds(entry: IterateItemResult): string[] {
  const values =
    entry.outputs ?? (entry.partialOutputs && collectAllOutputs(entry.partialOutputs))
  const ids = new Set<string>()
  for (const ports of Object.values(values ?? {})) {
    if (!ports || typeof ports !== 'object') continue
    for (const output of Object.values(ports)) {
      for (const value of Array.isArray(output) ? output : [output]) {
        if (value && typeof value.mediaId === 'string' && value.mediaId) ids.add(value.mediaId)
      }
    }
  }
  return [...ids]
}

/** 循环体是否产生了任何可见输出。 */
function outputEmpty(output: Record<string, unknown>): boolean {
  for (const packets of Object.values(output)) {
    const packetsRecord = packets as Record<string, unknown>
    if (Object.keys(packetsRecord).length > 0) return false
  }
  return true
}

/** 对单个列表项执行一次循环体（含失败 / 重试语义）。 */
async function runItem(
  ctx: NodeExecutionContext,
  config: IterateConfig,
  item: Record<string, unknown>,
  index: number,
  itemRunId: string,
  total: number,
  source: IterateItemSource,
  itemIdUnique: boolean,
  submitted: () => void,
  resumeOutputs?: SubflowOutput,
  recoverableImageNode?: string
): Promise<IterateItemResult> {
  const base = { source, ...(ctx.bodyFingerprint ? { bodyFingerprint: ctx.bodyFingerprint } : {}) }
  if (ctx.signal.cancelled) return { item, status: 'skipped', error: '已取消', ...base,
    ...(recoverableImageNode ? { recoverableImageNode } : {}) }

  let retries = 0
  for (;;) {
    if (ctx.signal.cancelled) return { item, status: 'skipped', error: '已取消', ...base,
    ...(recoverableImageNode ? { recoverableImageNode } : {}) }
    let output: Record<string, unknown> | undefined
    let remoteSubmitted = false
    try {
      const targets = (ctx.outgoing ?? []).filter((edge) => edge.fromPortId === 'out-item')
      output = (await ctx.runSubflow?.({
        nodeIds: targets.map((edge) => edge.nodeId),
        item,
        index,
        itemCount: total,
        itemId: source.itemId,
        itemIdUnique,
        itemRunId,
        ...(resumeOutputs ? { resumeOutputs } : {}),
        ...(recoverableImageNode ? { recoverableImageNode } : {}),
        onRemoteSubmission: () => {
          remoteSubmitted = true
          submitted()
        },
        iterationNodeId: ctx.node.id,
        itemTargets: targets.map((edge) => ({ nodeId: edge.nodeId, portId: edge.toPortId }))
      })) as Record<string, unknown> | undefined
    } catch (e) {
      // 中途取消不是失败：runSubflowForIterate 在取消时抛错而非返回部分输出。
      // 该项必须标记为已取消（不参与 onFailure 重试），resume 模式才不会把
      // 残缺产物当 done 复用（F08）。
      const details = e as { partialOutputs?: SubflowOutput; remoteUnknown?: boolean; completedInvalid?: boolean; recoverableImageNode?: string | null } | undefined
      const partialOutputs = details?.partialOutputs ?? resumeOutputs
      const recoveryNode = details?.recoverableImageNode === null ? undefined : details?.recoverableImageNode ?? recoverableImageNode
      const recovery = {
        ...(partialOutputs ? { partialOutputs } : {}),
        ...(details?.remoteUnknown ? { remoteUnknown: true as const } : {}),
        ...(recoveryNode ? { recoverableImageNode: recoveryNode } : {}),
        ...(details?.completedInvalid ? { completedInvalid: true as const } : {})
      }
      if (ctx.signal.cancelled)
        return { item, status: 'skipped', error: '已取消', ...base, ...recovery }
      const msg = e instanceof Error ? e.message : String(e)
      if (
        !remoteSubmitted &&
        !details?.remoteUnknown && !details?.completedInvalid && !recovery.recoverableImageNode &&
        config.onFailure === 'retry' &&
        retries < config.maxRetries
      ) {
        retries += 1
        resumeOutputs = partialOutputs
        continue
      }
      return { item, status: 'failed', error: msg, runId: itemRunId, ...base, ...recovery }
    }
    if (!output) {
      return { item, status: 'skipped', error: '未配置子流程', ...base }
    }
    if (!outputEmpty(output)) {
      return { item, status: 'done', outputs: collectAllOutputs(output), runId: itemRunId, ...base }
    }
    if (!remoteSubmitted && config.onFailure === 'retry' && retries < config.maxRetries) {
      retries += 1
      continue
    }
    return { item, status: 'failed', error: '循环体未产生输出', runId: itemRunId, ...base }
  }
}

/**
 * Nested item IDs can exceed the 128-character recipe/diagnostic limit. Retain
 * ordinary IDs verbatim and bind an overlong suffix to both halves of the name.
 */
export function boundedIterationId(value: string): string {
  if (value.length <= 128) return value
  const suffix = contentFingerprint({ value }) + contentFingerprint({ reversed: [...value].reverse() })
  return value.slice(0, 105) + ':ref:' + suffix
}

function itemRunIdFor(ctx: NodeExecutionContext, source: IterateItemSource): string {
  const workflowRunId = ctx.runId || 'workflow'
  const identity = source.itemId
    ? `${source.itemId}:${source.fingerprint ?? 'unknown'}`
    : `index:${source.index}`
  return boundedIterationId(
    `${workflowRunId}:item:${source.index}:${contentFingerprint({ identity })}:${ctx.node.id}`
  )
}

/** Duplicate IDs are ambiguous even if the two rows have different contents. */
function uniqueById(entries: IterateItemResult[]): Map<string, IterateItemResult | null> {
  const unique = new Map<string, IterateItemResult | null>()
  for (const entry of entries) {
    const id = entry?.source?.itemId
    if (typeof id !== 'string' || !id.trim()) continue
    unique.set(id, unique.has(id) ? null : entry)
  }
  return unique
}

export const iterateExecutor = async (ctx: NodeExecutionContext): Promise<NodeExecutionResult> => {
  const config = parseIterate(readNodeConfig(ctx.shape))
  const { bodyFingerprint } = ctx
  const list = inputJson(ctx.inputs, 'in-list')[0]
  if (!Array.isArray(list)) return { status: 'skipped', reason: '没有可循环的列表输入' }
  const bodyTargets = (ctx.outgoing ?? []).filter((edge) => edge.fromPortId === 'out-item')
  if (!ctx.runSubflow || !bodyTargets.length)
    return {
      status: 'skipped',
      reason: '未配置循环体（请从“当前项”端口连接要批量执行的第一个节点）'
    }
  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
  const previous = parseIterateResult(
    ctx.shape.meta?.nodeResult ?? '',
    ctx.shape.meta?.iterationCheckpoint
  )
  const compatible =
    !previous ||
    (!previous.bodyFingerprint && !bodyFingerprint?.startsWith('iter2:')) ||
    previous.bodyFingerprint === bodyFingerprint
  if (config.runMode !== 'all' && !compatible)
    return { status: 'failed', reason: '循环体已修改，不能续跑，请完整重跑' }

  const items = (config.limit > 0 ? list.slice(0, config.limit) : list) as Record<string, unknown>[]
  if (items.some((item) => !item || typeof item !== 'object' || Array.isArray(item)))
    return {
      status: 'failed',
      diagnosticPhase: 'input',
      reason: '循环项必须是对象，请检查列表输入'
    }
  const results: IterateItemResult[] = items.map((item, index) => ({
    item,
    source: sourceFor(item, index),
    status: 'pending'
  }))
  const current = uniqueById(results)
  const previousById = uniqueById(compatible ? (previous?.items ?? []) : [])
  const prior = results.map(({ item, source }) => {
    const id = source.itemId
    if (!id || !current.get(id)) return undefined
    const entry = previousById.get(id) ?? undefined
    if (!isSameItem(entry, item, source)) return undefined
    if (
      (entry.bodyFingerprint || bodyFingerprint?.startsWith('iter2:')) &&
      entry.bodyFingerprint !== bodyFingerprint
    )
      return undefined
    return entry
  })
  if (config.runMode !== 'all' && previous?.items.some((entry) => entry?.remoteUnknown))
    return {
      status: 'failed',
      diagnosticPhase: 'input',
      reason: '部分请求的远端受理状态未知。请先核实任务和费用，再决定是否全部重跑。'
    }
  const blockedPaid = new Set<number>()
  if (config.runMode !== 'all') {
    const bound = new Set(prior.filter(Boolean))
    // Reordering stable identities is safe. Changed/ambiguous identities must not discard a paid receipt.
    if (previous?.items.some(entry => entry?.recoverableImageNode && !bound.has(entry)))
      return { status:'failed', diagnosticPhase:'input', reason:'原生图回执无法绑定同一循环项，未重新提交。' }
    if (previous?.items.some(entry => entry?.completedInvalid && !bound.has(entry)))
      return { status:'failed', diagnosticPhase:'input', reason:'原付费回复未满足输出契约，无法绑定相同输入，未重新提交。' }
    prior.forEach((entry, i) => { if (entry?.completedInvalid) blockedPaid.add(i) })
  }
  // Check completed first frames as a single read-only preflight. A tombstone binds to the
  // same item fingerprint (including the explicit take); never infer permission to pay.
  const frameIds = new Map<number, string[]>()
  const blockedFrames = new Set<number>()
  if (config.runMode !== 'all') {
    for (let i = 0; i < prior.length; i++) {
      const entry = prior[i]
      if (!entry || items[i].kind !== FRAME_ITEM_KIND) continue
      if (entry.frameOutputMissing) { blockedFrames.add(i); continue }
      const completed = entry.status === 'done' || entry.status === 'reused'
      const outputs = completed ? entry.outputs : entry.partialOutputs && collectAllOutputs(entry.partialOutputs)
      const generators = ctx.frameGeneratorIds ?? Object.keys(outputs ?? {}).filter(id => outputs?.[id]?.['out-image'])
      if (!generators.length) continue // The same storyboard rows can also drive text-only loops.
      const ids: string[] = []
      for (const generator of generators) {
        if (!completed && !outputs?.[generator]) continue // not yet submitted when interrupted
        const val = outputs?.[generator]?.['out-image'] as { kind?: unknown; mediaId?: unknown } | undefined
        if (val?.kind === 'image' && typeof val.mediaId === 'string' && val.mediaId) ids.push(val.mediaId)
        else blockedFrames.add(i)
      }
      if (ids.length) frameIds.set(i, ids)
    }
  }
  if (frameIds.size) {
    try {
      if (!ctx.missingFrameImages) throw new Error('UNSUPPORTED')
      const missing = await ctx.missingFrameImages([...new Set([...frameIds.values()].flat())])
      for (const [i, ids] of frameIds) if (ids.some(id => missing.has(id))) blockedFrames.add(i)
    } catch {
      // Ambiguous I/O must keep the previous checkpoint intact, not turn a transient fault into loss.
      return { status: 'failed', diagnosticPhase: 'input', reason: '无法核对首帧文件，未重新生成；请重试' }
    }
  }
  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
  const reusable = (index: number): IterateItemResult | undefined => {
    const entry = prior[index]
    if (blockedFrames.has(index)) return undefined
    if (!entry || entry.recoverableImageNode || (entry.status !== 'done' && entry.status !== 'reused')) return undefined
    if (!entry.outputs || !Object.keys(entry.outputs).length) return undefined
    const { item, source } = results[index]
    return { ...entry, item, source, status: 'reused' }
  }
  const slots: IterationSlot[] = []
  const pending: number[] = []
  for (let index = 0; index < results.length; index++) {
    const reuse = config.runMode !== 'all' && reusable(index)
    if (blockedPaid.has(index)) {
      const entry = prior[index]!
      results[index] = { ...entry, item: results[index].item, source: results[index].source, status: 'failed' }
      slots.push({ runId:null, retainedRunId:entry.runId, retainedMediaIds:retainedMediaIds(entry) })
    } else if (blockedFrames.has(index)) {
      results[index] = {
        ...results[index], status: 'failed', frameOutputMissing: true,
        ...(prior[index]?.recoverableImageNode ? { recoverableImageNode:prior[index]?.recoverableImageNode } : {}),
        ...(bodyFingerprint ? { bodyFingerprint } : {}),
        error: '首帧文件不可用，未重新生成；请明确标记本镜重做'
      }
      slots.push({ runId: null })
    } else if (reuse) {
      results[index] = reuse
      slots.push({ runId: null, retainedRunId: reuse.runId, retainedMediaIds: retainedMediaIds(reuse) })
    } else if (config.runMode === 'failed' && prior[index]?.status !== 'failed') {
      results[index] = {
        ...results[index], status: 'skipped', error: '本项没有匹配的失败记录',
        ...(prior[index]?.recoverableImageNode ? {
          recoverableImageNode:prior[index]?.recoverableImageNode,
          partialOutputs:prior[index]?.partialOutputs,
          bodyFingerprint:prior[index]?.bodyFingerprint
        } : {})
      }
      slots.push({ runId: null })
    } else {
      pending.push(index)
      // The initial checkpoint must not lose already verified steps on a second interruption.
      if (config.runMode !== 'all' && prior[index]?.recoverableImageNode) {
        results[index].recoverableImageNode = prior[index]?.recoverableImageNode
        results[index].bodyFingerprint = bodyFingerprint
      }
      if (config.runMode !== 'all' && prior[index]?.partialOutputs) {
        results[index].partialOutputs = prior[index]?.partialOutputs
        if (bodyFingerprint) results[index].bodyFingerprint = bodyFingerprint
      }
      slots.push({
        runId: itemRunIdFor(ctx, results[index].source),
        ...(results[index].partialOutputs ? { retainedMediaIds: retainedMediaIds(results[index]) } : {})
      })
    }
  }
  const unmatched =
    config.runMode === 'failed'
      ? Math.max(
          0,
          (previous?.items.filter((entry) => entry?.status === 'failed').length ?? 0) -
            pending.length - blockedPaid.size
        )
      : 0
  if (config.runMode === 'failed' && !pending.length && !blockedFrames.size) {
    // No mutations, including canvas projections: keep the last usable ledger intact.
    return {
      status: 'failed',
      diagnosticPhase: 'input',
      reason: '没有可安全重试的失败项。请检查列表中唯一、非空的字符串 ID 和内容，或选择全部重跑。'
    }
  }
  const concurrency = ctx.parallelItems ? config.concurrency : 1
  if (config.concurrency > concurrency)
    ctx.trace?.(
      'execution',
      'info',
      `并行数 ${config.concurrency} 需要宿主支持并行循环项（parallelItems），当前按顺序执行`
    )
  ctx.trace?.(
    'execution',
    'info',
    `循环计划：${items.length} 项，待运行 ${pending.length} 项，并发上限 ${concurrency}，未匹配失败项 ${unmatched} 项`
  )

  const progress: IterateProgress = {
    ...progressFor(results, config),
    concurrency,
    ...(unmatched ? { unmatchedFailures: unmatched } : {})
  }
  const data: IterateResult = {
    items: results,
    progress,
    ...(bodyFingerprint ? { bodyFingerprint } : {})
  }
  const checkpointId = `${ctx.runId ?? 'workflow'}:${ctx.node.id}`
  const incremental = Boolean(ctx.updateMeta && ctx.runId && items.length > 16)
  let pages: IterationCheckpoint['pages'] = {}
  const persist = (index: number, result: IterateItemResult, paid = false): void => {
    results[index] = result
    progress.pending -= 1
    progress.completed += 1
    progress[result.status] += 1
    if (incremental) {
      // Commit each paid result immediately. Copy one bounded page; never re-encode
      // all prior prompts/media on every progress tick.
      const page = Math.floor(index / 32)
      pages = { ...pages, [page]: { ...pages[page], [index]: JSON.stringify(result) } }
      ctx.updateMeta!({
        iterationCheckpoint: { id: checkpointId, pages, progress: { ...progress } }
      })
    } else if (
      paid ||
      items.length <= 16 ||
      progress.completed % Math.ceil(items.length / 12) === 0
    ) {
      // Minimal hosts without an incremental meta channel: compact local-only
      // progress, but never defer a result once a remote call has been attempted.
      ctx.updateResult(JSON.stringify(data))
    }
  }
  ctx.prepareIteration?.(slots)
  ctx.updateResult(JSON.stringify(incremental ? { ...data, checkpointId } : data))
  let cursor = 0
  let failedAny = false
  let interruptedWrite = false
  const worker = async (): Promise<void> => {
    while (
      !interruptedWrite &&
      cursor < pending.length &&
      !ctx.signal.cancelled &&
      !(failedAny && config.onFailure === 'fail')
    ) {
      const index = pending[cursor++]
      await ctx.waitForResume?.()
      if (interruptedWrite || ctx.signal.cancelled || (failedAny && config.onFailure === 'fail'))
        break
      let paid = false
      const result = await runItem(
        ctx,
        config,
        items[index],
        index,
        slots[index].runId!,
        items.length,
        results[index].source,
        current.get(results[index].source.itemId ?? '') != null,
        () => {
          paid = true
        },
        results[index].partialOutputs,
        results[index].recoverableImageNode
      )
      if (result.status === 'failed') failedAny = true
      persist(index, result, paid)
    }
  }
  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, pending.length) }, () =>
      worker().catch((error) => {
        interruptedWrite = true
        throw error
      })
    )
  )
  const interrupted = workers.find((result) => result.status === 'rejected')
  if (interrupted?.status === 'rejected') throw interrupted.reason
  for (const index of pending) {
    if (results[index].status !== 'pending') continue
    const entry = reusable(index) ?? {
      ...results[index],
      status: 'skipped' as const,
      error: ctx.signal.cancelled ? '已取消' : '未执行'
    }
    results[index] = entry
    progress.pending -= 1
    progress.completed += 1
    progress[entry.status] += 1
  }
  ctx.restoreSubflowInputs?.({
    nodeIds: bodyTargets.map((edge) => edge.nodeId),
    iterationNodeId: ctx.node.id
  })
  ctx.updateResult(JSON.stringify(data))
  if (incremental || ctx.shape.meta?.iterationCheckpoint)
    ctx.updateMeta?.({ iterationCheckpoint: '' })
  ctx.updateProps({ config: JSON.stringify(config) })
  if (ctx.signal.cancelled) return { status: 'skipped', reason: '已取消' }
  if (blockedPaid.size) return { status:'failed', reason:'原付费回复未满足输出契约，未自动重新生成。' }
  if (blockedFrames.size) return { status: 'failed', diagnosticPhase: 'input', reason: '部分首帧文件不可用，未自动重新生成；可标记对应镜头重做' }
  if (failedAny && config.onFailure === 'fail')
    return { status: 'failed', reason: '迭代中存在失败项' }
  if (
    pending.length > 0 &&
    progress.done === 0 &&
    (progress.reused === 0 || config.runMode === 'failed')
  )
    return { status: 'failed', reason: '循环未完成任何一项，请检查失败记录' }
  if (unmatched)
    return {
      status: 'failed',
      reason: `有 ${unmatched} 个失败项无法匹配，请检查稳定 ID 或选择全部重跑`
    }
  return { status: 'done' }
}
