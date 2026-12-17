import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  sameSkillCatalogPin,
  SkillCatalogEntrySchema,
  SkillCatalogPinSchema,
  SkillCatalogRequestSchema,
  type SkillCatalog,
  type SkillCatalogEntry,
  type SkillCatalogPin,
  type SkillCatalogRequest,
  type SkillCatalogSource,
  type SkillCatalogSourceError
} from '../shared/skill-catalog'
import { AgentRuntimeError, SkillPackageSchema } from '../shared/agent-flow/runtime-contracts'
import { emitGatewayEvent } from './diagnostics/gateway-events'
import { newSpanId, newTraceId } from '../shared/observability'
import { FlowSkillStore } from './agent-flow/skill-store'
import { PiCapabilityError } from './pi-capabilities/errors'
import { PiCapabilityStore } from './pi-capabilities/store'

const messages = {
  SKILL_CATALOG_INVALID: '技能目录请求无效。',
  SKILL_CATALOG_PROJECT_INACTIVE: '请先打开并保存此项目，再查看项目技能目录。',
  SKILL_CATALOG_SENDER_REJECTED: '此窗口无法查看技能目录。',
  SKILL_CATALOG_PIN_MISSING: '指定来源的技能版本不存在。',
  SKILL_CATALOG_PIN_MISMATCH: '指定来源的技能摘要已不匹配，请重新选择版本。',
  SKILL_CATALOG_SOURCE_CORRUPT: '技能目录记录无法校验。',
  SKILL_CATALOG_SOURCE_UNAVAILABLE: '暂时无法读取技能目录。'
} as const
type SkillCatalogErrorCode = keyof typeof messages

export class SkillCatalogError extends Error {
  constructor(readonly code: SkillCatalogErrorCode) {
    super(messages[code])
  }
}

function readError(error: unknown): SkillCatalogError {
  if (error instanceof SkillCatalogError) return error
  if (
    (error instanceof AgentRuntimeError && error.code === 'SKILL_MISSING') ||
    (error instanceof PiCapabilityError && error.code === 'PI_CAPABILITY_MISSING')
  )
    return new SkillCatalogError('SKILL_CATALOG_PIN_MISSING')
  if (
    error instanceof SyntaxError ||
    error instanceof z.ZodError ||
    (error instanceof AgentRuntimeError && error.code === 'SKILL_CONTENT_INVALID') ||
    (error instanceof PiCapabilityError && error.code === 'PI_REVISION_MISMATCH')
  )
    return new SkillCatalogError('SKILL_CATALOG_SOURCE_CORRUPT')
  return new SkillCatalogError('SKILL_CATALOG_SOURCE_UNAVAILABLE')
}

function sourceError(error: unknown): SkillCatalogSourceError {
  const code = readError(error).code
  return code === 'SKILL_CATALOG_SOURCE_CORRUPT' ? code : 'SKILL_CATALOG_SOURCE_UNAVAILABLE'
}

// Pi supports a wider, inert resource manifest. Its verified hash includes sourceHash when present.
// Do not reinterpret Pi packages as legacy Flow bundles, and do not change either stored format.
const PiStoredCatalogSkillSchema = z
  .object({
    ...SkillPackageSchema.shape,
    resources: z.record(z.string().min(1).max(300), z.string().max(32768)),
    sourceHash: SkillCatalogPinSchema.shape.contentHash.optional(),
    contentHash: SkillCatalogPinSchema.shape.contentHash,
    enabled: z.boolean(),
    installed: z.boolean(),
    trusted: z.boolean()
  })
  .strict()

type MetadataSource = {
  id: string
  version: string
  contentHash: string
  name: string
  resources: Record<string, string>
  installed?: boolean
  enabled: boolean
}
function project(source: SkillCatalogSource, skill: MetadataSource): SkillCatalogEntry {
  const installed = skill.installed ?? true
  return SkillCatalogEntrySchema.parse({
    pin: { source, id: skill.id, version: skill.version, contentHash: skill.contentHash },
    name: skill.name,
    installed,
    enabled: skill.enabled,
    availability: !installed ? 'pending-install' : skill.enabled ? 'ready' : 'disabled',
    resourceCount: Object.keys(skill.resources).length
  })
}

