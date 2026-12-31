import { createHash } from 'node:crypto'
import { contextValueBytes } from './material-budget'
import { z } from 'zod'
import { canonicalFlowJson } from './semantic-revision'
import type { ProjectCreativeContextSnapshot } from '../project-creative'
import {
  ContextManifestSchema,
  ContextMissingSchema,
  type ContextManifest,
  type ContextManifestEntry,
  type StageDeliveryFact,
  type StageInputs
} from './stage-contracts'

export {
  ContextManifestSchema,
  ContextManifestEntrySchema,
  ContextMissingSchema,
  type ContextManifest,
  type ContextManifestEntry
} from './stage-contracts'

/**
 * AF-02 输入编制（ContextManifest）：一次任务固定一份 manifest。
 * 纯函数编制器：按声明选择器从已交付事实取字段/片段，去重保序、预算校验、缺项报告。
 * 不读取"最新版本"可变指针；只消费调用方传入的固定交付事实。正文不入日志（宿主仅记计数/hash）。
 */
const sha256 = (value: string): string =>
  `sha256:${createHash('sha256').update(value).digest('hex')}`

function resolvePath(root: unknown, path: string): { found: boolean; value?: unknown } {
  if (!path) return { found: true, value: root }
  let current: unknown = root
  for (const segment of path.split('.')) {
    if (current === null || typeof current !== 'object') return { found: false }
    const record = current as Record<string, unknown>
    if (!Object.prototype.hasOwnProperty.call(record, segment)) return { found: false }
    current = record[segment]
  }
  return { found: true, value: current }
}

/** 把交付输出值规范化为可编制根：json→data；text/markdown→{ text }；媒体→引用对象。 */
function outputRoot(output: StageDeliveryFact['outputs'][number]): {
  kind: ContextManifestEntry['kind']
  root: unknown
} {
  if (output.kind === 'json') return { kind: 'json', root: output.data }
  if (output.kind === 'text' || output.kind === 'markdown')
    return { kind: output.kind, root: { text: output.text ?? '' } }
  return { kind: output.kind as ContextManifestEntry['kind'], root: output }
}

export interface ContextBuildOptions {
  /** 模型容量扣除输出/框架预留后的可用字节；与声明预算取较小值。 */
  modelCapacityBytes?: number
  /** Material supplied through a confirmed request for this waiting stage. */
  humanMaterial?: string
  /** 启动任务时冻结的项目创作档案；只有阶段声明 projectContext 时消费。 */
  projectContext?: ProjectCreativeContextSnapshot
  /**
   * Internal effective-input reconstruction only: retain every deduplicated candidate
   * instead of clipping optional entries. The hash still uses the declared real limit.
   */
  includeAllCandidates?: boolean
}

/**
 * 编制一份 ContextManifest。缺项与超预算都给出稳定原因，不静默放行或截断必需内容。
 * 必需内容超预算 → exceeded=true（宿主据此停止并显示原因）；可选内容超预算 → 丢弃并记 dropped。
 */
