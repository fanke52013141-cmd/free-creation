import { publishedTextFlow } from './fixtures/published-text-flow'
// F7 节点库外部接入测试：node.library.compose / update / delete / get / search / insert。
//
// 覆盖：全类型组合保存（含连线拓扑与媒体引用、排除聊天历史）、旧 chat 预设保存兼容、
// 跨项目实例化（节点 ID/连线/媒体全部重映射，不跨项目串用媒体）、幂等重放不产生第二份、
// 删除后不再返回且插入报 NOT_FOUND、非法参数与不存在目标明确拒绝、准入前失败的媒体补偿。
// 权威宿主用受控 AccessDesktop 替身（与 local-agent-graph-access 同一做法）：它模拟
// renderer 的 node.create/edge.create 应用与正式保存，不模拟点击或绕过保存屏障。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createFakeHost } from './helpers/node-library-host'
import { listOfficialFlowTemplates } from '../src/shared/official-flows'
import type { CanvasNode } from '../src/shared/types'
import { closeDb, getDataDir } from '../src/main/store/db'
import { createProject, openProject, saveProject } from '../src/main/store/projects.repo'
import { deleteMedia, listMedia } from '../src/main/store/media.repo'
import { addClip, addSubtitleClip, createEmptyTimeline, parseTimeline, serializeTimeline } from '../src/shared/timeline'
import { exportProject } from '../src/main/store/transfer'
import {
  deleteWorkflowTemplate,
  getWorkflowTemplate,
  listWorkflowTemplates,
  renameWorkflowTemplate,
  saveWorkflowTemplate,
  updateWorkflowTemplateContent
} from '../src/main/store/workspace-state.repo'
import { LocalAccessService } from '../src/main/agent-access/service'
import { DesktopAccessError, type AccessDesktop } from '../src/main/agent-access/desktop'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'

let directory: string
let service: LocalAccessService
let active: string | null
const events: any[] = []
const originalDirectory = process.env.CANVAS_DATA_DIR
const key = () => `${Date.now()}:${randomUUID()}`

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

function node(
  id: string,
  type: CanvasNode['type'],
  options: Partial<CanvasNode> & { config?: string; text?: string }
): CanvasNode {
  return {
    id: `shape:${id}`,
    type,
    contractVersion: 1,
    title: options.title ?? id,
    x: options.x ?? 0,
    y: options.y ?? 0,
    w: options.w ?? 340,
    h: options.h ?? 260,
    ports: options.ports ?? [],
    params: { ...(options.config ? { config: options.config } : {}) },
    content: options.content ?? (options.text ? { kind: 'text', text: options.text } : { kind: 'empty' }),
    exec: { status: 'idle' },
    meta: { source: 'input', createdAt: 1 }
  }
}

function withDesktop(desktop: AccessDesktop | undefined): void {
  service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(getDataDir(), 'agent-exports'),
    activeProjectId: () => active,
    desktop
  })
}

function writeImageFile(name: string): string {
  const path = join(getDataDir(), 'agent-exports', name)
  writeFileSync(
    path,
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9])
  )
  return path
}

/** 直接读条目原始 payload（核对“节点库里真实存了什么”，而不是只看回执）。 */
function saveWorkflowTemplateRecord(entryId: string): { nodes: unknown[]; edges: unknown[] } {
  const record = getWorkflowTemplate(entryId)
  if (!record) throw new Error('ENTRY_NOT_STORED')
  return record
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'canvas-node-library-test-'))
  process.env.CANVAS_DATA_DIR = directory
  active = null
  events.length = 0
  setGatewayEventSink({
    emit: (event) => {
      if (event) events.push(event)
    }
  })
  service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(getDataDir(), 'agent-exports'),
    activeProjectId: () => active
  })
})

afterEach(() => {
  closeDb()
  setGatewayEventSink(null)
  process.env.CANVAS_DATA_DIR = originalDirectory
  if (originalDirectory === undefined) delete process.env.CANVAS_DATA_DIR
  if (
    resolve(directory, '..') !== resolve(tmpdir()) ||
    !basename(directory).startsWith('canvas-node-library-test-')
  )
    throw new Error('NODE_LIBRARY_TEST_CLEANUP_OUTSIDE_ISOLATION')
  rmSync(directory, { recursive: true, force: true })
})

/** 建源项目：图片(带媒体)+裁剪+文本，图片→裁剪一条连线，图片配置里再引用第二张媒体。 */
async function seedSourceProject(): Promise<{
  sourceId: string
  contentMediaId: string
  configMediaId: string
  version: number
}> {
  const p = createProject('源画布')
  const importedA = await call('media.import', { projectId: p.id, filePath: writeImageFile('a.png') }, key())
  const importedB = await call('media.import', { projectId: p.id, filePath: writeImageFile('b.png') }, key())
  expect(importedA.status).toBe('completed')
  expect(importedB.status).toBe('completed')
  const contentMediaId = (importedA.data as any).mediaId as string
  const configMediaId = (importedB.data as any).mediaId as string
  const imageNode = node('img', 'image', {
    title: '参考图',
    x: 100,
    y: 100,
    config: JSON.stringify({ referenceMediaId: configMediaId }),
    content: { kind: 'media', mediaId: contentMediaId }
  })
  const cropNode = node('crop', 'image-crop', {
    title: '裁剪',
    x: 520,
    y: 100,
    text: '',
    config: JSON.stringify({ mode: 'rect', ratio: '1:1' })
  })
  const textNode = node('txt', 'text', { title: '说明', x: 520, y: 500, text: '多节点组合说明' })
  const version = saveProject({
    id: p.id,
    graph: {
      nodes: [imageNode, cropNode, textNode],
      edges: [
        {
          id: 'shape:e1',
          from: { nodeId: 'shape:img', portId: 'out-image' },
          to: { nodeId: 'shape:crop', portId: 'in-image' }
        }
      ],
      groups: []
    },
    tldrawSnapshot: {
      store: {
        'shape:img': {
          type: 'node-card',
          props: {
            nodeType: 'image',
            title: '参考图',
            w: 340,
            h: 260,
            text: '生图提示词',
            config: JSON.stringify({ referenceMediaId: configMediaId }),
            mediaId: contentMediaId,
            mediaPath: '',
            mediaMime: 'image/png'
          }
        }
      }
    }
  })!.graphVersion
  return { sourceId: p.id, contentMediaId, configMediaId, version }
}

