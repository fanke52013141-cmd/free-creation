import { z } from 'zod'
import { validateNodeSchema } from '../node-schemas'
import type { FlowAssetVersion } from './assets'
import { AgentFlowAssetRefSchema } from './node-contracts'
import {
  isProfessionalStoryboardSchema,
  professionalSchemaRegistered,
  ProfessionalApprovalKindSchema,
  ProfessionalHashSchema,
  ProfessionalIdSchema,
  ProfessionalOutputPortSchema,
  ProfessionalStageContractSchema
} from './professional-contract'
import { canonicalFlowJson } from './semantic-revision'

import { ProfessionalStoryboardSchema, UPPER_SHOT_DURATION_MS } from './professional-storyboard'

export { ProfessionalStoryboardSchema } from './professional-storyboard'

/** Only this projection from the accepted brief/reference registry goes into its validator. */
export const ProfessionalStoryboardFactsSchema = z
  .object({
    targetDurationMs: z.number().int().min(1).max(UPPER_SHOT_DURATION_MS),
    allowedSceneIds: z.array(ProfessionalIdSchema).min(1).max(128),
    allowedAssetIds: z.array(ProfessionalIdSchema).max(128)
  })
  .strict()
export type ProfessionalStoryboardFacts = z.infer<typeof ProfessionalStoryboardFactsSchema>

export const ProfessionalDeliverySubjectSchema = z
  .object({
    /** Declared stage port, resolved by the host. The immutable source may be a tool target. */
    portId: ProfessionalOutputPortSchema,
    ref: AgentFlowAssetRefSchema,
    digest: z.string().regex(/^[a-f0-9]{64}$/)
  })
  .strict()
export type ProfessionalDeliverySubject = z.infer<typeof ProfessionalDeliverySubjectSchema>

export interface ProfessionalFixedCandidate {
  portId: string
  /** Loaded from the authoritative project's fixed assets, never accepted from a UI/Agent. */
  asset: FlowAssetVersion
}

type ProfessionalIssueCode =
  | 'PROFESSIONAL_CONTRACT_INVALID'
  | 'PROFESSIONAL_SCHEMA_UNKNOWN'
  | 'PROFESSIONAL_OUTPUT_UNKNOWN_PORT'
  | 'PROFESSIONAL_OUTPUT_COUNT'
  | 'PROFESSIONAL_ASSET_UNVERIFIED'
  | 'PROFESSIONAL_OUTPUT_TYPE'
  | 'PROFESSIONAL_OUTPUT_EMPTY'
  | 'PROFESSIONAL_SCHEMA_MISMATCH'
  | 'PROFESSIONAL_RULE_INPUT_MISSING'
  | 'STORYBOARD_DUPLICATE_ID'
  | 'STORYBOARD_UNDECLARED_REFERENCE'
  | 'STORYBOARD_DURATION_MISMATCH'
  | 'STORYBOARD_GRID_MISMATCH'
interface ProfessionalIssue {
  code: ProfessionalIssueCode
  portId?: string
  path?: string
}
export type ProfessionalOutputCheck =
  { ok: true; subjects: ProfessionalDeliverySubject[] } | { ok: false; issues: ProfessionalIssue[] }

export { professionalSchemaRegistered } from './professional-contract'

function storyboardIssues(
  value: z.infer<typeof ProfessionalStoryboardSchema>,
  facts: ProfessionalStoryboardFacts,
  issue: (code: ProfessionalIssueCode, path?: string) => void
): void {
  const ids = value.shots.map((shot) => shot.id)
  const boards = value.boards.map((board) => board.id)
  if (new Set(ids).size !== ids.length) issue('STORYBOARD_DUPLICATE_ID', 'shots')
  if (new Set(boards).size !== boards.length) issue('STORYBOARD_DUPLICATE_ID', 'boards')
  const scenes = new Set(facts.allowedSceneIds)
  const assets = new Set(facts.allowedAssetIds)
  value.shots.forEach((shot, index) => {
    if (!scenes.has(shot.sceneId) || shot.assetIds.some((id) => !assets.has(id)))
      issue('STORYBOARD_UNDECLARED_REFERENCE', `shots.${index}`)
    if (new Set(shot.assetIds).size !== shot.assetIds.length)
      issue('STORYBOARD_DUPLICATE_ID', `shots.${index}.assetIds`)
  })
  if (value.shots.reduce((sum, shot) => sum + shot.durationMs, 0) !== facts.targetDurationMs)
    issue('STORYBOARD_DURATION_MISMATCH', 'shots')
  const expected = Math.ceil(ids.length / 4)
  if (
    value.boards.length !== expected ||
    value.boards
      .flatMap((board) => board.slots)
      .some((shot, index) => shot !== (ids[index] ?? null))
  )
    issue('STORYBOARD_GRID_MISMATCH', 'boards')
}

