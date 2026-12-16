import { describe, expect, it } from 'vitest'
import type { FlowAssetVersion } from '../src/shared/agent-flow/assets'
import { validateNodeSchema } from '../src/shared/node-schemas'
import {
  PROFESSIONAL_STORYBOARD_RULE,
  PROFESSIONAL_STORYBOARD_SCHEMA,
  ProfessionalStageContractSchema,
  type ProfessionalStageContract
} from '../src/shared/agent-flow/professional-contract'
import {
  checkProfessionalApproval,
  professionalSchemaRegistered,
  validateProfessionalOutputs,
  type ProfessionalDeliveryBinding,
  type ProfessionalStoredApprovalEvidence,
  type ProfessionalStoryboardFacts
} from '../src/shared/agent-flow/professional-validation'

const PROJECT = 'closed-creative'
const SHOT_PORT = 'out-json'
const brief: ProfessionalStoryboardFacts = {
  targetDurationMs: 10_000,
  allowedSceneIds: ['zoo'],
  allowedAssetIds: ['capybara', 'pelican', 'orange-star']
}
const storyboard = () => ({
  shots: Array.from({ length: 5 }, (_, index) => ({
    id: `shot-${index + 1}`,
    action: index === 4 ? '水豚给鹈鹕贴上橙星' : '水豚照常给纸箱贴标',
    sceneId: 'zoo',
    durationMs: 2000,
    assetIds: index === 4 ? ['capybara', 'pelican', 'orange-star'] : ['capybara']
  })),
  boards: [
    {
      id: 'board-1',
      layout: '2x2',
      orientation: 'landscape',
      slots: ['shot-1', 'shot-2', 'shot-3', 'shot-4']
    },
    { id: 'board-2', layout: '2x2', orientation: 'landscape', slots: ['shot-5', null, null, null] }
  ]
})
const contract: ProfessionalStageContract = ProfessionalStageContractSchema.parse({
  profile: 'professional-v1',
  outputs: [
    {
      portId: SHOT_PORT,
      kind: 'json',
      minCount: 1,
      maxCount: 1,
      schemaRef: PROFESSIONAL_STORYBOARD_SCHEMA,
      ruleRefs: [PROFESSIONAL_STORYBOARD_RULE]
    }
  ],
  approval: 'human'
})
const hash = (c: string) => 'sha256:' + c.repeat(64)
const asset = (
  value: FlowAssetVersion['value'],
  override?: Partial<FlowAssetVersion>
): FlowAssetVersion => ({
  projectId: PROJECT,
  ordinal: 1,
  graphVersion: 1,
  createdAt: 1,
  digest: 'c'.repeat(64),
  ref: {
    assetId: 'asset-shot-set',
    versionId: 'shot-set-v1',
    sourceNodeId: 'tool-ai-process',
    sourcePortId: 'out-json'
  },
  value,
  ...override
})
const check = (data: unknown, storyboardFacts: ProfessionalStoryboardFacts | null = brief) =>
  validateProfessionalOutputs({
    projectId: PROJECT,
    contract,
    candidates: [{ portId: SHOT_PORT, asset: asset({ kind: 'json', data }) }],
    ...(storyboardFacts ? { storyboardFacts } : {})
  })
const codes = (result: ReturnType<typeof validateProfessionalOutputs>) =>
  result.ok ? [] : result.issues.map(({ code }) => code)