describe('local Agent node library access', () => {
  it('saves manual storyboard reference slots without copying local media through external compose', async () => {
    const p = createProject('分镜参考重新绑定')
    const text = JSON.stringify({shots:[{id:'S1',scene:'湖面'}]})
    const board = node('board', 'storyboard', {title:'分镜',content:{kind:'text',text}})
    const version = saveProject({id:p.id,graph:{nodes:[board],edges:[],groups:[]},tldrawSnapshot:{
      store:{[board.id]:{type:'node-card',props:{text},meta:{storyboardFrameRefs:{S1:[{role:'场景',mediaId:'private-test-image'}]}}}}
    }})!.graphVersion
    const response = await call('node.library.compose',{projectId:p.id,expectedGraphVersion:version,name:'分镜验收',nodeIds:[board.id]},key())
    expect(response.status).toBe('completed')
    const entry = getWorkflowTemplate((response.data as {id:string}).id)!
    expect(JSON.stringify(entry.nodes)).not.toContain('private-test-image')
    expect(JSON.parse((entry.nodes[0] as {text:string}).text).shots[0].assetIds).toEqual(['场景-1'])
  })

  it('持久化旧图并通过外部 compose/get/insert 往返时，多参考图不按随机边 ID 改序', async () => {
    const p = createProject('旧参考顺序')
    const names = ['A','B','C','D']
    const refs = names.map(name => node(name,'image',{ title:name }))
    const target = node('target','image-gen',{ title:'收图' })
    const version = saveProject({ id:p.id, graph:{nodes:[...refs,target], groups:[],
      edges: refs.map((ref,i)=>({
        id:['shape:z','shape:a','shape:d','shape:b'][i], from:{nodeId:ref.id,portId:'out-image'},
        to:{nodeId:target.id,portId:'in-images'}, ...([1,2,1][i] ? {connectOrder:[1,2,1][i]} : {})
      })) }, tldrawSnapshot:{store:{}} })!.graphVersion
    const compose = await call('node.library.compose',{projectId:p.id,expectedGraphVersion:version,
      name:'图序',nodeIds:[...refs.map(r=>r.id),target.id]},key())
    expect(compose.status).toBe('completed')
    const entryId = (compose.data as { id:string }).id
    const detail = await call('node.library.get',{entryId})
    const actual = detail.data as { edges:{connectOrder:number;fromIdx:number}[] }
    expect(actual.edges.toSorted((a,b)=>a.connectOrder-b.connectOrder).map(row=>names[row.fromIdx])).toEqual(['A','C','B','D'])
    const to=createProject('复用')
    active=to.id
    withDesktop(createFakeHost().host)
    const inserted=await call('node.library.insert',{projectId:to.id,expectedGraphVersion:openProject(to.id)!.meta.graphVersion,entryId,x:0,y:0},key())
    expect(inserted.status).toBe('completed')
    const restored = openProject(to.id)!
    expect(restored.edges.toSorted((a,b)=>a.connectOrder!-b.connectOrder!).map(row=>restored.nodes.find(n=>n.id===row.from.nodeId)?.title)).toEqual(['A','C','B','D'])
  })

  it('composes an all-type selection with topology and media, then inserts it into another canvas', async () => {
    const source = await seedSourceProject()
    const composed = await call(
      'node.library.compose',
      {
        projectId: source.sourceId,
        expectedGraphVersion: source.version,
        name: '图片处理组合',
        nodeIds: ['shape:img', 'shape:crop', 'shape:txt']
      },
      key()
    )
    expect(composed.status).toBe('completed')
    const entryId = (composed.data as any).id as string
    expect(composed.data).toMatchObject({ name: '图片处理组合', nodeCount: 3 })

    // 条目详情：不返回配置正文，只给存在性与媒体引用。
    const detail = await call('node.library.get', { entryId })
    expect(detail.status).toBe('completed')
    const entry = detail.data as any
    expect(entry.impact).toEqual({ nodeCount: 3, edgeCount: 1, groupCount: 0 })
    expect(entry.nodes.map((item: any) => item.nodeType)).toEqual(['image', 'image-crop', 'text'])
    expect(entry.nodes[0]).toMatchObject({ hasText: true, mediaId: source.contentMediaId, mediaRefCount: 1 })
    expect(entry.nodes[1]).toMatchObject({ hasText: false })
    expect(entry.edges).toEqual([
      { fromIdx: 0, toIdx: 1, fromPort: 'out-image', toPort: 'in-image' }
    ])
    // 详情不回显配置正文
    expect(JSON.stringify(detail)).not.toContain('1:1')

    // 目标画布：空项目，作为当前打开画布。
    const target = createProject('目标画布')
    const targetVersion = openProject(target.id)!.meta.graphVersion
    active = target.id
    const fake = createFakeHost()
    withDesktop(fake.host)
    const insertKey = key()
    const inserted = await call(
      'node.library.insert',
      { projectId: target.id, expectedGraphVersion: targetVersion, entryId, x: 1000, y: 2000 },
      insertKey
    )
    expect(inserted.status).toBe('completed')
    const receipt = inserted.data as any
    expect(receipt).toMatchObject({
      projectId: target.id,
      entryId,
      saved: true,
      applied: { nodeCreated: 3, edgeCreated: 1 },
      skippedEdges: 0
    })
    // 媒体全部重映射：每个条目媒体各复制一份到目标项目。
    expect(receipt.media).toHaveLength(2)
    const remap = new Map<string, string>(
      receipt.media.map((item: any) => [item.entryMediaId, item.mediaId])
    )
    expect(remap.get(source.contentMediaId)).toBeTruthy()
    expect(remap.get(source.configMediaId)).toBeTruthy()
    expect(remap.get(source.contentMediaId)).not.toBe(source.contentMediaId)

    const targetFile = openProject(target.id)!
    expect(targetFile.nodes).toHaveLength(3)
    expect(targetFile.edges).toHaveLength(1)
    // 节点 ID 全部重映射（不是源项目 ID）
    const sourceIds = new Set(['shape:img', 'shape:crop', 'shape:txt', 'shape:e1'])
    for (const created of targetFile.nodes) expect(sourceIds.has(created.id)).toBe(false)
    expect(sourceIds.has(targetFile.edges[0].id)).toBe(false)
    // 连线指向新 ID
    expect(targetFile.edges[0].from.portId).toBe('out-image')
    expect(targetFile.edges[0].to.portId).toBe('in-image')
    expect(targetFile.nodes.some((item) => item.id === targetFile.edges[0].from.nodeId)).toBe(true)
    expect(targetFile.nodes.some((item) => item.id === targetFile.edges[0].to.nodeId)).toBe(true)
    // 媒体归属：目标节点的媒体 ID 是目标项目的新媒体，源媒体不被引用
    const imageNode = targetFile.nodes.find((item) => item.type === 'image')!
    expect(imageNode.content.kind).toBe('media')
    expect((imageNode.content as { mediaId: string }).mediaId).toBe(remap.get(source.contentMediaId))
    const config = JSON.parse(String(imageNode.params.config))
    expect(config.referenceMediaId).toBe(remap.get(source.configMediaId))
    const targetMediaIds = new Set(listMedia(target.id).map((asset) => asset.id))
    for (const [sourceMedia] of remap) expect(targetMediaIds.has(sourceMedia)).toBe(false)
    for (const mediaId of remap.values()) expect(targetMediaIds.has(mediaId)).toBe(true)
    // 媒体文件落在目标项目作用域（不跨项目串用）
    for (const mediaId of remap.values()) {
      const asset = listMedia(target.id).find((candidate) => candidate.id === mediaId)!
      expect(asset.path.startsWith(`projects/${target.id}/media/`)).toBe(true)
    }
    // 位置 = 落点 + 保存时的相对偏移（源项目三点相对质心的偏移被保留）
    const textNode = targetFile.nodes.find((item) => item.type === 'text')!
    expect([textNode.x, textNode.y]).toEqual([1140, 2266.67])
    // 参数与正文一致
    expect(textNode.content).toEqual({ kind: 'text', text: '多节点组合说明' })
    expect(JSON.parse(String(targetFile.nodes.find((item) => item.type === 'image-crop')!.params.config))).toEqual({
      mode: 'rect',
      ratio: '1:1'
    })
    // 手给宿主的是 mediaId 事实（media 操作里没有路径），且媒体已在目标项目登记
    const sent = fake.calls[0]
    expect(sent.action).toBe('graph-patch')
    expect(JSON.stringify(sent.ops)).not.toContain('projects/')
    for (const op of sent.ops.filter((item: any) => item.media)) {
      expect(sent.mediaResolutions[op.media.mediaId]).toMatchObject({ mediaId: op.media.mediaId })
    }
    // 图片节点保存的提示词经 props 带入 op.text（媒体节点的正文不会被内容投影吞掉）
    const imageOp = sent.ops.find((op: any) => op.nodeType === 'image')
    expect(imageOp.text).toBe('生图提示词')
    // 条目引用的源媒体仍在源项目，未被搬走或删除
    expect(listMedia(source.sourceId)).toHaveLength(2)

    // 幂等重放：同一幂等键返回原回执，画布不产生第二份。
    const replay = await call(
      'node.library.insert',
      { projectId: target.id, expectedGraphVersion: targetVersion, entryId, x: 1000, y: 2000 },
      insertKey
    )
    expect(replay.data).toEqual(receipt)
    expect(openProject(target.id)!.nodes).toHaveLength(3)
    expect(fake.calls).toHaveLength(1)
    expect(listMedia(target.id)).toHaveLength(2)
  })

  it('keeps the legacy chat skill preset save working and inserts it too', async () => {
    const p = createProject('对话项目')
    const agent = {
      skills: [
        {
          schemaVersion: 1,
          id: 's1',
          version: '1.0.0',
          name: '角色设计技能',
          description: '按角色设定给出提示词',
          instructions: '只输出提示词',
          requiredTools: [],
          resources: {}
        }
      ],
      maxSteps: 6
    }
    const chat = node('chat1', 'chat', {
      title: '技能助手',
      w: 360,
      h: 300,
      text: JSON.stringify({
        system: '私有系统提示词',
        conversations: [
          {
            id: 'conv-1',
            title: '历史',
            messages: [{ role: 'user', content: '私有聊天记录' }],
            createdAt: 1,
            updatedAt: 2
          }
        ],
        activeConversationId: 'conv-1'
      }),
      config: JSON.stringify({ modelKey: 'private-model', agent })
    })
    const version = saveProject({ id: p.id, graph: { nodes: [chat], edges: [], groups: [] } })!
      .graphVersion
    // 旧操作原样可用：单 chat 节点技能预设。
    const saved = await call(
      'node.library.save',
      { projectId: p.id, expectedGraphVersion: version, nodeId: 'shape:chat1', name: '旧技能预设' },
      key()
    )
    expect(saved.status).toBe('completed')
    const entryId = (saved.data as any).id as string
    const listed = await call('node.library.list', {})
    expect((listed.data as any).items.map((item: any) => item.id)).toContain(entryId)
    const detail = await call('node.library.get', { entryId })
    expect(detail.status).toBe('completed')
    const entry = detail.data as any
    expect(entry.nodes).toHaveLength(1)
    expect(entry.nodes[0]).toMatchObject({ nodeType: 'chat', hasText: false })
    // 聊天历史/附件/模型选择不进节点库
    const stored = JSON.stringify(detail)
    expect(stored).not.toContain('私有聊天记录')
    expect(stored).not.toContain('私有系统提示词')
    expect(stored).not.toContain('private-model')
    const chatEntry = saveWorkflowTemplateRecord(entryId)
    const storedConfig = JSON.parse(String((chatEntry.nodes[0] as any).config))
    expect(storedConfig.agent.skills[0]).toMatchObject({ id: 's1', version: '1.0.0' })
    expect((chatEntry.nodes[0] as any).text).toBe('')

    // 旧条目也能被实例化到另一张画布（同一 insert 通道）
    const target = createProject('目标画布')
    active = target.id
    const fake = createFakeHost()
    withDesktop(fake.host)
    const inserted = await call(
      'node.library.insert',
      {
        projectId: target.id,
        expectedGraphVersion: openProject(target.id)!.meta.graphVersion,
        entryId
      },
      key()
    )
    expect(inserted.status).toBe('completed')
    const file = openProject(target.id)!
    expect(file.nodes).toHaveLength(1)
    expect(file.nodes[0].type).toBe('chat')
    expect(JSON.parse(String(file.nodes[0].params.config))).toMatchObject({
      agent: {
        skills: [{ id: 's1', version: '1.0.0' }],
        maxSteps: 6
      }
    })
  })

  it('deletes entries without ghosts, renames them and searches by name/title/type/text', async () => {
    const source = await seedSourceProject()
    const composed = await call(
      'node.library.compose',
      {
        projectId: source.sourceId,
        expectedGraphVersion: source.version,
        name: '分镜组合',
        nodeIds: ['shape:img', 'shape:txt']
      },
      key()
    )
    const entryId = (composed.data as any).id as string
    const renamed = await call('node.library.update', { entryId, name: '分镜组合 v2' }, key())
    expect(renamed.data).toMatchObject({ id: entryId, name: '分镜组合 v2', nodeCount: 2 })
    expect((await call('node.library.update', { entryId: 'missing-entry', name: 'x' }, key())).error?.code).toBe(
      'NOT_FOUND'
    )
    // 按类型 + 名称/标题过滤
    expect((await call('node.library.search', { source: 'personal', nodeType: 'image' })).data).toMatchObject({ total: 1 })
    expect((await call('node.library.search', { source: 'personal', nodeType: 'video' })).data).toMatchObject({ total: 0 })
    expect((await call('node.library.search', { source: 'personal', query: 'v2' })).data).toMatchObject({ total: 1 })
    expect((await call('node.library.search', { source: 'personal', query: '说明' })).data).toMatchObject({ total: 1 })
    const bodyMatch = await call('node.library.search', { source: 'personal', query: '多节点组合说明' })
    expect(bodyMatch.data).toMatchObject({ total: 1, items: [{ id: entryId }] })
    expect(JSON.stringify(bodyMatch.data)).not.toContain('多节点组合说明')
    const page = await call('node.library.search', { source: 'personal', query: '分镜', offset: 0, limit: 10 })
    expect((page.data as any).items[0]).toMatchObject({
      id: entryId,
      nodeCount: 2,
      nodeTypes: ['image', 'text']
    })
    // 删除后条目不再出现在 list/search，插入已删除条目报 NOT_FOUND
    expect((await call('node.library.delete', { entryId }, key())).data).toEqual({
      entryId,
      deleted: true
    })
    expect((await call('node.library.delete', { entryId }, key())).error?.code).toBe('NOT_FOUND')
    const listed = await call('node.library.list', {})
    expect((listed.data as any).items.map((item: any) => item.id)).not.toContain(entryId)
    expect((await call('node.library.search', { source: 'personal', query: '分镜' })).data).toMatchObject({ total: 0 })
    const target = createProject('目标画布')
    active = target.id
    withDesktop(createFakeHost().host)
    const ghost = await call(
      'node.library.insert',
      {
        projectId: target.id,
        expectedGraphVersion: openProject(target.id)!.meta.graphVersion,
        entryId
      },
      key()
    )
    expect(ghost.status).toBe('failed')
    expect(ghost.error?.code).toBe('NOT_FOUND')
  })

  it('rejects invalid parameters, wrong versions, non-active targets and corrupt entries', async () => {
    const source = await seedSourceProject()
    expect(
      (
        await call(
          'node.library.compose',
          {
            projectId: source.sourceId,
            expectedGraphVersion: source.version,
            name: 'x',
            nodeIds: ['shape:missing']
          },
          key()
        )
      ).error?.code
    ).toBe('NODE_NOT_FOUND')
    expect(
      (
        await call(
          'node.library.compose',
          {
            projectId: source.sourceId,
            expectedGraphVersion: source.version + 5,
            name: 'x',
            nodeIds: ['shape:img']
          },
          key()
        )
      ).error?.code
    ).toBe('REVISION_CONFLICT')
    // 空 nodeIds / 超界坐标等 Schema 级拒绝
    expect(
      (
        await call(
          'node.library.compose',
          { projectId: source.sourceId, expectedGraphVersion: source.version, name: 'x', nodeIds: [] },
          key()
        )
      ).error?.code
    ).toBe('INVALID_INPUT')
    const composed = await call(
      'node.library.compose',
      {
        projectId: source.sourceId,
        expectedGraphVersion: source.version,
        name: '合法条目',
        nodeIds: ['shape:img']
      },
      key()
    )
    const entryId = (composed.data as any).id as string
    const target = createProject('未打开目标')
    // 目标画布不在桌面打开 → 与 graph.patch 同一等待动作
    withDesktop(createFakeHost().host)
    active = null
    expect(
      (
        await call(
          'node.library.insert',
          {
            projectId: target.id,
            expectedGraphVersion: openProject(target.id)!.meta.graphVersion,
            entryId
          },
          key()
        )
      ).error?.code
    ).toBe('ACTIVE_PROJECT_REQUIRED')
    active = target.id
    withDesktop(createFakeHost().host)
    expect(
      (
        await call(
          'node.library.insert',
          { projectId: target.id, expectedGraphVersion: 99, entryId },
          key()
        )
      ).error?.code
    ).toBe('REVISION_CONFLICT')
    // 条目 payload 损坏：明确拒绝，不按空条目插入
    const corrupt = saveWorkflowTemplate({
      name: '损坏条目',
      nodes: [{ nodeType: 'text' }],
      edges: [],
      nodeCount: 1
    })
    expect(
      (
        await call(
          'node.library.insert',
          {
            projectId: target.id,
            expectedGraphVersion: openProject(target.id)!.meta.graphVersion,
            entryId: corrupt.id
          },
          key()
        )
      ).error?.code
    ).toBe('ENTRY_INVALID')
    expect(openProject(target.id)!.nodes).toHaveLength(0)
  })

  it('compensates copied media when the host refuses before admission and keeps it after unknown', async () => {
    const source = await seedSourceProject()
    const composed = await call(
      'node.library.compose',
      {
        projectId: source.sourceId,
        expectedGraphVersion: source.version,
        name: '媒体组合',
        nodeIds: ['shape:img']
      },
      key()
    )
    const entryId = (composed.data as any).id as string
    const target = createProject('补偿目标')
    active = target.id
    // 准入前失败：媒体已复制但画布未改 → 复制必须回滚（目标项目不留下孤儿媒体）。
    withDesktop(
      createFakeHost({ failBeforeCommit: new DesktopAccessError('PATCH_NOT_ADMITTED', false) }).host
    )
    const refused = await call(
      'node.library.insert',
      {
        projectId: target.id,
        expectedGraphVersion: openProject(target.id)!.meta.graphVersion,
        entryId
      },
      key()
    )
    expect(refused.status).toBe('failed')
    expect(refused.error?.code).toBe('PATCH_NOT_ADMITTED')
    expect(listMedia(target.id)).toHaveLength(0)
    expect(openProject(target.id)!.nodes).toHaveLength(0)

    // 准入后失败：按 unknown 处理，媒体保留（可能已被宿主引用），不盲目重放。
    const afterCommit = createFakeHost({
      failAfterCommit: new DesktopAccessError('APPLY_CRASHED', true)
    })
    withDesktop(afterCommit.host)
    const unknown = await call(
      'node.library.insert',
      {
        projectId: target.id,
        expectedGraphVersion: openProject(target.id)!.meta.graphVersion,
        entryId
      },
      key()
    )
    expect(unknown.status).toBe('unknown')
    expect(unknown.error?.code).toBe('OUTCOME_UNKNOWN')
    expect(listMedia(target.id)).toHaveLength(2)
  })
})

