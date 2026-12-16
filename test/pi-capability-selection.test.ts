import { describe, expect, it } from 'vitest'
import {
  availableSkill,
  availableTool,
  checkSelection,
  emptyBinding,
  hasBindings,
  legacyChoices,
  previewSelection,
  readSelection,
  readableUploadError,
  sameGrant
} from '@renderer/capabilities/selection'
import { parseSkillUpload } from '@shared/skill-agent'
import type { PiCapabilityCatalog } from '@shared/pi-capabilities'

const hash = (letter: string): string => 'sha256:' + letter.repeat(64)
const pin = { id: 'prompt-a', version: 'v1', contentHash: hash('a') }
const tool = { serverId: 'studio', name: 'lookup', contentHash: hash('b') }
const source = '---\nname: 分镜检查\nversion: v1\n---\n检查镜头。'
const catalog = (): PiCapabilityCatalog => ({
  skills: [
    {
      ...pin,
      name: '分镜检查',
      description: '检查镜头',
      installed: true,
      enabled: true,
      trusted: false,
      resources: []
    }
  ],
  servers: [
    {
      serverId: tool.serverId,
      name: '素材检索',
      transport: 'http',
      endpoint: 'https://example.invalid',
      enabled: true,
      tools: [{ name: tool.name, description: '查找一条素材', contentHash: tool.contentHash }]
    }
  ],
  binding: { skills: [pin], tools: [tool] }
})
function upload(path: string, content = source): File {
  const file = new File([content], path.split('/').at(-1)!)
  Object.defineProperty(file, 'webkitRelativePath', { value: path })
  return file
}

describe('节点能力 · 不猜测授权与版本', () => {
  it('旧节点无配置时默认六步，不把新配置为空解释成授权', () => {
    expect(readSelection(undefined, undefined)).toEqual({
      legacy: { skills: [], maxSteps: 6 },
      binding: emptyBinding()
    })
    expect(hasBindings(emptyBinding())).toBe(false)
    expect(hasBindings({ ...emptyBinding(), autoInstall: true })).toBe(true)
  })
  it('无效配置不可被隐式丢弃；禁止保存重复和非引用字段', () => {
    expect(readSelection({ maxSteps: 13 }, undefined)).toBeNull()
    expect(readSelection(undefined, { skills: [pin, pin], tools: [] })).toBeNull()
    expect(readSelection(undefined, { skills: [], tools: [{ ...tool, token: 'mock' }] })).toBeNull()
    expect(
      readSelection(undefined, { skills: [{ ...pin, instructions: 'test' }], tools: [] })
    ).toBeNull()
    expect(readSelection(undefined, null)).toBeNull()
  })
  it('只接受相同服务器、工具名、版本和内容指纹，忽略顺序', () => {
    const c = catalog()
    const original = { skills: [pin, { ...pin, id: 'prompt-b' }], tools: [tool] }
    expect(sameGrant(original, { ...original, skills: original.skills.slice().reverse() })).toBe(
      true
    )
    expect(sameGrant(original, { ...original, autoInstall: true })).toBe(false)
    expect(availableSkill({ ...pin, version: 'v2' }, c)).toBe(false)
    expect(availableSkill({ ...pin, contentHash: hash('c') }, c)).toBe(false)
    expect(availableTool({ ...tool, serverId: 'different' }, c)).toBe(false)
    expect(availableTool({ ...tool, contentHash: hash('d') }, c)).toBe(false)
  })
  it('撤销／换版／失联后不把过期能力写回节点', () => {
    const c = catalog(),
      current = readSelection(undefined, c.binding)!
    expect(checkSelection(current)).toContain('无法核对授权')
    expect(checkSelection(current, c)).toBe('')
    c.servers[0].enabled = false
    expect(checkSelection(current, c)).toContain('停用')
    c.servers[0].enabled = true
    c.skills[0].installed = false
    c.skills[0].trusted = true
    expect(checkSelection(current, c)).toContain('停用')
    expect(checkSelection({ ...current, binding: emptyBinding() }, c)).toBe('')
  })
  it('兼容技能与新技能共用 8 项上限，不重复同一个 ID', () => {
    const skills = Array.from({ length: 8 }, (_, i) => ({
      ...parseSkillUpload('SKILL.md', source),
      id: 'demo-' + i
    }))
    const c = catalog()
    expect(checkSelection({ legacy: { skills, maxSteps: 6 }, binding: c.binding }, c)).toContain(
      '8 个技能'
    )
    expect(
      checkSelection(
        { legacy: { skills: [{ ...skills[0], id: pin.id }], maxSteps: 6 }, binding: c.binding },
        c
      )
    ).toContain('同一技能')
  })
  it('兼容库的同名版本不能覆盖既有节点内已锁定内容', () => {
    const existing = parseSkillUpload('SKILL.md', source)
    const changed = { ...existing, contentHash: hash('a'), instructions: 'new' }
    const builtin = { ...changed, id: 'content-organize' }
    expect(legacyChoices([builtin, changed], [existing])).toEqual([existing])
    expect(legacyChoices([builtin, changed], [])[0]).not.toHaveProperty('contentHash')
  })
})

describe('节点能力 · 导入前审查', () => {
  it('单文件同时提供兼容选项；目录只去掉最外一层并保留原始内容', async () => {
    const md = await previewSelection([upload('SKILL.md')], false)
    expect(md.content).toEqual(md.legacy)
    const dir = await previewSelection(
      [upload('story/SKILL.md'), upload('story/references/场景.txt', '场景 A')],
      true
    )
    expect(dir.source).toBe('story')
    expect(dir.content.resources).toEqual({ 'references/场景.txt': '场景 A' })
    expect(dir.legacy).toBeUndefined()
    expect(dir.entries[0].content).toBe(source)
    expect(dir.entries.map((e) => e.path)).toEqual(['SKILL.md', 'references/场景.txt'])
  })
  it('不接收混合目录、缺少入口、脚本或非法编码的包', async () => {
    const md = upload('story/SKILL.md')
    await expect(previewSelection([md, upload('other/a.md')], true)).rejects.toThrow('同一个目录')
    await expect(previewSelection([upload('story/chapter.md')], true)).rejects.toThrow('根部')
    await expect(previewSelection([md, upload('story/run.js', 'text')], true)).rejects.toThrow()
    await expect(
      previewSelection([new File([new Uint8Array([255])], 'SKILL.md')], false)
    ).rejects.toThrow()
  })
  it('在读取前拒绝空包、超过个数或超过 128 KiB 的包', async () => {
    const unreadable = {
      name: 'SKILL.md',
      size: 131073,
      arrayBuffer: () => {
        throw new Error('should not read')
      }
    } as unknown as File
    await expect(previewSelection([], true)).rejects.toThrow('33')
    await expect(previewSelection(Array(34).fill(unreadable), true)).rejects.toThrow('33')
    await expect(previewSelection([unreadable], false)).rejects.toThrow('128 KiB')
  })
  it('格式错误不直接展示可能包含原始文件内容的解析报错', () => {
    const secret = 'test-do-not-display'
    expect(readableUploadError(new SyntaxError(secret))).not.toContain(secret)
    expect(readableUploadError(new TypeError(secret))).not.toContain(secret)
    expect(readableUploadError(new Error('检查格式'))).toBe('检查格式')
  })
})