describe('professional-v1 contracts without altering historical flows', () => {
  it('fails closed on unknown opt-in profile, duplicate ports, no required output, and mismatched rule', () => {
    expect(
      ProfessionalStageContractSchema.safeParse({ ...contract, profile: 'legacy' }).success
    ).toBe(false)
    expect(
      ProfessionalStageContractSchema.safeParse({
        ...contract,
        outputs: [contract.outputs[0], contract.outputs[0]]
      }).success
    ).toBe(false)
    expect(
      ProfessionalStageContractSchema.safeParse({
        ...contract,
        outputs: [{ ...contract.outputs[0], minCount: 0 }]
      }).success
    ).toBe(false)
    expect(
      ProfessionalStageContractSchema.safeParse({
        ...contract,
        outputs: [{ ...contract.outputs[0], ruleRefs: undefined }]
      }).success
    ).toBe(false)
    expect(
      ProfessionalStageContractSchema.safeParse({
        ...contract,
        outputs: [{ ...contract.outputs[0], ruleRefs: [{ id: 'code.run', version: 1 }] }]
      }).success
    ).toBe(false)
  })

  it('keeps legacy input behavior while the explicit professional output rejects the three legacy false positives', () => {
    const duplicate = storyboard()
    duplicate.shots[1].id = duplicate.shots[0].id
    expect(professionalSchemaRegistered(PROFESSIONAL_STORYBOARD_SCHEMA)).toBe(true)
    for (const payload of [{ shots: [] }, { shots: [{}] }, duplicate]) {
      expect(validateNodeSchema({ id: 'storyboard.shots', version: 1 }, payload).ok).toBe(true)
      expect(check(payload).ok).toBe(false)
    }
  })

  it('accepts five unique shots of exactly 10000ms in landscape 4+1 boards, with ordered immutable subjects only', () => {
    expect(check(storyboard())).toEqual({
      ok: true,
      subjects: [
        {
          portId: SHOT_PORT,
          ref: asset({ kind: 'json', data: null }).ref,
          digest: 'c'.repeat(64)
        }
      ]
    })
  })

  it('rejects missing brief, empty shots, missing shot fields, and duplicate shot IDs', () => {
    expect(codes(check(storyboard(), null))).toContain('PROFESSIONAL_RULE_INPUT_MISSING')
    expect(codes(check({ ...storyboard(), shots: [] }))).toContain('PROFESSIONAL_SCHEMA_MISMATCH')
    const missing = storyboard()
    const { action: _action, ...first } = missing.shots[0]
    expect(codes(check({ ...missing, shots: [first, ...missing.shots.slice(1)] }))).toContain(
      'PROFESSIONAL_SCHEMA_MISMATCH'
    )
    const duplicate = storyboard()
    duplicate.shots[1].id = duplicate.shots[0].id
    duplicate.boards[0].slots[1] = duplicate.shots[0].id
    expect(codes(check(duplicate))).toContain('STORYBOARD_DUPLICATE_ID')
  })

  it('rejects unknown assets/scenes and mismatches against the accepted duration constraint', () => {
    const unknown = storyboard()
    unknown.shots[0].sceneId = 'another-project'
    unknown.shots[4].assetIds.push('never-imported')
    expect(
      codes(check(unknown)).filter((issue) => issue === 'STORYBOARD_UNDECLARED_REFERENCE')
    ).toHaveLength(2)
    const overtime = storyboard()
    overtime.shots[1].durationMs++
    expect(codes(check(overtime))).toContain('STORYBOARD_DURATION_MISMATCH')
    const undertime = storyboard()
    undertime.shots[4].durationMs--
    expect(codes(check(undertime))).toContain('STORYBOARD_DURATION_MISMATCH')
  })

  it('rejects wrong order, horizontal format changes, synthetic last slots and fake boards', () => {
    const shuffled = storyboard()
    shuffled.boards[0].slots = [...shuffled.boards[0].slots].reverse()
    expect(codes(check(shuffled))).toContain('STORYBOARD_GRID_MISMATCH')
    const portrait = storyboard()
    portrait.boards[0].orientation = 'portrait'
    expect(codes(check(portrait))).toContain('PROFESSIONAL_SCHEMA_MISMATCH')
    const filled = storyboard()
    filled.boards[1].slots[1] = 'shot-1'
    expect(codes(check(filled))).toContain('STORYBOARD_GRID_MISMATCH')
    const padded = storyboard()
    padded.boards.push({
      id: 'board-3',
      layout: '2x2',
      orientation: 'landscape',
      slots: [null, null, null, null]
    })
    expect(codes(check(padded))).toContain('STORYBOARD_GRID_MISMATCH')
  })

  it('blocks wrong project, absent or excess results, schema refs, kinds and undeclared ports', () => {
    const data = { kind: 'json' as const, data: storyboard() }
    const right = { portId: SHOT_PORT, asset: asset(data) }
    const run = (
      candidates: Parameters<typeof validateProfessionalOutputs>[0]['candidates'],
      useContract: unknown = contract
    ) =>
      codes(
        validateProfessionalOutputs({
          projectId: PROJECT,
          contract: useContract,
          candidates,
          storyboardFacts: brief
        })
      )
    expect(run([])).toContain('PROFESSIONAL_OUTPUT_COUNT')
    expect(run([right, right])).toEqual(
      expect.arrayContaining(['PROFESSIONAL_ASSET_UNVERIFIED', 'PROFESSIONAL_OUTPUT_COUNT'])
    )
    expect(run([{ ...right, asset: asset(data, { projectId: 'wrong-project' }) }])).toContain(
      'PROFESSIONAL_ASSET_UNVERIFIED'
    )
    expect(
      run([{ ...right, asset: asset({ kind: 'text', text: 'JSON text alone is invalid' }) }])
    ).toContain('PROFESSIONAL_OUTPUT_TYPE')
    expect(run([{ ...right, portId: 'out-unlisted' }])).toContain(
      'PROFESSIONAL_OUTPUT_UNKNOWN_PORT'
    )
    expect(
      run([right], {
        ...contract,
        outputs: [
          {
            ...contract.outputs[0],
            schemaRef: { id: 'unregistered', version: 1 },
            ruleRefs: undefined
          }
        ]
      })
    ).toContain('PROFESSIONAL_SCHEMA_UNKNOWN')
  })
})