function timelineSnapshot(id: string, text: string) {
  return {
    store: {
      'document:document': { id: 'document:document', typeName: 'document' },
      'page:page': { id: 'page:page', typeName: 'page' },
      [id]: {
        id,
        typeName: 'shape',
        type: 'node-card',
        props: { text, config: '', nodeType: 'timeline', mediaId: '', mediaPath: '', mediaMime: '' }
      }
    }
  }
}

/** 轨道线的同一素材出现在片段与引用池：只记一次，不能只看顶层 content.mediaId。 */
async function seedTimelineProject() {
  const projectId = createProject('本地轨道验收').id
  const imported = await call(
    'media.import',
    { projectId, filePath: writeImageFile('timeline.png') },
    key()
  )
  expect(imported.status).toBe('completed')
  const { mediaId, path } = imported.data as { mediaId: string; path: string }
  const data = createEmptyTimeline()
  const ref = { mediaId, mediaPath: path, name: '验证素材-私密标记', kind: 'image' as const }
  const added = addClip(
    { ...data, references: [ref] },
    { ...ref, trackId: data.tracks[0].id, sourceDurationMs: 0 }
  )
  if (!added.ok) throw new Error(added.reason)
  const text = serializeTimeline(added.data)
  const n = { ...node('tl', 'timeline', { text }), contractVersion: 3 }
  const saved = saveProject({
    id: projectId,
    graph: { nodes: [n], edges: [], groups: [] },
    tldrawSnapshot: timelineSnapshot(n.id, text)
  })!
  return { projectId, expectedGraphVersion: saved.graphVersion, mediaId, path, text }
}

