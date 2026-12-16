import { z } from 'zod'
import { parseSkillUpload } from './skill-agent'
import type { SkillPackage } from './agent-flow/runtime-contracts'

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_.:-]+$/)
const hash = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const namedVersion = { id, version: id }
const skillRef = z.object({ ...namedVersion, contentHash: hash }).strict()
const toolRef = z.object({ serverId: id, name: id, contentHash: hash }).strict()

/** References only. Project files never contain the local capability grant or credentials. */
export const PiCapabilityBindingSchema = z
  .object({
    skills: z.array(skillRef).max(8),
    tools: z.array(toolRef).max(16),
    autoInstall: z.boolean().optional()
  })
  .strict()
  .superRefine((binding, ctx) => {
    if (
      new Set(binding.skills.map((s) => s.id)).size !== binding.skills.length ||
      new Set(binding.tools.map((t) => JSON.stringify([t.serverId, t.name]))).size !==
        binding.tools.length
    )
      ctx.addIssue({ code: 'custom', message: '重复的技能或工具' })
  })
export type PiCapabilityBinding = z.infer<typeof PiCapabilityBindingSchema>
const scope = { projectId: id, nodeId: id, kind: z.enum(['chat', 'ai-process']) }
export const PiCapabilityScopeSchema = z.object(scope).strict()
export type PiCapabilityScope = z.infer<typeof PiCapabilityScopeSchema>
const entry = z
  .object({ path: z.string().min(1).max(300), content: z.string().max(131072) })
  .strict()
const entries = z.array(entry).min(1).max(33)
const name = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((value) => [...value].every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127))
const addServer = z
  .object({ ...scope, action: z.literal('add-server'), name, url: z.string().min(1).max(2048) })
  .strict()
const mutations = [
  z
    .object({
      ...scope,
      action: z.literal('install-skill'),
      entries,
      trusted: z.boolean().optional()
    })
    .strict(),
  z.object({ ...scope, action: z.literal('install-approved'), ...namedVersion }).strict(),
  z
    .object({ ...scope, action: z.literal('enable-skill'), ...namedVersion, enabled: z.boolean() })
    .strict(),
  z.object({ ...scope, action: z.literal('remove-skill'), ...namedVersion }).strict(),
  z.object({ ...scope, action: z.literal('add-local-server'), name }).strict(),
  z.object({ ...scope, action: z.literal('test-server'), serverId: id }).strict(),
  z
    .object({ ...scope, action: z.literal('enable-server'), serverId: id, enabled: z.boolean() })
    .strict(),
  z.object({ ...scope, action: z.literal('remove-server'), serverId: id }).strict(),
  z.object({ ...scope, action: z.literal('grant'), binding: PiCapabilityBindingSchema }).strict(),
  z.object({ ...scope, action: z.literal('revoke') }).strict()
] as const
// No raw authorisation material in CLI/MCP arguments or their idempotency receipts.
export const PiExternalMutationSchema = z.discriminatedUnion('action', [...mutations, addServer])
export const PiCapabilityRequestSchema = z.discriminatedUnion('action', [
  z.object({ ...scope, action: z.literal('list') }).strict(),
  ...mutations,
  addServer.extend({
    token: z
      .string()
      .max(4096)
      .regex(/^[\x21-\x7e]*$/)
      .optional()
  })
])
export type PiCapabilityRequest = z.infer<typeof PiCapabilityRequestSchema>
export interface PiCapabilityCatalog {
  skills: Array<{
    id: string
    version: string
    contentHash: string
    name: string
    description: string
    enabled: boolean
    trusted: boolean
    installed: boolean
    resources: string[]
  }>
  servers: Array<{
    serverId: string
    name: string
    transport: 'http' | 'stdio'
    endpoint: string
    enabled: boolean
    tools: Array<{ name: string; description: string; contentHash: string }>
  }>
  binding: PiCapabilityBinding
}

/**
 * An intentionally small, inert frontmatter subset: common text annotations,
 * literal/folded descriptions and a single metadata map. No YAML evaluation,
 * anchors, shell hooks, executable dependencies or ambient tool declarations.
 */