/** Read-only façade; project membership is supplied by the main host, not client state. */
export class SkillCatalogStore {
  private readonly flow: FlowSkillStore
  private readonly pi: PiCapabilityStore
  constructor(
    db: Database.Database,
    private readonly isProjectActive: (projectId: string) => boolean
  ) {
    this.flow = new FlowSkillStore(db)
    this.pi = new PiCapabilityStore(db)
  }

  list(projectId: string, page: Omit<SkillCatalogRequest, 'projectId'> = {}): SkillCatalog {
    const parsed = SkillCatalogRequestSchema.safeParse({ ...page, projectId })
    if (!parsed.success) throw new SkillCatalogError('SKILL_CATALOG_INVALID')
    const { offset, limit } = parsed.data
    this.assertScope(projectId)
    return this.observe(
      projectId,
      'catalog',
      () => {
        const skills: SkillCatalogEntry[] = []
        const errors: SkillCatalog['errors'] = []
        const sources = [
          ['flow', () => this.flow.inspectCatalog().map((skill) => project('flow', skill))],
          [
            'pi',
            () =>
              this.pi
                .skills(projectId)
                .map((skill) => project('pi', PiStoredCatalogSkillSchema.parse(skill)))
          ]
        ] as const
        for (const [source, read] of sources) {
          try {
            for (const entry of read()) skills.push(entry)
          } catch (error) {
            errors.push({ source, errorCode: sourceError(error) })
          }
        }
        return { skills: skills.slice(offset, offset + limit), total: skills.length, errors }
      },
      (result) => result.errors[0]?.errorCode
    )
  }

  /** Lookup is exact in the selected registry, including an unavailable installed state. */
  resolvePin(projectId: string, rawPin: SkillCatalogPin): SkillCatalogEntry {
    if (!SkillCatalogRequestSchema.safeParse({ projectId }).success)
      throw new SkillCatalogError('SKILL_CATALOG_INVALID')
    this.assertScope(projectId)
    return this.observe(projectId, 'catalog-resolve', () => {
      const parsed = SkillCatalogPinSchema.safeParse(rawPin)
      if (!parsed.success) throw new SkillCatalogError('SKILL_CATALOG_INVALID')
      const pin = parsed.data
      const entry =
        pin.source === 'flow'
          ? project('flow', this.flow.inspect(pin.id, pin.version))
          : project('pi', PiStoredCatalogSkillSchema.parse(this.pi.skill(projectId, pin)))
      if (!sameSkillCatalogPin(entry.pin, pin))
        throw new SkillCatalogError('SKILL_CATALOG_PIN_MISMATCH')
      return entry
    })
  }

  private assertScope(projectId: string): void {
    try {
      if (this.isProjectActive(projectId) === true) return
    } catch {
      // Unknown scope is not authority to read either source.
    }
    const error = new SkillCatalogError('SKILL_CATALOG_PROJECT_INACTIVE')
    emitGatewayEvent(
      'skill.library.failed',
      '技能目录项目范围被拒绝',
      { traceId: newTraceId(), spanId: newSpanId() },
      { status: 'failed', attributes: { phase: 'catalog-admission', code: error.code } }
    )
    throw error
  }

  private observe<T>(
    projectId: string,
    phase: string,
    read: () => T,
    partial?: (result: T) => SkillCatalogSourceError | undefined
  ): T {
    const context = { projectId, traceId: newTraceId(), spanId: newSpanId() }
    emitGatewayEvent('skill.library.started', '开始读取技能目录', context, {
      attributes: { phase }
    })
    try {
      const result = read()
      const code = partial?.(result)
      emitGatewayEvent('skill.library.completed', '技能目录读取结束', context, {
        status: 'success',
        attributes: { phase: code ? 'catalog-partial' : phase, ...(code ? { code } : {}) }
      })
      return result
    } catch (error) {
      const safe = readError(error)
      emitGatewayEvent('skill.library.failed', '技能目录读取失败', context, {
        status: 'failed',
        attributes: { phase, code: safe.code }
      })
      throw safe
    }
  }
}