describe('轨道线正文媒体：项目归属、写屏障和影响预检', () => {
  it('删除回执按已保存节点去重，历史预检前后反映相同引用，原文可恢复', async () => {
    const { projectId, expectedGraphVersion, mediaId, text } = await seedTimelineProject()
    const created = await call(
      'history.snapshot.create',
      { projectId, expectedGraphVersion, label: '唯一轨道' },
      key()
    )
    expect(created.status).toBe('completed')
    const snapshotId = (created.data as { snapshotId: string }).snapshotId
    const precheck = () => call('history.restore.precheck', { projectId, snapshotId })
    expect((await precheck()).data).toMatchObject({
      media: { required: 1, available: 1, missing: 0 }
    })
    const result = await call('media.delete', { projectId, mediaId }, key())
    expect(result).toMatchObject({ status: 'completed', data: { referencedBySavedNodes: 1 } })
    expect(listMedia(projectId)).toHaveLength(0)
    const archive = exportProject(projectId, join(getDataDir(), 'missing.canvasbundle'))
    expect(archive.missingMediaCount).toBe(1)
    expect((await precheck()).data).toMatchObject({
      media: { required: 1, available: 0, missing: 1 }
    })
    expect(openProject(projectId)!.nodes[0].content).toEqual({ kind: 'text', text })
  })

  it('旧条目在别的项目没有素材时整批拒绝，不触发宿主、不改原条目；同项目正常复用', async () => {
    const { projectId, expectedGraphVersion, text } = await seedTimelineProject()
    const entry = await call(
      'node.library.compose',
      { projectId, expectedGraphVersion, name: '轨道', nodeIds: ['shape:tl'] },
      key()
    )
    expect(entry.status).toBe('completed')
    const entryId = (entry.data as { id: string }).id
    const before = saveWorkflowTemplateRecord(entryId)
    const target = createProject('临时目标')
    active = target.id
    const fake = createFakeHost()
    withDesktop(fake.host)
    const failed = await call(
      'node.library.insert',
      {
        projectId: target.id,
        expectedGraphVersion: openProject(target.id)!.meta.graphVersion,
        entryId
      },
      key()
    )
    expect(failed.error?.code).toBe('MEDIA_NOT_FOUND')
    expect(fake.calls).toHaveLength(0)
    expect(openProject(target.id)!.nodes).toEqual([])
    expect(listMedia(target.id)).toHaveLength(0)
    expect(saveWorkflowTemplateRecord(entryId)).toEqual(before)
    expect(openProject(projectId)!.nodes[0].content).toEqual({ kind: 'text', text })
    active = projectId
    const result = await call(
      'node.library.insert',
      { projectId, expectedGraphVersion, entryId },
      key()
    )
    expect(result.status).toBe('completed')
    expect(listMedia(projectId)).toHaveLength(1)
    expect(openProject(projectId)!.nodes.map((n) => n.content)).toEqual([
      { kind: 'text', text },
      { kind: 'text', text }
    ])
  })

  it.each(['graph.patch.propose', 'graph.patch'])(
    '%s 对跨项目、错种类、错路径、半文档及批内别名全部预拒绝，不记原文',
    async (operation) => {
      const source = await seedTimelineProject()
      const { projectId, expectedGraphVersion, text } = await seedTimelineProject()
      active = projectId
      const fake = createFakeHost()
      withDesktop(fake.host)
      const request = (ops: unknown[]) =>
        call(operation, { projectId, expectedGraphVersion, ops }, key())
      const op = { action: 'node.create', ref: 'tl', nodeType: 'timeline', x: 0, y: 0 }
      for (const invalid of [
        source.text,
        text.replace('"image"', '"video"'),
        text.replaceAll('projects/', 'moved/')
      ]) {
        expect((await request([{ ...op, text: invalid }])).error?.code).toBe('MEDIA_NOT_FOUND')
      }
      expect((await request([{ ...op, text: '{"clips":[{}]}' }])).error?.code).toBe('INVALID_INPUT')
      expect(
        (await request([op, { action: 'node.update', nodeId: 'tl', text: source.text }])).error
          ?.code
      ).toBe('MEDIA_NOT_FOUND')
      expect(
        (
          await request([
            { action: 'node.duplicate', nodeId: 'shape:tl', ref: 'tl' },
            { action: 'node.update', nodeId: 'tl', text: source.text }
          ])
        ).error?.code
      ).toBe('MEDIA_NOT_FOUND')
      expect(fake.calls).toHaveLength(0)
      expect(openProject(projectId)!.nodes).toHaveLength(1)
      const failures = events.filter(
        (e) => e.event === 'agent.access.failed' && e.attributes?.operation === operation
      )
      expect(failures).toHaveLength(6)
      expect(failures.map((e) => e.attributes.code)).toContain('MEDIA_NOT_FOUND')
      expect(JSON.stringify(failures)).not.toContain('验证素材-私密标记')
      expect(JSON.stringify(failures)).not.toContain(source.path)
    }
  )

  it('旧 CLI 仅提供 ID 时按当前项目补齐片段和引用池路径，幂等重放不新增节点', async () => {
    const { projectId, expectedGraphVersion, text, path } = await seedTimelineProject()
    active = projectId
    const fake = createFakeHost()
    withDesktop(fake.host)
    const supplied = text.replaceAll(path, '')
    const payload = {
      projectId,
      expectedGraphVersion,
      ops: [{ action: 'node.create', nodeType: 'timeline', text: supplied, x: 0, y: 0 }]
    }
    const idempotencyKey = key()
    for (let i = 0; i < 2; i++) {
      const result = await call('graph.patch', payload, idempotencyKey)
      expect(result.status).toBe('completed')
    }
    expect(payload.ops[0].text).toBe(supplied)
    expect(fake.calls).toHaveLength(1)
    const saved = openProject(projectId)!
    expect(saved.nodes).toHaveLength(2)
    expect(saved.nodes[1].content).toEqual({ kind: 'text', text })
  })

  it('预检后到宿主准入前素材被删，拒绝提交而不留下悬空的新节点', async () => {
    const { projectId, expectedGraphVersion, text, mediaId } = await seedTimelineProject()
    active = projectId
    const fake = createFakeHost()
    withDesktop({
      run: async (request, commit) => {
        await deleteMedia(mediaId, projectId)
        return fake.host.run(request, commit)
      }
    })
    const result = await call(
      'graph.patch',
      {
        projectId,
        expectedGraphVersion,
        ops: [{ action: 'node.create', nodeType: 'timeline', text, x: 0, y: 0 }]
      },
      key()
    )
    expect(fake.calls).toHaveLength(1)
    expect(result.error?.code).toBe('MEDIA_NOT_FOUND')
    expect(openProject(projectId)!.nodes).toHaveLength(1)
    expect(openProject(projectId)!.meta.graphVersion).toBe(expectedGraphVersion)
  })
})