export function buildContextManifest(
  stageKey: string,
  inputs: StageInputs,
  deliveries: StageDeliveryFact[],
  options: ContextBuildOptions = {}
): ContextManifest {
  const limitBytes = Math.min(inputs.budgetBytes, options.modelCapacityBytes ?? inputs.budgetBytes)
  const entries: ContextManifestEntry[] = []
  const missing: z.infer<typeof ContextMissingSchema>[] = []
  const dropped: z.infer<typeof ContextMissingSchema>[] = []
  const candidatesByHash = new Map<string, ContextManifestEntry>()
  for (const selector of inputs.selectors) {
    const fact = deliveries.find((delivery) => delivery.stageKey === selector.sourceStageKey)
    if (!fact) {
      missing.push({
        sourceStageKey: selector.sourceStageKey,
        path: selector.path,
        required: selector.required,
        code: 'DELIVERY_MISSING'
      })
      continue
    }
    let resolvedAny = false
    const candidates = selector.path === '$handoff'
      ? fact.handoffNote === undefined ? [] : [{ kind: 'text' as const, root: fact.handoffNote }]
      : fact.outputs.map(outputRoot)
    for (const { kind, root } of candidates) {
      const resolved = resolvePath(root, selector.path === '$handoff' ? '' : selector.path)
      if (!resolved.found) continue
      resolvedAny = true
      const value = resolved.value
      const contentHash = sha256(canonicalFlowJson(value))
      const candidateKey = canonicalFlowJson([selector.sourceStageKey, contentHash])
      const prior = candidatesByHash.get(candidateKey)
      if (prior && (prior.required || !selector.required)) continue
      const bytes = contextValueBytes(value)
      const entry: ContextManifestEntry = {
        sourceStageKey: selector.sourceStageKey,
        path: selector.path,
        kind,
        value,
        bytes,
        required: selector.required,
        ...(selector.purpose ? { purpose: selector.purpose } : {}),
        contentHash
      }
      candidatesByHash.set(candidateKey, entry)
    }
    if (!resolvedAny)
      missing.push({
        sourceStageKey: selector.sourceStageKey,
        path: selector.path,
        required: selector.required,
        code: 'FIELD_MISSING'
      })
  }
  // 项目创作档案：独立预算、固定为任务启动时快照；只把已确认且摘要校验通过的锚点带入。
  if (inputs.projectContext) {
    const projectSourceKey = 'project:creative'
    const snapshot = options.projectContext
    const projectBudget = inputs.projectContext.budgetBytes
    let projectBytes = 0
    const addProjectEntry = (path: string, value: unknown, purpose: string): void => {
      const bytes = contextValueBytes(value)
      if (!options.includeAllCandidates && projectBytes + bytes > projectBudget) {
        dropped.push({
          sourceStageKey: projectSourceKey,
          path,
          required: false,
          code: 'FIELD_MISSING'
        })
        return
      }
      projectBytes += bytes
      const contentHash = sha256(canonicalFlowJson(value))
      const candidateKey = canonicalFlowJson([projectSourceKey, contentHash])
      candidatesByHash.set(candidateKey, {
        sourceStageKey: projectSourceKey,
        path,
        kind: 'json',
        value,
        bytes,
        required: false,
        purpose,
        contentHash
      })
    }
    if (!snapshot) {
      missing.push({
        sourceStageKey: projectSourceKey,
        path: '',
        required: false,
        code: 'DELIVERY_MISSING'
      })
    } else {
      if (inputs.projectContext.includeBrief) {
        addProjectEntry(
          'brief',
          { creativeRevision: snapshot.creativeRevision, brief: snapshot.profile.brief },
          '项目说明书'
        )
      }
      for (const anchorId of inputs.projectContext.anchorIds) {
        const anchor = snapshot.profile.anchors.find((item) => item.anchorId === anchorId)
        const usable =
          anchor &&
          anchor.status === 'confirmed' &&
          anchor.integrity === 'verified'
        if (!usable) {
          missing.push({
            sourceStageKey: projectSourceKey,
            path: `anchors.${anchorId}`,
            required: false,
            code: 'FIELD_MISSING'
          })
          continue
        }
        addProjectEntry(
          `anchors.${anchorId}`,
          {
            creativeRevision: snapshot.creativeRevision,
            anchorId: anchor.anchorId,
            mediaId: anchor.mediaId,
            role: anchor.role,
            note: anchor.note
          },
          '视觉参考锚点'
        )
      }
    }
  }
  // Reserve the entire required budget before admitting optional selectors.
  const requiredBytes = [...candidatesByHash.values()].reduce(
    (total, entry) => total + (entry.required ? entry.bytes : 0), 0
  )
  let usedBytes = requiredBytes
  for (const entry of candidatesByHash.values()) {
    if (entry.required || options.includeAllCandidates) {
      entries.push(entry)
      if (!entry.required && options.includeAllCandidates) usedBytes += entry.bytes
    } else if (usedBytes + entry.bytes <= limitBytes) {
      entries.push(entry)
      usedBytes += entry.bytes
    } else {
      dropped.push({
        sourceStageKey: entry.sourceStageKey, path: entry.path, required: false, code: 'FIELD_MISSING'
      })
    }
  }
  const exceeded = requiredBytes > limitBytes
  if (!options.includeAllCandidates && exceeded && inputs.overflow === 'ask-human' && options.humanMaterial?.trim() &&
      !missing.some((entry) => entry.required)) {
    const replacement = buildContextManifest(stageKey, {
      selectors: [{ sourceStageKey: 'human:context', path: 'text', required: true }],
      budgetBytes: inputs.budgetBytes
    }, [{
      stageKey: 'human:context', nodeId: stageKey, humanDecided: true,
      outputs: [{ kind: 'text', text: options.humanMaterial.trim() }]
    }], { modelCapacityBytes: options.modelCapacityBytes })
    if (!contextManifestBlocking(replacement)) return replacement
  }
  if (!options.includeAllCandidates && exceeded && inputs.overflow === 'summarize' && inputs.summarySelector &&
      !missing.some((entry) => entry.required)) {
    const summary = buildContextManifest(stageKey, {
      selectors: [inputs.summarySelector], budgetBytes: inputs.budgetBytes
    }, deliveries, options)
    if (!contextManifestBlocking(summary) &&
        summary.entries.every((entry) => entry.kind === 'text' || entry.kind === 'markdown' || entry.kind === 'json'))
      return summary
  }
  const body = { stageKey, entries, missing, dropped, budget: { limitBytes, usedBytes, exceeded } }
  return ContextManifestSchema.parse({
    schemaVersion: 1,
    ...body,
    manifestHash: compiledContextManifestHash(body)
  })
}

