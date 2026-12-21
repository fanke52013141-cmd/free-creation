import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  canvasHistoryKey,
  projectCanvasRestoreTarget,
  type CanvasHistoryDocument
} from '../src/shared/history-restore'
import { createProject, openProject, saveProject } from '../src/main/store/projects.repo'
import {
  captureCanvasHistoryInPlace,
  createCanvasRestoreService
} from '../src/main/store/canvas-restore.repo'
import { closeDb, getProjectsDir } from '../src/main/store/db'
import { readHistorySnapshot, listHistorySnapshots } from '../src/main/store/workspace-state.repo'

// Node Vitest has no Electron binary; retain real repository, native SQLite and filesystem.
vi.mock('electron', () => ({ app: undefined }))

const oldDataDir = process.env.CANVAS_DATA_DIR
let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'canvas-history-in-place-'))
  process.env.CANVAS_DATA_DIR = dir
})
afterEach(() => {
  closeDb()
  if (oldDataDir === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = oldDataDir
  rmSync(dir, { recursive: true, force: true })
})

function document(title: string, mediaId?: string): CanvasHistoryDocument {
  return {
    snapshot: {
      store: {
        'shape:node': {
          id: 'shape:node',
          typeName: 'shape',
          type: 'node-card',
          props: { nodeType: mediaId ? 'image' : 'text', title, ...(mediaId ? { mediaId } : {}) }
        }
      }
    },
    graph: {
      nodes: [{ id: 'shape:node', type: mediaId ? 'image' : 'text', title }],
      edges: [],
      groups: []
    }
  }
}

function setup(target = document('旧稿')) {
  const { id: projectId } = createProject('恢复')
  const current = document('新稿')
  const currentSave = saveProject({
    id: projectId,
    graph: current.graph,
    tldrawSnapshot: current.snapshot,
    expectedGraphVersion: 0
  })!
  const version = currentSave.graphVersion
  const targetRecord = captureCanvasHistoryInPlace({ projectId, label: '旧稿', current: target })
  let active: string | null = projectId
  const service = createCanvasRestoreService(() => active)
  const preview = () => service.preview({ projectId, snapshotId: targetRecord.id, current }, 1)
  const close = () => {
    active = null
  }
  return { projectId, version, current, targetRecord, service, preview, close }
}

describe('画布原位恢复存储', () => {
  it('只预览不写、恢复后校验并重开读取同一回执；回滚点保存原图', () => {
    const { projectId, version, targetRecord, service, preview } = setup()
    const plan = preview()
    expect(plan.preview.changes.nodes.modified).toEqual({
      count: 1,
      examples: [{ id: 'shape:node', label: '旧稿' }]
    })
    expect(openProject(projectId)?.meta.graphVersion).toBe(version)
    expect(listHistorySnapshots(projectId)).toHaveLength(1)
    expect(() =>
      service.commit({ projectId, restoreId: plan.restoreId, expectedGraphVersion: version }, 2)
    ).toThrow(/过期/)
    const input = { projectId, restoreId: plan.restoreId, expectedGraphVersion: version }
    const result = service.commit(input, 1)
    expect(result).toMatchObject({
      outcome: 'applied',
      graphVersion: version + 1,
      snapshotId: targetRecord.id
    })
    expect(service.commit(input, 1)).toEqual(result)
    expect(openProject(projectId)?.nodes[0].title).toBe('旧稿')
    expect(
      readHistorySnapshot(projectId, result.checkpointSnapshotId!)?.graph?.nodes[0]
    ).toMatchObject({ title: '新稿' })
    closeDb()
    expect(createCanvasRestoreService(() => projectId).read(input)).toEqual(result)
  })

  it('拒绝旧预览与项目切换，不创建检查点', () => {
    const { projectId, version, service, preview, close } = setup()
    const plan = preview()
    const newer = document('确认期间新编辑')
    const persisted = saveProject({
      id: projectId,
      expectedGraphVersion: version,
      graph: newer.graph,
      tldrawSnapshot: newer.snapshot
    })!
    expect(() =>
      service.commit(
        { projectId, restoreId: plan.restoreId, expectedGraphVersion: persisted.graphVersion },
        1
      )
    ).toThrow(/改动/)
    expect(listHistorySnapshots(projectId)).toHaveLength(1)
    expect(openProject(projectId)?.nodes[0].title).toBe('确认期间新编辑')
    close()
    expect(preview).toThrow(/切换/)
  })

  it('素材目录不包含实际目标文件时禁止提交', () => {
    const { projectId, version, service, preview } = setup(document('素材版本', 'absent'))
    const plan = preview()
    expect(plan.preview.media.missing).toEqual(['absent'])
    expect(() =>
      service.commit({ projectId, restoreId: plan.restoreId, expectedGraphVersion: version }, 1)
    ).toThrow(/素材文件缺失/)
    expect(listHistorySnapshots(projectId)).toHaveLength(1)
    expect(openProject(projectId)?.meta.graphVersion).toBe(version)
  })

  it('正式写失败报告原图未写入，检查点仍可核验', () => {
    const { projectId, version, service, preview } = setup()
    const plan = preview()
    mkdirSync(join(getProjectsDir(), projectId, 'project.json.tmp'))
    const receipt = service.commit(
      { projectId, restoreId: plan.restoreId, expectedGraphVersion: version },
      1
    )
    expect(receipt).toMatchObject({ outcome: 'not-applied', graphVersion: version })
    expect(openProject(projectId)?.nodes[0].title).toBe('新稿')
    expect(readHistorySnapshot(projectId, receipt.checkpointSnapshotId!)).not.toBeNull()
  })

  it('预览和落盘保留新聊天与当前交付，不复活已移除节点的聊天或任务', () => {
    const { id: projectId } = createProject('恢复：聊天不回滚')
    const chat = (title: string, body: string, exec: string, meta: object = {}) => ({
      type: 'node-card',
      props: { nodeType: 'chat', title, text: body, exec },
      meta
    })
    const current = {
      snapshot: {
        store: {
          'shape:kept': chat('新布局', '最新聊天', 'success', {
            nodeResult: '最新产出',
            nodeRunHistory: [{ runId: 'current-run' }]
          })
        }
      },
      graph: {
        nodes: [
          {
            id: 'shape:kept',
            type: 'chat',
            title: '新布局',
            content: { kind: 'text', text: '最新聊天' },
            exec: { status: 'success' }
          }
        ],
        edges: [],
        groups: []
      }
    }
    const old = {
      snapshot: {
        store: {
          'shape:kept': chat('旧布局', '旧聊天', 'running', {
            nodeResult: '旧产出',
            agentTaskId: 'historic-task'
          }),
          'shape:recreated': chat('恢复卡片', '已删除会话', 'queued', {
            nodeRun: { runId: 'historic-run' }
          })
        }
      },
      graph: {
        nodes: [
          {
            id: 'shape:kept',
            type: 'chat',
            title: '旧布局',
            content: { kind: 'text', text: '旧聊天' },
            exec: { status: 'running' }
          },
          {
            id: 'shape:recreated',
            type: 'chat',
            title: '恢复卡片',
            content: { kind: 'text', text: '已删除会话' },
            exec: { status: 'queued' }
          }
        ],
        edges: [],
        groups: []
      }
    }
    const { graphVersion } = saveProject({
      id: projectId,
      graph: current.graph,
      tldrawSnapshot: current.snapshot,
      expectedGraphVersion: 0
    })!
    const snap = captureCanvasHistoryInPlace({ projectId, label: '原布局', current: old })
    const restore = createCanvasRestoreService(() => projectId)
    const plan = restore.preview({ projectId, snapshotId: snap.id, current }, 1)
    const effective = projectCanvasRestoreTarget(current, old)
    expect(plan.target).toEqual(effective)
    expect(plan.target.snapshot).toMatchObject({
      store: {
        'shape:kept': {
          props: { title: '旧布局', text: '最新聊天', exec: 'success' },
          meta: {
            nodeResult: '最新产出',
            nodeRunHistory: [{ runId: 'current-run' }]
          }
        },
        'shape:recreated': { props: { text: '', exec: 'idle' }, meta: {} }
      }
    })
    expect(JSON.stringify(plan.target)).not.toMatch(/旧聊天|旧产出|已删除会话|historic-/)
    expect(
      restore.commit(
        { projectId, restoreId: plan.restoreId, expectedGraphVersion: graphVersion },
        1
      ).outcome
    ).toBe('applied')
    const file = openProject(projectId)!
    expect(file.tldrawSnapshot).toEqual(effective.snapshot)
    expect(file.nodes).toEqual(effective.graph.nodes)
  })

  it('原图素材引用保留，旧视频生成任务不会被重新挂载', () => {
    const old = {
      snapshot: {
        store: {
          'shape:source': {
            type: 'node-card',
            props: { nodeType: 'image', mediaId: 'intentional-source', exec: 'idle' }
          },
          'shape:video': {
            type: 'node-card',
            props: {
              nodeType: 'video',
              mediaId: 'historic-output',
              config: JSON.stringify({ taskId: 'historic-task', prompt: '保留配置' }),
              exec: 'success'
            }
          }
        }
      },
      graph: { nodes: [{ id: 'shape:source' }, { id: 'shape:video' }], edges: [], groups: [] }
    }
    const next = projectCanvasRestoreTarget(document('现稿'), old)
    expect(next.snapshot).toMatchObject({
      store: {
        'shape:source': { props: { mediaId: 'intentional-source' } },
        'shape:video': {
          props: { mediaId: '', exec: 'idle', config: JSON.stringify({ prompt: '保留配置' }) }
        }
      }
    })
  })

  it('空白节点流配置可以查看，不会被当成损坏的已发布引用', () => {
    const target = document('尚未设置')
    const canvas = target.snapshot as {
      store: { 'shape:node': { props: Record<string, unknown> } }
    }
    canvas.store['shape:node'].props = { title: '尚未设置', nodeType: 'composite', config: ' { } ' }
    const { preview } = setup(target)
    expect(preview().preview.targetNodes).toBe(1)
  })

  it('不把视口和派生时间认作编辑', () => {
    const a = document('同稿')
    const b = {
      snapshot: { store: { ...(a.snapshot as { store: object }).store, 'camera:x': { x: 70 } } },
      graph: {
        nodes: [{ id: 'shape:node', type: 'text', title: '同稿', meta: { createdAt: 30 } }],
        edges: [],
        groups: []
      }
    }
    const withClock = {
      ...a,
      graph: {
        ...a.graph,
        nodes: [{ id: 'shape:node', type: 'text', title: '同稿', meta: { createdAt: 10 } }]
      }
    }
    expect(canvasHistoryKey(b)).toBe(canvasHistoryKey(withClock))
  })
})