describe('轨道线项目包与仅结构包', () => {
  it('完整项目包不把 JSON 字幕算作缺失媒体；素材双向重映射不改同名正文', async () => {
    const { projectId, mediaId, text } = await seedTimelineProject()
    const parsed = parseTimeline(text)
    if (!parsed.ok) throw new Error(parsed.reason)
    const body = '{"mediaId":"literal-text-not-an-asset"}'
    let timeline = parsed.data
    for (const [i, caption] of [body, mediaId].entries()) {
      const add = addSubtitleClip(timeline, {
        trackId: timeline.tracks[1].id,
        text: caption,
        startMs: i * 1000,
        durationMs: 1000
      })
      if (!add.ok) throw new Error(add.reason)
      timeline = add.data
    }
    const n = {
      ...node('tl', 'timeline', { text: serializeTimeline(timeline) }),
      contractVersion: 2
    }
    const saved = saveProject({ id: projectId, graph: { nodes: [n], edges: [], groups: [] } })!
    const fileName = 'timeline.canvasbundle'
    const exported = await call(
      'project.export',
      { projectId, expectedGraphVersion: saved.graphVersion, fileName },
      key()
    )
    expect(exported.status).toBe('completed')
    const imported = await call('project.import', { filePath: fileName }, key())
    expect(imported).toMatchObject({
      status: 'completed',
      data: { missingMediaCount: 0, mediaCount: 1 }
    })
    const targetId = (imported.data as { meta: { id: string } }).meta.id
    const asset = listMedia(targetId)[0]
    expect(asset.id).not.toBe(mediaId)
    const content = openProject(targetId)!.nodes[0].content
    if (content.kind !== 'text') throw new Error('缺少轨道文档')
    const target = parseTimeline(content.text)
    if (!target.ok) throw new Error(target.reason)
    const identity = { mediaId: asset.id, mediaPath: asset.path }
    expect(target.data.clips.find((c) => c.kind === 'image')).toMatchObject(identity)
    expect(target.data.references).toMatchObject([identity])
    expect(target.data.clips.filter((c) => c.kind === 'subtitle').map((c) => c.text)).toEqual([
      body,
      mediaId
    ])
  })

  it('结构包不生成丢失片段 ID 的坏轨道，旧坏包导入前拒绝；空轨和独立字幕仍可往返', async () => {
    const { projectId } = await seedTimelineProject()
    const fileName = 'timeline.canvasflow'
    const path = join(getDataDir(), 'agent-exports', fileName)
    const rejected = {
      code: 'PACKAGE_CONTENT_INVALID',
      detail: 'structure.timeline-use-canvasbundle'
    }
    const failExport = await call('project.exportStructure', { projectId, fileName }, key())
    expect(failExport.error).toMatchObject(rejected)
    expect(existsSync(path)).toBe(false)
    const data = createEmptyTimeline()
    const caption = addSubtitleClip(data, {
      trackId: data.tracks[1].id,
      startMs: 700,
      text: '保留字幕'
    })
    if (!caption.ok) throw new Error(caption.reason)
    const text = serializeTimeline(caption.data)
    const n = { ...node('tl', 'timeline', { text }), contractVersion: 3 }
    const snapshot = timelineSnapshot(n.id, text)
    saveProject({
      id: projectId,
      graph: { nodes: [n], edges: [], groups: [] },
      tldrawSnapshot: snapshot
    })
    expect((await call('project.exportStructure', { projectId, fileName }, key())).status).toBe(
      'completed'
    )
    const imported = await call('project.importStructure', { filePath: fileName }, key())
    expect(imported.status).toBe('completed')
    const id = (imported.data as { meta: { id: string } }).meta.id
    const restored = JSON.stringify(openProject(id)!.tldrawSnapshot)
    expect(restored).toContain('保留字幕')
    const old = JSON.parse(readFileSync(path, 'utf8'))
    const damaged = {
      ...caption.data,
      clips: [{ id: 'orphan', trackId: data.tracks[0].id, kind: 'image' }]
    }
    old.tldrawSnapshot.store[n.id].props.text = JSON.stringify(damaged)
    writeFileSync(path, JSON.stringify(old))
    const failImport = await call('project.importStructure', { filePath: fileName }, key())
    expect(failImport.error).toMatchObject(rejected)
    expect(openProject(projectId)!.nodes[0].content).toEqual({ kind: 'text', text })
  })
})