function compiledContextManifestHash(
  { stageKey, entries, missing, dropped, budget }: Pick<ContextManifest, 'stageKey' | 'entries' | 'missing' | 'dropped' | 'budget'>
): string {
  return sha256(
    canonicalFlowJson({
      stageKey,
      entries: entries.map((entry) => ({
        sourceStageKey: entry.sourceStageKey,
        path: entry.path,
        kind: entry.kind,
        bytes: entry.bytes,
        required: entry.required,
        ...(entry.purpose ? { purpose: entry.purpose } : {}),
        contentHash: entry.contentHash
      })),
      missing,
      dropped,
      budget
    })
  )
}

/** Recheck a persisted buildContextManifest result, not an assembleContextManifest receipt. */
export function validCompiledContextManifest(manifest: ContextManifest): boolean {
  return (
    manifest.manifestHash === compiledContextManifestHash(manifest) &&
    manifest.budget.usedBytes <= manifest.budget.limitBytes &&
    manifest.entries.reduce((bytes, entry) => bytes + entry.bytes, 0) === manifest.budget.usedBytes &&
    manifest.entries.every((entry) =>
      entry.value !== undefined &&
      entry.bytes === contextValueBytes(entry.value) &&
      entry.contentHash === sha256(canonicalFlowJson(entry.value))
    )
  )
}

/** Stable identity of one selector contribution, independent of the source's other ports. */
export function contextManifestEntryKey(entry: ContextManifestEntry): string {
  return canonicalFlowJson([
    entry.sourceStageKey,
    entry.path,
    entry.kind,
    entry.contentHash,
    entry.required
  ])
}

/** The preview and final manifest share the same cross-edge identity and required precedence. */
export function uniqueContextContributions(candidates: ContextManifestEntry[]): ContextManifestEntry[] {
  const candidatesByHash = new Map<string, ContextManifestEntry>()
  for (const entry of candidates) {
    const candidateKey = canonicalFlowJson([entry.sourceStageKey, entry.contentHash])
    const prior = candidatesByHash.get(candidateKey)
    if (prior && (prior.required || !entry.required)) continue
    candidatesByHash.set(candidateKey, entry)
  }
  return [...candidatesByHash.values()]
}

/**
 * Rebuild a manifest from the exact effective contributions that will be dispatched.
 * Optional entries which no longer fit are reported, never silently admitted.
 */
export function assembleContextManifest(
  stageKey: string,
  limitBytes: number,
  candidates: ContextManifestEntry[],
  missing: ContextManifest['missing'] = []
): ContextManifest {
  const unique = uniqueContextContributions(candidates)
  const entries: ContextManifestEntry[] = []
  const dropped: ContextManifest['dropped'] = []
  const requiredBytes = unique.reduce(
    (total, entry) => total + (entry.required ? entry.bytes : 0),
    0
  )
  let usedBytes = requiredBytes
  for (const entry of unique) {
    if (entry.required) entries.push(entry)
    else if (usedBytes + entry.bytes <= limitBytes) {
      entries.push(entry)
      usedBytes += entry.bytes
    } else {
      dropped.push({
        sourceStageKey: entry.sourceStageKey,
        path: entry.path,
        required: false,
        code: 'FIELD_MISSING'
      })
    }
  }
  const exceeded = requiredBytes > limitBytes
  const manifestHash = sha256(
    canonicalFlowJson({
      stageKey,
      entries: entries.map((entry) => ({
        sourceStageKey: entry.sourceStageKey,
        path: entry.path,
        contentHash: entry.contentHash,
        required: entry.required
      })),
      missing,
      dropped,
      limitBytes
    })
  )
  return ContextManifestSchema.parse({
    schemaVersion: 1,
    stageKey,
    entries,
    missing,
    dropped,
    budget: { limitBytes, usedBytes, exceeded },
    manifestHash
  })
}

/** 必需缺项/超预算是否阻断分派（宿主与预览共用口径）。 */
export function contextManifestBlocking(manifest: ContextManifest): boolean {
  return manifest.budget.exceeded || manifest.missing.some((item) => item.required)
}