/** Deterministic acceptance of exact resolved values, independent from subjective review. */
export function validateProfessionalOutputs(input: {
  projectId: string
  contract: unknown
  candidates: readonly ProfessionalFixedCandidate[]
  storyboardFacts?: ProfessionalStoryboardFacts
}): ProfessionalOutputCheck {
  const parsed = ProfessionalStageContractSchema.safeParse(input.contract)
  if (!parsed.success) return { ok: false, issues: [{ code: 'PROFESSIONAL_CONTRACT_INVALID' }] }
  const { outputs } = parsed.data
  const issues: ProfessionalIssue[] = []
  const add = (code: ProfessionalIssueCode, portId?: string, path?: string): void => {
    if (issues.length < 128)
      issues.push({ code, ...(portId ? { portId } : {}), ...(path ? { path } : {}) })
  }
  if (input.candidates.length > 128)
    return { ok: false, issues: [{ code: 'PROFESSIONAL_OUTPUT_COUNT' }] }
  const byPort = new Map(outputs.map((output) => [output.portId, output]))
  const counts = new Map<string, number>()
  const seen = new Set<string>()
  const subjects: ProfessionalDeliverySubject[] = []
  for (const output of outputs) {
    if (output.schemaRef && !professionalSchemaRegistered(output.schemaRef))
      add('PROFESSIONAL_SCHEMA_UNKNOWN', output.portId)
  }
  for (const { portId, asset } of input.candidates) {
    const output = byPort.get(portId)
    if (!output) {
      // Rejected port labels supplied by upstream are not echoed back.
      add('PROFESSIONAL_OUTPUT_UNKNOWN_PORT')
      continue
    }
    counts.set(portId, (counts.get(portId) ?? 0) + 1)
    const subject = ProfessionalDeliverySubjectSchema.safeParse({
      portId,
      ref: asset.ref,
      digest: asset.digest
    })
    if (!subject.success || asset.projectId !== input.projectId) {
      add('PROFESSIONAL_ASSET_UNVERIFIED', portId)
      continue
    }
    const key = canonicalFlowJson([portId, subject.data.ref])
    if (seen.has(key)) {
      add('PROFESSIONAL_ASSET_UNVERIFIED', portId)
      continue
    }
    seen.add(key)
    const value = asset.value
    if (value.kind !== output.kind) {
      add('PROFESSIONAL_OUTPUT_TYPE', portId)
      continue
    }
    if ((value.kind === 'text' || value.kind === 'markdown') && !value.text.trim())
      add('PROFESSIONAL_OUTPUT_EMPTY', portId)
    if (value.kind === 'json' && output.schemaRef) {
      if (isProfessionalStoryboardSchema(output.schemaRef)) {
        const payload = ProfessionalStoryboardSchema.safeParse(value.data)
        const facts = ProfessionalStoryboardFactsSchema.safeParse(input.storyboardFacts)
        if (!payload.success) {
          for (const error of payload.error.issues)
            add('PROFESSIONAL_SCHEMA_MISMATCH', portId, error.path.join('.'))
        }
        if (!facts.success) add('PROFESSIONAL_RULE_INPUT_MISSING', portId)
        if (payload.success && facts.success)
          storyboardIssues(payload.data, facts.data, (code, path) => add(code, portId, path))
      } else if (
        professionalSchemaRegistered(output.schemaRef) &&
        !validateNodeSchema(output.schemaRef, value.data).ok
      ) {
        add('PROFESSIONAL_SCHEMA_MISMATCH', portId)
      }
    }
    subjects.push(subject.data)
  }
  for (const { portId, minCount, maxCount } of outputs) {
    const count = counts.get(portId) ?? 0
    if (count < minCount || count > maxCount) add('PROFESSIONAL_OUTPUT_COUNT', portId)
  }
  return issues.length ? { ok: false, issues } : { ok: true, subjects }
}

export const ProfessionalDeliveryBindingSchema = z
  .object({
    projectId: ProfessionalIdSchema,
    runId: ProfessionalIdSchema,
    stageNodeId: ProfessionalIdSchema,
    taskId: ProfessionalIdSchema,
    definitionHash: ProfessionalHashSchema,
    contractHash: ProfessionalHashSchema,
    subjects: z.array(ProfessionalDeliverySubjectSchema).min(1).max(128)
  })
  .strict()
export type ProfessionalDeliveryBinding = z.infer<typeof ProfessionalDeliveryBindingSchema>

export const ProfessionalStoredApprovalEvidenceSchema = z
  .object({
    kind: ProfessionalApprovalKindSchema,
    evidenceId: ProfessionalIdSchema,
    decision: z.enum(['passed', 'rejected']),
    binding: ProfessionalDeliveryBindingSchema
  })
  .strict()
export type ProfessionalStoredApprovalEvidence = z.infer<
  typeof ProfessionalStoredApprovalEvidenceSchema
>

export type ProfessionalApprovalState =
  | { state: 'not-required' | 'approved'; canRelease: true }
  | { state: 'pending' | 'stale' | 'rejected'; canRelease: false }

/**
 * Call only after structural validation. The trusted host must load evidence from the
 * expected persisted human gate/review, never derive it from a model or external Boolean.
 */
export function checkProfessionalApproval(input: {
  required: z.infer<typeof ProfessionalApprovalKindSchema> | undefined
  binding: ProfessionalDeliveryBinding
  trustedEvidence?: ProfessionalStoredApprovalEvidence
}): ProfessionalApprovalState {
  if (!input.required) return { state: 'not-required', canRelease: true }
  if (!input.trustedEvidence) return { state: 'pending', canRelease: false }
  const binding = ProfessionalDeliveryBindingSchema.safeParse(input.binding)
  const evidence = ProfessionalStoredApprovalEvidenceSchema.safeParse(input.trustedEvidence)
  if (
    !binding.success ||
    !evidence.success ||
    input.required !== evidence.data.kind ||
    canonicalFlowJson(binding.data) !== canonicalFlowJson(evidence.data.binding)
  )
    return { state: 'stale', canRelease: false }
  return evidence.data.decision === 'passed'
    ? { state: 'approved', canRelease: true }
    : { state: 'rejected', canRelease: false }
}
