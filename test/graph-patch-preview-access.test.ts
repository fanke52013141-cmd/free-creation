import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { closeDb, getDb } from '../src/main/store/db'
import type { CanvasEdge, CanvasNode } from '../src/shared/types'
import * as projects from '../src/main/store/projects.repo'
import {
  buildGraphPatchPreview,
  precheckGraphPatchOps,
  getGraphPatchPreview,
  listGraphPatchPreviews,
  saveGraphPatchPreview,
  updateGraphPatchPreviewState
} from '../src/main/agent-access/graph-patch-preview'
import { LocalAccessService } from '../src/main/agent-access/service'
import type { AccessDesktop } from '../src/main/agent-access/desktop'
import * as licenseGate from '../src/main/security/license/gate'

describe('graph.patch.propose / confirm / discard (方案 A 全节点幽灵预览与人工确认)', () => {
  let dataDir: string
  const originalDataDir = process.env.CANVAS_DATA_DIR

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'canvas-patch-preview-'))
    process.env.CANVAS_DATA_DIR = dataDir
    getDb()
    vi.spyOn(licenseGate, 'assertLicenseActive').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    closeDb()
    if (originalDataDir === undefined) delete process.env.CANVAS_DATA_DIR
    else process.env.CANVAS_DATA_DIR = originalDataDir
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('denies invalid configuration before presenting a misleading preview', () => {
    const project = projects.createProject('cfg')
    const currentFile = projects.openProject(project.id)!
    const r = precheckGraphPatchOps({currentFile, ops: [
      {action: 'node.create', ref: 'a', nodeType: 'ai-process', x: 0, y: 0, config: {temperature: 0.7}},
      {action: 'node.update', nodeId: 'a', config: {temperature: 3}}
    ]})
    expect(r).toMatchObject({ok: false, issue: {code:'CONFIG_INVALID', detail: expect.stringContaining('temperature')}})
    expect(listGraphPatchPreviews(getDb(), project.id)).toHaveLength(0)
  })

  it('builds and persists ghost preview across all node types including ai-process/video/silence-trim', () => {
    const meta = projects.createProject('方案A预览测试')
    const file = projects.openProject(meta.id)!
    const preview = buildGraphPatchPreview({
      projectId: meta.id,
      name: '短片生产链',
      expectedGraphVersion: file.meta.graphVersion,
      autoLayout: true,
      ops: [
        { action: 'node.create', ref: 'script', nodeType: 'ai-process', title: '写脚本', x: 0, y: 0 },
        { action: 'node.create', ref: 'vid', nodeType: 'video', title: '生视频', x: 100, y: 0 },
        { action: 'node.create', ref: 'trim', nodeType: 'silence-trim', title: '去气口', x: 200, y: 0 },
        {
          action: 'edge.create',
          from: { nodeId: 'script', portId: 'out-text' },
          to: { nodeId: 'vid', portId: 'in-text' }
        }
      ],
      currentFile: file
    })

    expect(preview.nodes).toHaveLength(3)
    expect(preview.edges).toHaveLength(1)
    expect(preview.edges[0].from.nodeId).toBe('preview:script')
    expect(preview.edges[0].to.nodeId).toBe('preview:vid')
    expect(preview.summary).toEqual({
      nodeCreated: 3,
      nodeUpdated: 0,
      nodeDeleted: 0,
      edgeCreated: 1,
      edgeDeleted: 0
    })
    expect(preview.updatedNodeIds).toEqual([])
    expect(preview.deletedNodeIds).toEqual([])

    const diffPreview = buildGraphPatchPreview({
      projectId: meta.id,
      expectedGraphVersion: file.meta.graphVersion,
      autoLayout: false,
      ops: [
        { action: 'node.update', nodeId: 'shape:existing-a', title: '改标题' },
        { action: 'node.update', nodeId: 'shape:existing-b', text: '准备删掉前先改' },
        { action: 'node.delete', nodeId: 'shape:existing-b' }
      ],
      currentFile: file
    })
    expect(diffPreview.updatedNodeIds).toEqual(['shape:existing-a'])
    expect(diffPreview.deletedNodeIds).toEqual(['shape:existing-b'])

    const db = getDb()
    saveGraphPatchPreview(db, preview)
    expect(getGraphPatchPreview(db, meta.id, preview.buildId)?.name).toBe('短片生产链')
    expect(listGraphPatchPreviews(db, meta.id)).toHaveLength(1)

    const committed = updateGraphPatchPreviewState(db, meta.id, preview.buildId, 'committed')
    expect(committed?.state).toBe('committed')
    // 已提交的预览不可被回退为 discarded
    const afterDiscard = updateGraphPatchPreviewState(db, meta.id, preview.buildId, 'discarded')
    expect(afterDiscard?.state).toBe('committed')
  })

  it('enforces zero mutation on propose, BL-01 human gate on confirm, and idempotent discard', async () => {
    const meta = projects.createProject('外部人工门禁测试')
    const runSpy = vi.fn()
    const askSpy = vi.fn()
    const desktop: AccessDesktop = {
      ask: askSpy,
      run: runSpy
    } as unknown as AccessDesktop

    const service = new LocalAccessService({
      dataDirectory: dataDir,
      appVersion: '1.0.0',
      instanceId: 'test-instance',
      exportDirectory: join(dataDir, 'exports'),
      activeProjectId: () => meta.id,
      desktop
    })

    // 1. propose: zero mutation to canvas, returns previewId
    const proposed = await service.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      expectedDataStoreId: service.dataStoreId,
      requestId: randomUUID(),
      idempotencyKey: `${Date.now()}:${randomUUID()}`,
      operationId: 'graph.patch.propose',
      input: {
        projectId: meta.id,
        expectedGraphVersion: meta.graphVersion,
        name: '文案转图',
        autoLayout: true,
        ops: [
          { action: 'node.create', ref: 't1', nodeType: 'text', title: '输入文案', x: 0, y: 0, text: 'hello' },
          { action: 'node.create', ref: 'img1', nodeType: 'image-gen', title: '生图', x: 400, y: 0 },
          {
            action: 'edge.create',
            from: { nodeId: 't1', portId: 'out-text' },
            to: { nodeId: 'img1', portId: 'in-text' }
          }
        ]
      }
    })
    expect(proposed.status, JSON.stringify(proposed)).toBe('completed')
    expect(runSpy).not.toHaveBeenCalled()
    const previewId = (proposed.data as { previewId: string }).previewId
    expect(previewId).toMatch(/^patch:/)

    // 2. confirm denied by human -> HUMAN_DENIED & zero desktop.run side effects
    askSpy.mockResolvedValueOnce({ authorized: false, code: 'HUMAN_DENIED' })
    const denied = await service.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      expectedDataStoreId: service.dataStoreId,
      requestId: randomUUID(),
      idempotencyKey: `${Date.now()}:${randomUUID()}`,
      operationId: 'graph.patch.confirm',
      input: { projectId: meta.id, previewId }
    })
    expect(denied.status).toBe('failed')
    expect(denied.error?.code).toBe('HUMAN_DENIED')
    expect(runSpy).not.toHaveBeenCalled()
    expect(getGraphPatchPreview(getDb(), meta.id, previewId)?.state).toBe('preview')

    // 3. discard -> transitions to discarded; subsequent confirm rejected
    const discarded = await service.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      expectedDataStoreId: service.dataStoreId,
      requestId: randomUUID(),
      idempotencyKey: `${Date.now()}:${randomUUID()}`,
      operationId: 'graph.patch.discard',
      input: { projectId: meta.id, previewId }
    })
    expect(discarded.status).toBe('completed')
    expect((discarded.data as { state: string }).state).toBe('discarded')

    const confirmDiscarded = await service.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      expectedDataStoreId: service.dataStoreId,
      requestId: randomUUID(),
      idempotencyKey: `${Date.now()}:${randomUUID()}`,
      operationId: 'graph.patch.confirm',
      input: { projectId: meta.id, previewId }
    })
    expect(confirmDiscarded.status).toBe('failed')
    expect(confirmDiscarded.error?.code).toBe('INVALID_INPUT')
  })

  it('native confirmation names the exact removed connection; denying leaves the graph unchanged', async () => {
    const meta = projects.createProject('确认删线')
    const node = (id: string, title: string): CanvasNode => ({
      id, title, type: 'text', contractVersion: 1, x: 0, y: 0, w: 340, h: 300,
      ports: [{ id: 'out-text', dir: 'out', type: 'text', name: '正文' }],
      params: {}, content: { kind: 'text', text: '测试' }, exec: { status: 'idle' },
      meta: { source: 'input', createdAt: 0 }
    })
    const nodes = [node('shape:old', '创意原稿'), node('shape:next', '提炼标题')]
    const edges: CanvasEdge[] = [{
      id: 'shape:edge', from: { nodeId: 'shape:old', portId: 'out-text' },
      to: { nodeId: 'shape:next', portId: 'in-text' }
    }]
    const saved = projects.saveProject({ id: meta.id, graph: { nodes, edges, groups: [] } })!
    const ask = vi.fn().mockResolvedValue({ authorized: false, code: 'HUMAN_DENIED' })
    const run = vi.fn()
    const service = new LocalAccessService({
      dataDirectory: dataDir, appVersion: '1.0.0', instanceId: 'node-deletion-proof',
      exportDirectory: join(dataDir, 'exports'), activeProjectId: () => meta.id,
      desktop: { ask, run } as unknown as AccessDesktop
    })
    const request = {
      apiVersion: 1, operationVersion: 1, expectedDataStoreId: service.dataStoreId
    } as const
    const proposal = await service.dispatch({
      ...request, requestId: randomUUID(), idempotencyKey: `${Date.now()}:${randomUUID()}`, operationId: 'graph.patch.propose',
      input: { projectId: meta.id, name: '整理一下', expectedGraphVersion: saved.graphVersion,
        ops: [{ action: 'edge.delete', edgeId: edges[0].id }] }
    })
    expect(proposal.status, JSON.stringify(proposal)).toBe('completed')
    const previewId = (proposal.data as { previewId: string }).previewId
    const savedPreview = getGraphPatchPreview(getDb(), meta.id, previewId)!
    expect(savedPreview.summary.edgeDeleted).toBe(1)
    expect(savedPreview.deletionImpact?.edges[0].id).toEqual(edges[0].id)
    const denied = await service.dispatch({
      ...request, requestId: randomUUID(), idempotencyKey: `${Date.now()}:${randomUUID()}`, operationId: 'graph.patch.confirm',
      input: { projectId: meta.id, previewId }
    })
    expect(denied.error?.code).toBe('HUMAN_DENIED')
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask.mock.calls[0][0].confirmMessage).toContain('删除 1 条连线')
    expect(ask.mock.calls[0][0].confirmMessage).toContain('创意原稿 / 正文 → 提炼标题 / in-text')
    expect(run).not.toHaveBeenCalled()
    expect(projects.openProject(meta.id)?.edges).toEqual(edges)
    // Cascading node deletion counts the same existing edge, once, before applying anything.
    const cascade = buildGraphPatchPreview({
      projectId: meta.id, expectedGraphVersion: saved.graphVersion, autoLayout: false,
      currentFile: projects.openProject(meta.id)!,
      ops: [{ action: 'node.delete', nodeId: nodes[0].id }]
    })
    expect(cascade.summary).toMatchObject({ nodeDeleted: 1, edgeDeleted: 1 })
    expect(cascade.deletionImpact?.edges[0].id).toBe(edges[0].id)
  })

  it('rejects bad ports, incompatible edges, invalid code config, and cycles during propose, and checks graphVersion before asking human on confirm', async () => {
    const meta = projects.createProject('提案预检与版本门禁测试')
    const runSpy = vi.fn()
    const askSpy = vi.fn()
    const desktop: AccessDesktop = {
      ask: askSpy,
      run: runSpy
    } as unknown as AccessDesktop

    const service = new LocalAccessService({
      dataDirectory: dataDir,
      appVersion: '1.0.0',
      instanceId: 'test-instance',
      exportDirectory: join(dataDir, 'exports'),
      activeProjectId: () => meta.id,
      desktop
    })

    // 1. 不存在的端口（如 video.in-first-frame）应在 propose 阶段即拦截并列出合法端口
    const badPort = await service.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      expectedDataStoreId: service.dataStoreId,
      requestId: randomUUID(),
      idempotencyKey: `${Date.now()}:${randomUUID()}`,
      operationId: 'graph.patch.propose',
      input: {
        projectId: meta.id,
        expectedGraphVersion: meta.graphVersion,
        ops: [
          { action: 'node.create', ref: 'img', nodeType: 'image-gen', x: 0, y: 0 },
          { action: 'node.create', ref: 'vid', nodeType: 'video', x: 400, y: 0 },
          {
            action: 'edge.create',
            from: { nodeId: 'img', portId: 'out-image' },
            to: { nodeId: 'vid', portId: 'in-first-frame' }
          }
        ]
      }
    })
    expect(badPort.status).toBe('failed')
    expect(badPort.error?.code).toBe('EDGE_PORT_INVALID')
    expect(badPort.error?.detail).toContain('in-images')

    // 2. 类型不兼容（text -> image-crop.in-image）
    const incompatible = await service.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      expectedDataStoreId: service.dataStoreId,
      requestId: randomUUID(),
      idempotencyKey: `${Date.now()}:${randomUUID()}`,
      operationId: 'graph.patch.propose',
      input: {
        projectId: meta.id,
        expectedGraphVersion: meta.graphVersion,
        ops: [
          { action: 'node.create', ref: 't', nodeType: 'text', x: 0, y: 0 },
          { action: 'node.create', ref: 'c', nodeType: 'image-crop', x: 400, y: 0 },
          {
            action: 'edge.create',
            from: { nodeId: 't', portId: 'out-text' },
            to: { nodeId: 'c', portId: 'in-image' }
          }
        ]
      }
    })
    expect(incompatible.status).toBe('failed')
    expect(incompatible.error?.code).toBe('EDGE_INCOMPATIBLE')

    // 3. code 节点非法配置应在 propose 阶段拦截
    const badCode = await service.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      expectedDataStoreId: service.dataStoreId,
      requestId: randomUUID(),
      idempotencyKey: `${Date.now()}:${randomUUID()}`,
      operationId: 'graph.patch.propose',
      input: {
        projectId: meta.id,
        expectedGraphVersion: meta.graphVersion,
        ops: [
          {
            action: 'node.create',
            ref: 'c',
            nodeType: 'code',
            x: 0,
            y: 0,
            config: { source: 'return 1', params: [{ name: 'p', type: 'not-a-valid-type' }] }
          }
        ]
      }
    })
    expect(badCode.status).toBe('failed')
    expect(badCode.error?.code).toBe('CONFIG_INVALID')

    // 4. 成环边应在 propose 阶段拦截
    const cyclic = await service.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      expectedDataStoreId: service.dataStoreId,
      requestId: randomUUID(),
      idempotencyKey: `${Date.now()}:${randomUUID()}`,
      operationId: 'graph.patch.propose',
      input: {
        projectId: meta.id,
        expectedGraphVersion: meta.graphVersion,
        ops: [
          { action: 'node.create', ref: 'a', nodeType: 'processor', x: 0, y: 0 },
          { action: 'node.create', ref: 'b', nodeType: 'processor', x: 400, y: 0 },
          { action: 'edge.create', from: { nodeId: 'a', portId: 'out-value' }, to: { nodeId: 'b', portId: 'in-value' } },
          { action: 'edge.create', from: { nodeId: 'b', portId: 'out-value' }, to: { nodeId: 'a', portId: 'in-value' } }
        ]
      }
    })
    expect(cyclic.status).toBe('failed')
    expect(cyclic.error?.code).toBe('EDGE_CYCLE')

    // 5. 合法 propose 后画布版本变更 -> confirm 必须在弹窗前返回 REVISION_CONFLICT（不打扰用户）
    const okPropose = await service.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      expectedDataStoreId: service.dataStoreId,
      requestId: randomUUID(),
      idempotencyKey: `${Date.now()}:${randomUUID()}`,
      operationId: 'graph.patch.propose',
      input: {
        projectId: meta.id,
        expectedGraphVersion: meta.graphVersion,
        ops: [{ action: 'node.create', ref: 't', nodeType: 'text', x: 0, y: 0, text: 'ok' }]
      }
    })
    expect(okPropose.status).toBe('completed')
    const okPreviewId = (okPropose.data as { previewId: string }).previewId
    projects.saveProject({ id: meta.id, expectedGraphVersion: meta.graphVersion })

    const staleConfirm = await service.dispatch({
      apiVersion: 1,
      operationVersion: 1,
      expectedDataStoreId: service.dataStoreId,
      requestId: randomUUID(),
      idempotencyKey: `${Date.now()}:${randomUUID()}`,
      operationId: 'graph.patch.confirm',
      input: { projectId: meta.id, previewId: okPreviewId }
    })
    expect(staleConfirm.status).toBe('failed')
    expect(staleConfirm.error?.code).toBe('REVISION_CONFLICT')
    expect(staleConfirm.error?.currentGraphVersion).toBe(meta.graphVersion + 1)
    expect(askSpy).not.toHaveBeenCalled()
  })
})
