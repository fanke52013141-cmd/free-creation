import { createHash } from 'node:crypto'
import {
  ProfessionalStageContractSchema,
  type ProfessionalSkillRef,
  type ProfessionalStageContract
} from '../../shared/agent-flow/professional-contract'
import { AgentRuntimeError } from '../../shared/agent-flow/runtime-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { sameSkillCatalogPin } from '../../shared/skill-catalog'
import type { FlowSkillStore } from './skill-store'
import type { FlowGraph } from '../../shared/agent-flow/flow-graph'

export const PROFESSIONAL_METHOD_MAX_BYTES = 8_192

function validatedContract(contract: unknown): ProfessionalStageContract {
  const parsed = ProfessionalStageContractSchema.safeParse(contract)
  if (!parsed.success) throw new AgentRuntimeError('PROFESSIONAL_CONTRACT_INVALID', 'professional')
  return parsed.data
}

/** Use an exact canonical snapshot; never include raw instructions in a delivery receipt. */
export function professionalContractHash(contract: unknown): string {
  return `sha256:${createHash('sha256')
    .update(canonicalFlowJson(validatedContract(contract)))
    .digest('hex')}`
}

export interface ResolvedProfessionalMethod {
  methodInstructions?: string
  requiredSkills: ProfessionalSkillRef[]
}

/**
 * Host-only before dispatch. FlowSkillStore verifies installation, enablement, package
 * digest and required tools. No skill grants tools or causes resources to be disclosed.
 */
export function resolveProfessionalMethod(
  store: Pick<FlowSkillStore, 'bind'>,
  contract: unknown,
  existingToolScope: Array<{ id: string; version: string }>
): ResolvedProfessionalMethod {
  const { method } = validatedContract(contract)
  const requiredSkills = method?.skills ?? []
  const fixed = requiredSkills.length
    ? store.bind(
        requiredSkills.map(({ id, version }) => ({ id, version })),
        existingToolScope
      )
    : []
  if (
    fixed.length !== requiredSkills.length ||
    requiredSkills.some(({ id, version, contentHash }, index) => {
      // Flow packages and the Pi catalog can have the same human-readable ID.
      // The Flow store already verified content, availability and required tools.
      const skill = fixed[index]
      return !sameSkillCatalogPin(
        { source: 'flow', id, version, contentHash },
        {
          source: 'flow',
          id: skill.id,
          version: skill.version,
          contentHash: skill.contentHash
        }
      )
    })
  )
    throw new AgentRuntimeError('PROFESSIONAL_SKILL_MISMATCH', 'professional-skill')
  if (fixed.some((skill) => !skill.instructions.trim()))
    throw new AgentRuntimeError('PROFESSIONAL_SKILL_CORE_EMPTY', 'professional-skill')
  const methodInstructions = [method?.instructions, ...fixed.map((skill) => skill.instructions)]
    .filter((text): text is string => Boolean(text))
    .join('\n\n')
  if (Buffer.byteLength(methodInstructions, 'utf8') > PROFESSIONAL_METHOD_MAX_BYTES)
    throw new AgentRuntimeError('PROFESSIONAL_METHOD_TOO_LARGE', 'professional-skill')
  return { ...(methodInstructions ? { methodInstructions } : {}), requiredSkills }
}

export function mergeProfessionalMethodInstructions(base?: string, pi?: string): string | undefined {
  const combined = [base, pi].filter(Boolean).join('\n\n')
  if (Buffer.byteLength(combined, 'utf8') > PROFESSIONAL_METHOD_MAX_BYTES)
    throw new AgentRuntimeError('PROFESSIONAL_METHOD_TOO_LARGE', 'professional-skill')
  return combined || undefined
}

/** Resolve each opted-in method against the exact installed package under the saved tool scope. */
export function assertProfessionalGraphSkills(
  store: Pick<FlowSkillStore, 'bind'>,
  graph: FlowGraph
): void {
  for (const node of graph.nodes) {
    if (!node.professional?.method) continue
    resolveProfessionalMethod(
      store,
      node.professional,
      node.tools ?? [{ id: 'node.execute', version: '1' }]
    )
  }
}
