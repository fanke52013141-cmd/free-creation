import type { FixedSkill, SkillPackage } from '@shared/agent-flow/runtime-contracts'
import {
  parsePiSkill,
  PiCapabilityBindingSchema,
  type PiCapabilityBinding,
  type PiCapabilityCatalog,
  type PiCapabilityRequest,
  type PiCapabilityScope
} from '@shared/pi-capabilities'
import {
  BUILTIN_SKILL_IDS,
  parseSkillBundleUpload,
  parseSkillUpload,
  SKILL_AGENT_TOOLS,
  SkillAgentConfigSchema,
  type SkillAgentConfig
} from '@shared/skill-agent'

type WithoutScope<T> = T extends PiCapabilityRequest ? Omit<T, keyof PiCapabilityScope> : never
export type CapabilityAction = WithoutScope<PiCapabilityRequest>
export type SkillFile = { path: string; content: string }
export type SkillPin = PiCapabilityBinding['skills'][number]
export type ToolPin = PiCapabilityBinding['tools'][number]
export interface Selection {
  legacy: SkillAgentConfig
  binding: PiCapabilityBinding
}

export function emptyBinding(): PiCapabilityBinding {
  return { skills: [], tools: [] }
}
export function hasBindings(v: PiCapabilityBinding): boolean {
  return !!(v.skills.length || v.tools.length || v.autoInstall)
}
export function readSelection(agent: unknown, pins: unknown): Selection | null {
  const legacy = SkillAgentConfigSchema.safeParse(agent === undefined ? {} : agent)
  const pi = PiCapabilityBindingSchema.safeParse(pins === undefined ? emptyBinding() : pins)
  return legacy.success && pi.success ? { legacy: legacy.data, binding: pi.data } : null
}

/** Compare immutable hashes, not display names. */
export function sameGrant(a: PiCapabilityBinding, b: PiCapabilityBinding): boolean {
  return (
    !!a.autoInstall === !!b.autoInstall &&
    a.skills.length === b.skills.length &&
    a.tools.length === b.tools.length &&
    a.skills.every((s) => b.skills.some((item) => sameSkill(item, s))) &&
    a.tools.every((t) => b.tools.some((item) => sameTool(item, t)))
  )
}
export function sameSkill(a: SkillPin, b: SkillPin): boolean {
  return a.id === b.id && a.version === b.version && a.contentHash === b.contentHash
}
export function sameTool(a: ToolPin, b: ToolPin): boolean {
  return a.serverId === b.serverId && a.name === b.name && a.contentHash === b.contentHash
}
export function availableTool(ref: ToolPin, catalog: PiCapabilityCatalog): boolean {
  return catalog.servers.some(
    (s) =>
      s.enabled &&
      s.serverId === ref.serverId &&
      s.tools.some((t) => t.name === ref.name && t.contentHash === ref.contentHash)
  )
}
export function availableSkill(ref: SkillPin, catalog: PiCapabilityCatalog): boolean {
  return catalog.skills.some((s) => s.installed && s.enabled && sameSkill(s, ref))
}
export function supportsLegacy(skill: SkillPackage): boolean {
  return skill.requiredTools.every((dep) =>
    SKILL_AGENT_TOOLS.some((t) => t.id === dep.id && t.version === dep.version)
  )
}

/** Existing nodes retain their exact inline content until explicitly changed. */
export function legacyChoices(list: FixedSkill[], selected: SkillPackage[]): SkillPackage[] {
  const choices = [...selected]
  for (const item of list) {
    if (
      BUILTIN_SKILL_IDS.has(item.id) ||
      choices.some((s) => s.id === item.id && s.version === item.version)
    )
      continue
    const {
      schemaVersion,
      id,
      version,
      name,
      description,
      instructions,
      requiredTools,
      resources
    } = item
    choices.push({
      schemaVersion,
      id,
      version,
      name,
      description,
      instructions,
      requiredTools,
      resources
    })
  }
  return choices
}
export function checkSelection(value: Selection, catalog?: PiCapabilityCatalog): string {
  const { legacy, binding } = value
  if (!SkillAgentConfigSchema.safeParse(legacy).success)
    return '请检查执行步数或技能大小，兼容技能合计不能超过 256 KiB。'
  if (!legacy.skills.every(supportsLegacy)) return '请先取消缺少依赖的兼容技能。'
  const ids = [...legacy.skills, ...binding.skills].map((s) => s.id)
  if (ids.length > 8 || new Set(ids).size !== ids.length)
    return '最多选择 8 个技能，同一技能只能选择一个版本。'
  if (!PiCapabilityBindingSchema.safeParse(binding).success)
    return '最多选择 16 个工具，不能重复授权。'
  if (!hasBindings(binding)) return ''
  if (!catalog) return '无法核对授权，请重新加载能力中心。'
  if (
    !binding.skills.every((s) => availableSkill(s, catalog)) ||
    !binding.tools.every((t) => availableTool(t, catalog))
  )
    return '已选能力中有版本变更、停用或已移除的项目，请先取消这些选择。'
  return ''
}
export interface SkillPreview {
  entries: SkillFile[]
  source: string
  bytes: number
  content: SkillPackage
  legacy?: SkillPackage
}

/** Bound the entire batch before reading any bytes. The host revalidates before storing. */
export async function previewSelection(files: File[], directory: boolean): Promise<SkillPreview> {
  if (!files.length || files.length > 33) throw new Error('请选择最多 33 个文件。')
  const bytes = files.reduce((sum, file) => sum + file.size, 0)
  if (bytes > 131072) throw new Error('技能包总大小不能超过 128 KiB。')
  const root = directory ? files[0].webkitRelativePath.split('/')[0] : ''
  if (directory && (!root || files.some((file) => !file.webkitRelativePath.startsWith(root + '/'))))
    throw new Error('技能文件必须来自同一个目录。')
  if (!directory && files.length !== 1) throw new Error('请选择一个文件。')
  const entries = await Promise.all(
    files.map(async (file): Promise<SkillFile> => ({
      path: directory ? file.webkitRelativePath.slice(root.length + 1) : file.name,
      content: new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
    }))
  )
  if (directory && !entries.some((entry) => entry.path === 'SKILL.md'))
    throw new Error('所选目录根部需要有 SKILL.md。')
  const content = parsePiSkill(entries)
  let legacy: SkillPackage | undefined
  try {
    legacy = directory
      ? parseSkillBundleUpload(entries)
      : parseSkillUpload(entries[0].path, entries[0].content)
  } catch {
    // Nested resources are deliberately not converted into legacy inline packages.
  }
  return { entries, source: root || files[0].name, bytes, content, legacy }
}
export function readableUploadError(error: unknown): string {
  if (error instanceof Error && error.constructor === Error) return error.message
  return '技能格式无效，请检查文件结构、文本编码和元数据。'
}
