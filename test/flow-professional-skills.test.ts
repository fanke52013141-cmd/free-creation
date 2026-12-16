import { afterEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { FlowSkillStore } from '../src/main/agent-flow/skill-store'
import {
  professionalContractHash,
  resolveProfessionalMethod
} from '../src/main/agent-flow/professional-skills'
import type { ProfessionalSkillRef } from '../src/shared/agent-flow/professional-contract'
import type { FixedSkill } from '../src/shared/agent-flow/runtime-contracts'

const dbs: Database.Database[] = []
afterEach(() => dbs.splice(0).forEach((db) => db.close()))

const tools = [{ id: 'node.execute', version: '1' }]
const fixture = () => {
  const db = new Database(':memory:')
  dbs.push(db)
  migrateDatabase(db)
  const store = new FlowSkillStore(db)
  const install = (id: string, version: string, instructions: string) =>
    store.import({
      schemaVersion: 1,
      id,
      version,
      instructions,
      name: '分镜规则',
      description: '只说明分镜判断方法',
      requiredTools: tools,
      resources: { 'reference.md': 'PRIVATE_REFERENCE_SENTINEL' }
    })
  return { store, install }
}
const reference = ({ id, version, contentHash }: FixedSkill): ProfessionalSkillRef => ({
  id,
  version,
  contentHash,
  load: 'required-core'
})
const output = {
  kind: 'text' as const,
  portId: 'out-text',
  minCount: 1,
  maxCount: 1
}
const contract = (skills: ProfessionalSkillRef[], instructions?: string) => ({
  profile: 'professional-v1',
  method: { ...(instructions ? { instructions } : {}), skills },
  outputs: [output]
})

describe('professional host required-core Skill pinning', () => {
  it('resolves only exact core text in declared order and never exposes resources', () => {
    const f = fixture()
    const first = f.install('shot-plan', '1', '先确定角色如何移动')
    f.install('shot-plan', '2', '将来版本没有被绑定')
    const second = f.install('axis-check', '1', '复查运动轴线')
    const required = [reference(first), reference(second)]
    const got = resolveProfessionalMethod(f.store, contract(required, '控制总时长'), tools)
    expect(got).toEqual({
      methodInstructions: '控制总时长\n\n先确定角色如何移动\n\n复查运动轴线',
      requiredSkills: required
    })
    expect(JSON.stringify(got)).not.toContain('PRIVATE_REFERENCE_SENTINEL')
    expect(JSON.stringify(got)).not.toContain('将来版本')
  })

  it('refuses missing version, disabled Skill, mismatched digest and absent tools with no fallback', () => {
    const f = fixture()
    const first = f.install('shot-plan', '1', '按动作规划镜头')
    f.install('shot-plan', '2', '新版本')
    expect(() =>
      resolveProfessionalMethod(f.store, contract([{ ...reference(first), version: '3' }]), tools)
    ).toThrow(/SKILL_MISSING/)
    expect(() =>
      resolveProfessionalMethod(
        f.store,
        contract([{ ...reference(first), contentHash: 'sha256:' + 'a'.repeat(64) }]),
        tools
      )
    ).toThrow(/PROFESSIONAL_SKILL_MISMATCH/)
    expect(() => resolveProfessionalMethod(f.store, contract([reference(first)]), [])).toThrow(
      /SKILL_TOOL_MISSING/
    )
    f.store.setEnabled(first.id, first.version, false)
    expect(() => resolveProfessionalMethod(f.store, contract([reference(first)]), tools)).toThrow(
      /SKILL_DISABLED/
    )
  })

  it('uses the UTF-8 envelope ceiling without truncating an oversized method or loading optional material', () => {
    const f = fixture()
    const blank = f.install('method-blank', '1', '  ')
    expect(() => resolveProfessionalMethod(f.store, contract([reference(blank)]), tools)).toThrow(
      /PROFESSIONAL_SKILL_CORE_EMPTY/
    )
    const tooLong = f.install('shot-plan', '1', '镜'.repeat(2731))
    expect(() => resolveProfessionalMethod(f.store, contract([reference(tooLong)]), tools)).toThrow(
      /PROFESSIONAL_METHOD_TOO_LARGE/
    )
    const exact = f.install('axis-check', '1', '镜'.repeat(2730) + 'ab')
    const got = resolveProfessionalMethod(f.store, contract([reference(exact)]), tools)
    expect(Buffer.byteLength(got.methodInstructions!, 'utf8')).toBe(8192)
    expect(
      resolveProfessionalMethod(f.store, { profile: 'professional-v1', outputs: [output] }, tools)
    ).toEqual({ requiredSkills: [] })
  })

  it('canonical contract hash binds exact method/quality policy, not object insertion order', () => {
    const f = fixture()
    const required = [reference(f.install('shot-plan', '1', '先打轴'))]
    const original = contract(required, '固定时长')
    expect(professionalContractHash(original)).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(professionalContractHash(original)).toBe(
      professionalContractHash({
        outputs: original.outputs,
        method: original.method,
        profile: original.profile
      })
    )
    expect(professionalContractHash({ ...original, approval: 'human' })).not.toBe(
      professionalContractHash(original)
    )
    expect(professionalContractHash(contract(required, '改成不限时'))).not.toBe(
      professionalContractHash(original)
    )
  })
})
