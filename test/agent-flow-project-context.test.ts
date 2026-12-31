// A 包的 Agent Flow 可选项目上下文：说明书与已确认锚点经同一 ContextManifest 冻结、预算和校验。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildContextManifest,
  contextManifestBlocking,
  validCompiledContextManifest
} from '../src/shared/agent-flow/context-manifest'
import { StageInputsSchema } from '../src/shared/agent-flow/stage-contracts'
import type {
  ProjectCreativeContextSnapshot,
  ProjectCreativeProfileView
} from '../src/shared/project-creative'
import { closeDb } from '../src/main/store/db'
import { createProject } from '../src/main/store/projects.repo'
import { saveBufferAsset } from '../src/main/store/media.repo'
import {
  captureProjectCreativeContext,
  confirmProjectCreativeAnchor,
  updateProjectCreativeBrief,
  upsertProjectCreativeAnchor
} from '../src/main/store/project-creative-service'

const brief = {
  goal: '春季招生主视觉',
  audience: '备考学员',
  style: '暖色扁平插画',
  mustKeep: '品牌蓝橙色',
  mustAvoid: '真实姓名',
  delivery: '3 张竖图'
}

function snapshotWith(
  anchors: ProjectCreativeProfileView['anchors'],
  creativeRevision = 7
): ProjectCreativeContextSnapshot {
  return {
    projectId: 'project-1',
    creativeRevision,
    capturedAt: 1000,
    profile: {
      schemaVersion: 1,
      revision: creativeRevision,
      brief,
      anchors,
      updatedAt: 1000
    }
  }
}

const baseAnchor = {
  anchorId: 'anc-ok',
  mediaId: 'media-1',
  role: 'primary-style' as const,
  status: 'confirmed' as const,
  note: '固定主视觉风格',
  mediaDigest: 'a'.repeat(64),
  confirmedAt: 900,
  createdAt: 800,
  updatedAt: 900,
  integrity: 'verified' as const
}

const delivery = {
  stageKey: 'stage-a',
  nodeId: 'node-a',
  outputs: [{ kind: 'text', text: '上游交付' }],
  humanDecided: true
}