describe('exact professional output approval', () => {
  const binding: ProfessionalDeliveryBinding = {
    projectId: PROJECT,
    runId: 'run-1',
    stageNodeId: 'storyboard',
    taskId: 'task-1',
    definitionHash: hash('a'),
    contractHash: hash('b'),
    subjects: [
      { portId: SHOT_PORT, ref: asset({ kind: 'json', data: null }).ref, digest: 'c'.repeat(64) }
    ]
  }
  const evidence: ProfessionalStoredApprovalEvidence = {
    kind: 'human',
    evidenceId: 'decision-original',
    decision: 'passed',
    binding
  }
  it('distinguishes automatic, pending, rejected and exact accepted evidence', () => {
    expect(checkProfessionalApproval({ required: undefined, binding })).toEqual({
      state: 'not-required',
      canRelease: true
    })
    expect(checkProfessionalApproval({ required: 'human', binding })).toEqual({
      state: 'pending',
      canRelease: false
    })
    expect(
      checkProfessionalApproval({ required: 'human', binding, trustedEvidence: evidence })
    ).toEqual({ state: 'approved', canRelease: true })
    expect(
      checkProfessionalApproval({
        required: 'human',
        binding,
        trustedEvidence: {
          ...evidence,
          decision: 'rejected'
        }
      })
    ).toEqual({ state: 'rejected', canRelease: false })
  })

  it('old human approval cannot release a new asset version, retry, run, definition, or review policy', () => {
    const newVersion = {
      ...binding.subjects[0],
      ref: { ...binding.subjects[0].ref, versionId: 'shot-set-v2' }
    }
    const alternatives = [
      { ...binding, subjects: [newVersion] }, // identical digest still waits for adoption of the new version
      { ...binding, projectId: 'other' },
      { ...binding, stageNodeId: 'wrong-role' },
      { ...binding, taskId: 'task-2' },
      { ...binding, runId: 'new-run' },
      { ...binding, contractHash: hash('c') },
      { ...binding, definitionHash: hash('d') }
    ]
    for (const next of alternatives) {
      expect(
        checkProfessionalApproval({ required: 'human', binding: next, trustedEvidence: evidence })
      ).toEqual({ state: 'stale', canRelease: false })
    }
    expect(
      checkProfessionalApproval({ required: 'ai-review', binding, trustedEvidence: evidence })
    ).toEqual({ state: 'stale', canRelease: false })
  })
})
