// 项目创作档案（项目说明书 + 视觉参考锚点）：
// - 结构化保存、独立 creativeRevision 不推进 graphVersion；
// - 外部入口读写、修订冲突、人工确认、媒体摘要变化；
// - 导出/导入与项目复制重映射媒体 ID 后摘要仍可核验。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { closeDb, getDataDir } from '../src/main/store/db'
import {
  cloneProject,
  createProject,
  openProject,
  projectJsonPath
} from '../src/main/store/projects.repo'
import { getMediaAbsPath, saveBufferAsset } from '../src/main/store/media.repo'
import { exportProject, importProject } from '../src/main/store/transfer'
import { LocalAccessService } from '../src/main/agent-access/service'
import { getProjectCreativeView } from '../src/main/store/project-creative-service'
import {
  emptyProjectCreativeBrief,
  type ProjectCreativeBrief
} from '../src/shared/project-creative'

let directory: string
let service: LocalAccessService
let active: string | null
const originalDirectory = process.env.CANVAS_DATA_DIR

function makeService(
  options: { ask?: (input: unknown) => Promise<{ authorized: boolean; code?: string }> } = {}
) {
  return new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(getDataDir(), 'agent-exports'),
    activeProjectId: () => active,
    desktop: {
      async run() {
        return { graphVersion: 0 }
      },
      async ask(input) {
        return options.ask ? options.ask(input) : { authorized: true }
      }
    }
  })
}

function call(operationId: string, input: unknown = {}, idempotencyKey?: string) {
  return service.dispatch({
    apiVersion: 1,
    operationVersion: 1,
    operationId,
    input,
    requestId: randomUUID(),
    expectedDataStoreId: service.dataStoreId,
    ...(idempotencyKey ? { idempotencyKey } : {})
  })
}

function write(operationId: string, input: unknown) {
  return call(operationId, input, `${Date.now()}:${randomUUID()}`)
}

const brief: ProjectCreativeBrief = {
  goal: '制作春季招生主视觉',
  audience: '备考学员 / 小红书封面',
  style: '暖色扁平插画，留白充足',
  mustKeep: '品牌蓝橙色与戴眼镜人物',
  mustAvoid: '不要出现真实姓名',
  delivery: '3 张 3:4 竖图'
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'canvas-creative-profile-test-'))
  process.env.CANVAS_DATA_DIR = directory
  active = null
  service = makeService()
})

afterEach(() => {
  closeDb()
  process.env.CANVAS_DATA_DIR = originalDirectory
  if (originalDirectory === undefined) delete process.env.CANVAS_DATA_DIR
  if (!directory.startsWith(join(tmpdir(), 'canvas-creative-profile-test-')))
    throw new Error('CREATIVE_TEST_CLEANUP_OUTSIDE_ISOLATION')
  rmSync(directory, { recursive: true, force: true })
})

async function withProjectAndMedia() {
  const meta = createProject('创作档案测试项目')
  active = meta.id
  const asset = await saveBufferAsset(
    meta.id,
    Buffer.from('anchor-image-bytes-v1'),
    '.png',
    '参考图'
  )
  return { projectId: meta.id, mediaId: asset.id, mediaPath: asset.path }
}

describe('项目创作档案：结构化读写与修订', () => {
  it('新项目为空白档案；保存说明书只推进 creativeRevision，不推进 graphVersion，旧修订被拒绝', async () => {
    const { projectId } = await withProjectAndMedia()
    const initial = await call('project.creative.get', { projectId })
    expect(initial.status).toBe('completed')
    expect(initial.data).toMatchObject({
      projectId,
      graphVersion: 0,
      creativeRevision: 0,
      profile: {
        schemaVersion: 1,
        revision: 0,
        brief: emptyProjectCreativeBrief(),
        anchors: []
      }
    })
    expect((initial.data as any).markdown).toContain('# 项目创作档案')
    expect((initial.data as any).markdown).toContain('暂无视觉参考锚点')

    const updated = await write('project.creative.update', {
      projectId,
      expectedCreativeRevision: 0,
      brief
    })
    expect(updated.status).toBe('completed')
    expect(updated.data).toMatchObject({
      projectId,
      graphVersion: 0,
      creativeRevision: 1,
      saved: true,
      profile: { revision: 1, brief }
    })
    expect((updated.data as any).markdown).toContain('制作春季招生主视觉')

    const onDisk = openProject(projectId)
    expect(onDisk?.meta.graphVersion).toBe(0)
    expect(onDisk?.creativeProfile?.revision).toBe(1)
    expect(onDisk?.creativeProfile?.brief).toEqual(brief)
    const persisted = JSON.parse(
      (await import('node:fs')).readFileSync(projectJsonPath(projectId), 'utf-8')
    ) as { meta: { graphVersion: number }; creativeProfile?: { revision: number } }
    expect(persisted.meta.graphVersion).toBe(0)
    expect(persisted.creativeProfile?.revision).toBe(1)

    const stale = await write('project.creative.update', {
      projectId,
      expectedCreativeRevision: 0,
      brief: { ...brief, goal: '覆盖别人刚保存的内容' }
    })
    expect(stale.status).toBe('failed')
    expect(stale.error?.code).toBe('CREATIVE_REVISION_CONFLICT')
    expect(getProjectCreativeView(projectId).profile.brief.goal).toBe(brief.goal)
    expect(getProjectCreativeView(projectId).creativeRevision).toBe(1)
  })
})