function contentSkill(path: string, content: string): { skill: SkillPackage; versioned: boolean } {
  const source = content.replace(/^\uFEFF/, '').trim()
  if (!/\.md$/i.test(path) || !/^---\r?\n/.test(source))
    return { skill: parseSkillUpload(path, content), versioned: /\.json$/i.test(path) }
  const header = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!header) throw new Error('SKILL.md 元数据未闭合')
  const lines = header[1].split(/\r?\n/)
  const fields = new Map<string, string>()
  const add = (key: string, value: string): void => {
    if (fields.has(key) || !value.trim()) throw new Error('SKILL.md 元数据重复或缺少值')
    fields.set(key, value.trim())
  }
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim() || lines[i].trim().startsWith('#')) continue
    const field = lines[i].match(/^([\w-]+):\s*(.*?)\s*$/)
    if (!field) throw new Error('SKILL.md 元数据格式不正确')
    const [, key, value] = field
    if (key === 'metadata' && !value) {
      add(key, 'map')
      while (i + 1 < lines.length && /^[ \t]/.test(lines[i + 1])) {
        const nested = lines[++i].match(/^[ \t]+([\w-]+):\s*(.+?)\s*$/)
        if (!nested || !['version', 'author', 'category', 'license'].includes(nested[1]))
          throw new Error('metadata 只接受 version、author、category、license')
        add(nested[1] === 'version' ? 'version' : 'metadata.' + nested[1], nested[2])
      }
    } else if (key === 'description' && /^[>|][+-]?$/.test(value)) {
      const parts: string[] = []
      while (i + 1 < lines.length && (!lines[i + 1].trim() || /^[ \t]/.test(lines[i + 1])))
        parts.push(lines[++i].trim())
      add(key, parts.join(' '))
    } else if (['name', 'description', 'version', 'license', 'compatibility'].includes(key)) {
      if (/^[>|]/.test(value)) throw new Error('只有 description 可使用块文本')
      add(key, value)
    } else throw new Error('不支持该元数据字段；请移除工具或脚本声明后重试')
  }
  const accepted = ['name', 'description', 'version']
    .filter((key) => fields.has(key))
    .map((key) => key + ': ' + fields.get(key))
  const body = source.slice(header[0].length)
  const normalized = (accepted.length ? '---\n' + accepted.join('\n') + '\n---\n' : '') + body
  return { skill: parseSkillUpload(path, normalized), versioned: fields.has('version') }
}

/** Only inert UTF-8 text. No path here is ever opened on the host. */
export function parsePiSkill(source: Array<{ path: string; content: string }>): SkillPackage {
  const checked = entries.safeParse(source)
  if (!checked.success) throw new Error('请选择 SKILL.md 与最多 32 个文本参考文件')
  const files = checked.data
  const paths = new Set<string>()
  let bytes = 0
  for (const file of files) {
    const parts = file.path.split('/')
    if (
      !file.path ||
      file.path !== file.path.normalize('NFC') ||
      parts.length > 6 ||
      parts.some(
        (part) => !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,95}$/u.test(part) || /[. ]$/.test(part)
      ) ||
      (parts.length > 1 && !['references', 'assets'].includes(parts[0])) ||
      !/\.(md|json|txt|csv)$/i.test(file.path) ||
      paths.has(file.path.toLowerCase())
    )
      throw new Error('文件路径、类型或重复项无效；仅支持根目录、references/ 与 assets/ 的文本资源')
    paths.add(file.path.toLowerCase())
    bytes += new TextEncoder().encode(file.content).byteLength
    if (bytes > 131072 || file.content.includes('\u0000'))
      throw new Error('技能必须为总计不超过 128 KiB 的文本内容')
  }
  const root =
    files.find((file) => file.path === 'SKILL.md') ??
    (files.length === 1 && !files[0].path.includes('/') ? files[0] : undefined)
  if (!root || !/\.(md|json)$/i.test(root.path)) throw new Error('目录根部必须包含 SKILL.md')
  const { skill, versioned } = contentSkill(root.path, root.content)
  if (
    !skill.instructions.trim() ||
    skill.requiredTools.some((tool) => tool.id !== 'skill.read-resource' || tool.version !== '1')
  )
    throw new Error('仅接受有正文的内容技能，不允许脚本或未授权的工具依赖')
  const resources = { ...skill.resources }
  for (const file of files) {
    if (file === root) continue
    if (file.content.length > 32768) throw new Error('单个参考资源不能超过 32768 字符')
    resources[file.path] = file.content
  }
  if (skill.requiredTools.length && !Object.keys(resources).length)
    throw new Error('声明资源读取工具时，至少需要一个文本参考文件')
  // Pin the whole package even when only a reference changes. The host verifies SHA-256.
  if (!versioned && files.length > 1) {
    let fingerprint = 2166136261
    const canonical = JSON.stringify(files.map(({ path, content }) => [path, content]).sort())
    for (const byte of new TextEncoder().encode(canonical))
      fingerprint = Math.imul(fingerprint ^ byte, 16777619)
    skill.version = 'bundle-' + (fingerprint >>> 0).toString(16)
  }
  return { ...skill, resources }
}