describe('Agent Flow 项目创作档案上下文', () => {
  it('StageInputs 可选声明 projectContext；默认值与非法重复锚点都受 Schema 约束', () => {
    const parsed = StageInputsSchema.parse({
      selectors: [{ sourceStageKey: 'stage-a', path: '' }],
      projectContext: {}
    })
    expect(parsed.projectContext).toEqual({
      includeBrief: true,
      anchorIds: [],
      budgetBytes: 32768
    })
    expect(
      StageInputsSchema.safeParse({
        selectors: [{ sourceStageKey: 'stage-a', path: '' }],
        projectContext: { anchorIds: ['a', 'a'] }
      }).success
    ).toBe(false)
    expect(
      StageInputsSchema.safeParse({
        selectors: [{ sourceStageKey: 'stage-a', path: '' }],
        projectContext: { budgetBytes: 100 }
      }).success
    ).toBe(false)
    // 未声明 projectContext 的旧输入保持原有形状，不凭空多字段。
    expect(
      'projectContext' in
        StageInputsSchema.parse({ selectors: [{ sourceStageKey: 'stage-a', path: '' }] })
    ).toBe(false)
  })

  it('只把说明书和已确认且摘要校验通过的锚点编入清单，未确认/变化锚点记可选缺项', () => {
    const anchors: ProjectCreativeProfileView['anchors'] = [
      baseAnchor,
      {
        ...baseAnchor,
        anchorId: 'anc-changed',
        mediaId: 'media-2',
        integrity: 'changed',
        issue: 'ANCHOR_MEDIA_CHANGED'
      },
      {
        ...baseAnchor,
        anchorId: 'anc-candidate',
        status: 'candidate',
        mediaDigest: undefined,
        confirmedAt: undefined,
        integrity: 'unverified'
      }
    ]
    const inputs = StageInputsSchema.parse({
      selectors: [{ sourceStageKey: 'stage-a', path: '', required: true }],
      budgetBytes: 4096,
      projectContext: {
        includeBrief: true,
        anchorIds: ['anc-ok', 'anc-changed', 'anc-candidate'],
        budgetBytes: 4096
      }
    })
    const manifest = buildContextManifest('stage-b', inputs, [delivery], {
      projectContext: snapshotWith(anchors)
    })
    expect(contextManifestBlocking(manifest)).toBe(false)
    expect(validCompiledContextManifest(manifest)).toBe(true)
    const entries = manifest.entries.map((entry) => `${entry.sourceStageKey}:${entry.path}`)
    expect(entries).toContain('stage-a:')
    expect(entries).toContain('project:creative:brief')
    expect(entries).toContain('project:creative:anchors.anc-ok')
    expect(entries).not.toContain('project:creative:anchors.anc-changed')
    expect(entries).not.toContain('project:creative:anchors.anc-candidate')
    const briefEntry = manifest.entries.find(
      (entry) => entry.sourceStageKey === 'project:creative' && entry.path === 'brief'
    )
    expect(briefEntry?.value).toEqual({ creativeRevision: 7, brief })
    expect(briefEntry?.required).toBe(false)
    expect(briefEntry?.purpose).toBe('项目说明书')
    const anchorEntry = manifest.entries.find(
      (entry) => entry.sourceStageKey === 'project:creative' && entry.path === 'anchors.anc-ok'
    )
    expect(anchorEntry?.value).toEqual({
      creativeRevision: 7,
      anchorId: 'anc-ok',
      mediaId: 'media-1',
      role: 'primary-style',
      note: '固定主视觉风格'
    })
    expect(manifest.missing).toEqual(
      expect.arrayContaining([
        {
          sourceStageKey: 'project:creative',
          path: 'anchors.anc-changed',
          required: false,
          code: 'FIELD_MISSING'
        },
        {
          sourceStageKey: 'project:creative',
          path: 'anchors.anc-candidate',
          required: false,
          code: 'FIELD_MISSING'
        }
      ])
    )
    expect(manifest.missing.some((item) => item.required)).toBe(false)
    // 清单 hash 会随档案修订值变化，证明任务冻结的修订可追踪。
    const nextRevision = buildContextManifest('stage-b', inputs, [delivery], {
      projectContext: snapshotWith(anchors, 8)
    })
    const nextBriefEntry = nextRevision.entries.find(
      (entry) => entry.sourceStageKey === 'project:creative' && entry.path === 'brief'
    )
    expect(nextBriefEntry?.contentHash).not.toBe(briefEntry?.contentHash)
    expect(nextRevision.manifestHash).not.toBe(manifest.manifestHash)
  })

  it('项目上下文独立预算超限记 dropped；运行缺少冻结快照记可选缺项且不阻断', () => {
    const inputs = StageInputsSchema.parse({
      selectors: [{ sourceStageKey: 'stage-a', path: '', required: true }],
      budgetBytes: 8192,
      projectContext: { includeBrief: true, anchorIds: [], budgetBytes: 256 }
    })
    const oversized = snapshotWith([baseAnchor])
    oversized.profile.brief = { ...brief, goal: '长'.repeat(300) }
    const dropped = buildContextManifest('stage-b', inputs, [delivery], {
      projectContext: oversized
    })
    expect(dropped.entries.some((entry) => entry.sourceStageKey === 'project:creative')).toBe(false)
    expect(dropped.dropped).toContainEqual({
      sourceStageKey: 'project:creative',
      path: 'brief',
      required: false,
      code: 'FIELD_MISSING'
    })
    expect(contextManifestBlocking(dropped)).toBe(false)
    expect(validCompiledContextManifest(dropped)).toBe(true)

    const missing = buildContextManifest('stage-b', inputs, [delivery])
    expect(missing.entries.some((entry) => entry.sourceStageKey === 'project:creative')).toBe(false)
    expect(missing.missing).toContainEqual({
      sourceStageKey: 'project:creative',
      path: '',
      required: false,
      code: 'DELIVERY_MISSING'
    })
    expect(contextManifestBlocking(missing)).toBe(false)
    expect(validCompiledContextManifest(missing)).toBe(true)
  })

  it('任务启动时捕获的档案快照与后续档案修改隔离', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'canvas-flow-project-context-'))
    if (!directory.startsWith(join(tmpdir(), 'canvas-flow-project-context-')))
      throw new Error('TEST_CLEANUP_OUTSIDE_ISOLATION')
    const previous = process.env.CANVAS_DATA_DIR
    process.env.CANVAS_DATA_DIR = directory
    try {
      const project = createProject('冻结快照测试')
      const asset = await saveBufferAsset(
        project.id,
        Buffer.from('anchor-bytes'),
        '.png',
        '锚点图'
      )
      updateProjectCreativeBrief(project.id, 0, brief)
      const added = upsertProjectCreativeAnchor(project.id, 1, {
        projectId: project.id,
        expectedCreativeRevision: 1,
        mediaId: asset.id,
        role: 'primary-style',
        note: '初始备注'
      })
      confirmProjectCreativeAnchor(project.id, added.state.creativeRevision, added.anchorId)
      const captured = captureProjectCreativeContext(project.id)
      expect(captured.creativeRevision).toBe(3)
      expect(captured.profile.anchors[0]).toMatchObject({
        status: 'confirmed',
        integrity: 'verified'
      })

      updateProjectCreativeBrief(project.id, 3, {
        ...brief,
        goal: '后续修改的目标'
      })
      // 已捕获快照保持原修订与原说明书内容，不受后续写入影响。
      expect(captured.creativeRevision).toBe(3)
      expect(captured.profile.brief.goal).toBe(brief.goal)
      const fresh = captureProjectCreativeContext(project.id)
      expect(fresh.creativeRevision).toBe(4)
      expect(fresh.profile.brief.goal).toBe('后续修改的目标')
    } finally {
      closeDb()
      if (previous === undefined) delete process.env.CANVAS_DATA_DIR
      else process.env.CANVAS_DATA_DIR = previous
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