describe('official default flow parity', () => {
  it('lists official entries across pages, keeps version-bound local edits, then hides them locally', async () => {
    const flows = listOfficialFlowTemplates()
    expect(flows).toHaveLength(11)
    const listed = await call('node.library.list', { source: 'official', offset: 4, limit: 2 })
    expect(listed.data).toMatchObject({ total: 11, items: flows.slice(4, 6).map(f => ({
      id: f.id, source: 'official', templateVersion: f.version
    })) })
    const pick = flows[0]
    expect((await call('node.library.search', { source:'official', query:pick.name })).data)
      .toMatchObject({items:[{id:pick.id,source:'official',templateVersion:pick.version}]})
    expect((await call('node.library.search', { source: 'personal' })).data)
      .toEqual({total:0, items:[]})
    expect((await call('node.library.list', {})).data).toMatchObject({total:flows.length})
    expect((await call('node.library.update', { entryId: pick.id, name: '本机官方改名' }, key())).data)
      .toMatchObject({ name: '本机官方改名' })
    expect(getWorkflowTemplate(pick.id)).toMatchObject({ name: '本机官方改名' })
    const localContent = updateWorkflowTemplateContent(pick.id, {
      nodes: [{ ...pick.nodes[0]!, title: '本机内部节点' }], edges: [], nodeCount: 1
    })
    expect(localContent).toMatchObject({ name: '本机官方改名', nodes: [{ title: '本机内部节点' }] })
    expect(renameWorkflowTemplate(pick.id, '二次改名')).toMatchObject({ name: '二次改名' })
    expect((await call('node.library.get', {entryId:pick.id})).data)
      .toMatchObject({name:'二次改名', impact:{nodeCount:1,edgeCount:0}})
    const duplicate = await call('node.library.duplicate', { entryId: pick.id }, key())
    expect(duplicate.data).toMatchObject({ name: '二次改名副本', nodeCount: 1 })
    const duplicateId = (duplicate.data as { id: string }).id
    expect(getWorkflowTemplate(duplicateId)).toMatchObject({ name: '二次改名副本' })
    expect((await call('node.library.search', { source:'personal' })).data)
      .toMatchObject({ total: 1, items: [{ id: duplicateId, source: 'personal' }] })
    expect((await call('node.library.delete', { entryId:pick.id }, key())).data)
      .toEqual({ entryId: pick.id, deleted: true })
    expect((await call('node.library.get', {entryId:pick.id})).error?.code).toBe('NOT_FOUND')
    expect(listWorkflowTemplates().some(entry => entry.id === pick.id)).toBe(false)
    expect(renameWorkflowTemplate(pick.id, '不得复活')).toBeNull()
    expect(updateWorkflowTemplateContent(pick.id, {
      nodes: pick.nodes, edges: pick.edges, nodeCount: pick.nodeCount
    })).toBeNull()
    expect(deleteWorkflowTemplate(pick.id)).toBe(false)
    // The personal duplicate remains available after hiding its official source.
    expect(deleteWorkflowTemplate(duplicateId)).toBe(true)
  })

  it('铺开固定版本需要当前画布，重放同一请求不重复创建，也不改原版本', async () => {
    const { publishCompositeVersion, getVerifiedCompositeVersion } = await import('../src/main/store/composite.repo')
    const { record } = await publishCompositeVersion(publishedTextFlow())
    withDesktop(createFakeHost().host)
    const project = createProject('展开')
    const input = {
      projectId: project.id, expectedGraphVersion: openProject(project.id)!.meta.graphVersion,
      capabilityId: record.capabilityId, version: record.version, x: 400, y: 200
    }
    expect((await call('composite.expand', input, key())).error?.code).toBe('ACTIVE_PROJECT_REQUIRED')
    active = project.id
    const requestKey = key()
    const result = await call('composite.expand', input, requestKey)
    expect(result.status, JSON.stringify(result.error)).toBe('completed')
    expect(result.data).toMatchObject({ saved: true, applied: { nodeCreated: 1 }, version: '1.0' })
    expect((await call('composite.expand', input, requestKey)).data).toEqual(result.data)
    expect((await call('composite.expand', input, key())).error?.code).toBe('REVISION_CONFLICT')
    expect(openProject(project.id)!.nodes).toMatchObject([{ type: 'text', x: 420, y: 230 }])
    expect(getVerifiedCompositeVersion(record.capabilityId, record.version)?.contentHash).toBe(record.contentHash)
  })

  it('copies all official blueprints into individual open canvases; rereads topology and replays without running', async () => {
    const host=createFakeHost()
    withDesktop(host.host)
    for (const template of listOfficialFlowTemplates()) {
      const project=createProject(template.name)
      const args={projectId:project.id, expectedGraphVersion:openProject(project.id)!.meta.graphVersion,
        entryId:template.id, x:510, y:290}
      const closed=await call('node.library.insert', args, key())
      expect(closed.error?.code).toBe('ACTIVE_PROJECT_REQUIRED')
      active=project.id
      const detail=await call('node.library.get', {entryId:template.id})
      expect(detail.data).toMatchObject({source:'official',templateVersion:template.version,
        impact:{nodeCount:template.nodes.length,edgeCount:template.edges.length},edges:template.edges})
      const requestKey=key()
      const result=await call('node.library.insert', args, requestKey)
      expect(result.status, template.id+':'+JSON.stringify(result.error)).toBe('completed')
      expect(result.data).toMatchObject({saved:true, skippedEdges:0,media:[],
        applied:{nodeCreated:template.nodes.length, edgeCreated:template.edges.length}})
      expect((await call('node.library.insert', args, requestKey)).data).toEqual(result.data)
      const saved=openProject(project.id)!
      expect(saved.nodes.map(n=>[n.type,n.title,n.x,n.y,n.exec.status])).toEqual(
        template.nodes.map(n=>[n.nodeType,n.title,510+n.dx,290+n.dy,'idle']))
      const ids=saved.nodes.map(n=>n.id)
      expect(saved.edges.map(e=>[ids.indexOf(e.from.nodeId),ids.indexOf(e.to.nodeId),e.from.portId,e.to.portId])).toEqual(
        template.edges.map(e=>[e.fromIdx,e.toIdx,e.fromPort,e.toPort]))
      expect(getWorkflowTemplate(template.id)).toMatchObject({ id: template.id, version: template.version })
      expect(listMedia(project.id)).toHaveLength(0)
    }
    expect(host.calls.map(request=>request.action)).toEqual(Array(11).fill('graph-patch'))
  })
})