describe('视觉参考锚点：候选、人工确认与媒体摘要', () => {
  it('候选锚点不自动确认；拒绝无副作用；确认后绑定摘要；媒体被替换后报告变化', async () => {
    const { projectId, mediaId, mediaPath } = await withProjectAndMedia()
    await write('project.creative.update', {
      projectId,
      expectedCreativeRevision: 0,
      brief
    })

    const added = await write('project.creativeAnchor.upsert', {
      projectId,
      expectedCreativeRevision: 1,
      mediaId,
      role: 'primary-style',
      note: '固定主视觉插画风格'
    })
    expect(added.status).toBe('completed')
    const anchorId = (added.data as any).anchorId as string
    expect(anchorId).toMatch(/^anc_/)
    expect(added.data).toMatchObject({
      creativeRevision: 2,
      graphVersion: 0,
      profile: {
        anchors: [
          {
            anchorId,
            mediaId,
            role: 'primary-style',
            status: 'candidate',
            note: '固定主视觉插画风格',
            integrity: 'unverified'
          }
        ]
      }
    })
    expect((added.data as any).profile.anchors[0].mediaDigest).toBeUndefined()

    // 未点确认时没有摘要，get 也不会把它当作已确认。
    const beforeConfirm = await call('project.creative.get', { projectId })
    expect((beforeConfirm.data as any).profile.anchors[0]).toMatchObject({
      status: 'candidate',
      integrity: 'unverified'
    })

    // 用户在桌面拒绝：零副作用，锚点仍是候选，修订不变。
    service = makeService({ ask: async () => ({ authorized: false }) })
    const denied = await write('project.creativeAnchor.confirm', {
      projectId,
      expectedCreativeRevision: 2,
      anchorId
    })
    expect(denied.status).toBe('failed')
    expect(denied.error?.code).toBe('HUMAN_DENIED')
    expect(getProjectCreativeView(projectId).creativeRevision).toBe(2)
    expect(getProjectCreativeView(projectId).profile.anchors[0].status).toBe('candidate')

    const asks: unknown[] = []
    service = makeService({
      ask: async (input) => {
        asks.push(input)
        return { authorized: true }
      }
    })
    const confirmed = await write('project.creativeAnchor.confirm', {
      projectId,
      expectedCreativeRevision: 2,
      anchorId
    })
    expect(confirmed.status).toBe('completed')
    expect(asks).toHaveLength(1)
    expect(asks[0]).toMatchObject({
      action: 'confirm-sensitive',
      projectId,
      confirmTitle: '确认视觉参考锚点'
    })
    const confirmedAnchor = (confirmed.data as any).profile.anchors[0]
    expect(confirmedAnchor).toMatchObject({
      anchorId,
      status: 'confirmed',
      integrity: 'verified'
    })
    expect(confirmedAnchor.mediaDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(confirmedAnchor.confirmedAt).toBeGreaterThan(0)
    expect(confirmed.data).toMatchObject({ creativeRevision: 3, graphVersion: 0 })

    // 替换媒体文件内容后，档案必须报告变化，不能静默沿用旧摘要。
    const abs = getMediaAbsPath(mediaPath)
    expect(abs).toBeTruthy()
    writeFileSync(abs!, Buffer.from('anchor-image-bytes-v2-changed'))
    const changed = await call('project.creative.get', { projectId })
    expect((changed.data as any).profile.anchors[0]).toMatchObject({
      status: 'confirmed',
      integrity: 'changed',
      issue: 'ANCHOR_MEDIA_CHANGED'
    })
    const confirmChanged = await write('project.creativeAnchor.confirm', {
      projectId,
      expectedCreativeRevision: 3,
      anchorId
    })
    expect(confirmChanged.status).toBe('failed')
    expect(confirmChanged.error?.code).toBe('ANCHOR_MEDIA_CHANGED')

    // 重新作为候选锚点提交会清空摘要；再次人工确认后绑定新内容摘要。
    const readded = await write('project.creativeAnchor.upsert', {
      projectId,
      expectedCreativeRevision: 3,
      anchorId,
      mediaId,
      role: 'primary-style',
      note: '更换了图片内容，需要重新确认'
    })
    expect(readded.status).toBe('completed')
    expect((readded.data as any).profile.anchors[0]).toMatchObject({
      anchorId,
      status: 'candidate',
      integrity: 'unverified'
    })
    expect((readded.data as any).profile.anchors[0].mediaDigest).toBeUndefined()

    const reconfirmed = await write('project.creativeAnchor.confirm', {
      projectId,
      expectedCreativeRevision: 4,
      anchorId
    })
    expect(reconfirmed.status).toBe('completed')
    const newDigest = (reconfirmed.data as any).profile.anchors[0].mediaDigest
    expect(newDigest).not.toBe(confirmedAnchor.mediaDigest)
    expect((reconfirmed.data as any).profile.anchors[0].integrity).toBe('verified')
  })

  it('拒绝不属于当前项目的媒体、缺失媒体和已停用锚点确认', async () => {
    const { projectId, mediaId } = await withProjectAndMedia()
    const other = createProject('另一个项目')
    const otherMedia = await saveBufferAsset(other.id, Buffer.from('other'), '.png', '其他图')

    const cross = await write('project.creativeAnchor.upsert', {
      projectId,
      expectedCreativeRevision: 0,
      mediaId: otherMedia.id,
      role: 'other'
    })
    expect(cross.status).toBe('failed')
    expect(cross.error?.code).toBe('ANCHOR_MEDIA_NOT_IN_PROJECT')

    const missing = await write('project.creativeAnchor.upsert', {
      projectId,
      expectedCreativeRevision: 0,
      mediaId: 'does-not-exist',
      role: 'other'
    })
    expect(missing.status).toBe('failed')
    expect(missing.error?.code).toBe('ANCHOR_MEDIA_MISSING')

    const added = await write('project.creativeAnchor.upsert', {
      projectId,
      expectedCreativeRevision: 0,
      mediaId,
      role: 'composition'
    })
    const anchorId = (added.data as any).anchorId as string
    const disabled = await write('project.creativeAnchor.disable', {
      projectId,
      expectedCreativeRevision: 1,
      anchorId
    })
    expect(disabled.status).toBe('completed')
    expect((disabled.data as any).profile.anchors[0]).toMatchObject({
      anchorId,
      status: 'disabled',
      integrity: 'unverified'
    })
    const confirmDisabled = await write('project.creativeAnchor.confirm', {
      projectId,
      expectedCreativeRevision: 2,
      anchorId
    })
    expect(confirmDisabled.status).toBe('failed')
    expect(confirmDisabled.error?.code).toBe('ANCHOR_DISABLED')
  })
})

describe('创作档案的导出导入与项目复制', () => {
  it('重映射媒体 ID 后保留确认摘要，导入/复制项目仍可核验', async () => {
    const { projectId, mediaId } = await withProjectAndMedia()
    await write('project.creative.update', {
      projectId,
      expectedCreativeRevision: 0,
      brief
    })
    const added = await write('project.creativeAnchor.upsert', {
      projectId,
      expectedCreativeRevision: 1,
      mediaId,
      role: 'brand-element',
      note: '固定 Logo 配色'
    })
    const anchorId = (added.data as any).anchorId as string
    const confirmed = await write('project.creativeAnchor.confirm', {
      projectId,
      expectedCreativeRevision: 2,
      anchorId
    })
    expect(confirmed.status).toBe('completed')
    const digest = (confirmed.data as any).profile.anchors[0].mediaDigest as string

    const bundlePath = join(directory, 'creative.canvasbundle')
    const exported = exportProject(projectId, bundlePath)
    expect(exported.missingMediaCount).toBe(0)
    const imported = importProject(exported.path)
    const importedFile = openProject(imported.id)
    const importedAnchor = importedFile?.creativeProfile?.anchors[0]
    expect(importedAnchor).toBeTruthy()
    expect(importedAnchor?.anchorId).toBe(anchorId)
    expect(importedAnchor?.mediaId).not.toBe(mediaId)
    expect(importedAnchor?.mediaDigest).toBe(digest)
    const importedView = getProjectCreativeView(imported.id)
    expect(importedView.profile.anchors[0]).toMatchObject({
      status: 'confirmed',
      mediaDigest: digest,
      integrity: 'verified'
    })
    expect(importedView.profile.brief).toEqual(brief)

    const cloned = cloneProject(projectId, '创作档案副本')
    const clonedFile = openProject(cloned.id)
    const clonedAnchor = clonedFile?.creativeProfile?.anchors[0]
    expect(clonedAnchor).toBeTruthy()
    expect(clonedAnchor?.mediaId).not.toBe(mediaId)
    expect(clonedAnchor?.mediaDigest).toBe(digest)
    expect(getProjectCreativeView(cloned.id).profile.anchors[0]).toMatchObject({
      status: 'confirmed',
      integrity: 'verified'
    })
  })
})
