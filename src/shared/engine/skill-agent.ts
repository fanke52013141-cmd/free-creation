import { z } from 'zod'
import { skillAgentConfig, SkillAgentConfigSchema } from '../skill-agent'
import { PiCapabilityBindingSchema, type PiCapabilityBinding } from '../pi-capabilities'

const common = {
  nodeId: z.string().min(1).max(256),
  agent: SkillAgentConfigSchema,
  piCapabilities: PiCapabilityBindingSchema.optional()
}

function validSelection(config: {
  agent: ReturnType<typeof skillAgentConfig>
  piCapabilities?: PiCapabilityBinding
}): boolean {
  const pinned = config.piCapabilities?.skills ?? []
  const ids = [...config.agent.skills, ...pinned].map((skill) => skill.id)
  return ids.length <= 8 && ids.length === new Set(ids).size
}

/** The renderer requests a policy, never a provider credential or executable tool. */
export const NodeAgentRequestSchema = z
  .discriminatedUnion('kind', [
    z
      .object({
        ...common,
        kind: z.literal('chat'),
        sessionId: z.string().min(1).max(256)
      })
      .strict(),
    z
      .object({
        ...common,
        kind: z.literal('ai-process'),
        mode: z.enum(['text', 'markdown', 'json']),
        jsonSchema: z
          .object({ id: z.string().min(1).max(256), version: z.number().int().positive() })
          .strict()
          .optional()
      })
      .strict()
  ])
  .refine(validSelection, '技能绑定合计最多 8 项，且不能重复')
export type NodeAgentRequest = z.infer<typeof NodeAgentRequestSchema>

export function nodeAgentSettings(config: { agent?: unknown; piCapabilities?: unknown }): {
  agent: ReturnType<typeof skillAgentConfig>
  piCapabilities?: PiCapabilityBinding
} {
  const agent = skillAgentConfig(config.agent)
  if (config.piCapabilities === undefined) return { agent }
  const binding = PiCapabilityBindingSchema.parse(config.piCapabilities)
  if (!binding.skills.length && !binding.tools.length && !binding.autoInstall) return { agent }
  if (!validSelection({ agent, piCapabilities: binding }))
    throw new Error('技能绑定合计最多 8 项，且不能重复')
  return { agent, piCapabilities: binding }
}
