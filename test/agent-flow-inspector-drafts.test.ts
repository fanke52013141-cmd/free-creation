import { describe, expect, it, vi } from 'vitest'
import type { Editor } from 'tldraw'
import type { FlowAgentCollaborationView } from '../src/shared/agent-flow/desktop-tasks'
import {
  DEFAULT_AGENT_NODE_CONFIG, DEFAULT_REVIEW_NODE_CONFIG, DEFAULT_STATE_NODE_CONFIG
} from '../src/shared/agent-flow/node-contracts'
import type { NodeCardShape } from '../src/renderer/src/canvas/NodeCardShape'
import {
  migrateLegacyFlowTestInputs, readFlowTestDrafts, removeLegacyFlowTestInputs, writeFlowTestDraft
} from '../src/renderer/src/canvas/flow-test-input-drafts'
import {
  collaborationDraftScope, collaborationRefKey, setCollaborationEdit
} from '../src/renderer/src/canvas/collaboration-drafts'
import { fitNodeBesidePanel } from '../src/renderer/src/canvas/side-panel-location'
import { formatRunDiagnosticTime } from '../src/renderer/src/canvas/run-time-format'

const legacy = {
  'in-text': { type: 'text', value: '旧测试稿' },
  'in-image': { type: 'image', value: 'isolated-image-id' }
}
const record = (nodeType: string, formal: unknown): NodeCardShape => ({
  id: ('shape:' + nodeType) as NodeCardShape['id'], typeName: 'shape', type: 'node-card',
  props: { nodeType, config: JSON.stringify(formal) }
} as NodeCardShape)
const configs = [
  ['agent', { ...DEFAULT_AGENT_NODE_CONFIG, role: 'coordinator', interactionMode: 'autonomous', maxSteps: 9, maxParallelTasks: 2 }],
  ['agent', { ...DEFAULT_AGENT_NODE_CONFIG, maxSteps: 13, humanRole: 'editor' }],
  ['state-machine', { ...DEFAULT_STATE_NODE_CONFIG, transitions: [{ from: 'draft', event: 'plan', to: 'working' }] }],
  ['ai-review', { ...DEFAULT_REVIEW_NODE_CONFIG, reviewMode: 'image', maxReworks: 2 }],
  ['human-task', { schemaVersion: 1, outputType: 'json', instructions: '手工检查', humanRole: 'editor' }]
] as const

describe('Agent Flow 未连线测试的版本兼容与会话隔离', () => {
  it.each(configs)('只提取 %s 的历史 UI 字段，保留正式配置', (kind, config) => {
    const original = JSON.stringify({ ...config, _testInputs: legacy })
    expect(JSON.parse(removeLegacyFlowTestInputs(kind, original)!)).toEqual(config)
    expect(removeLegacyFlowTestInputs(kind, JSON.stringify(config))).toBeNull()
  })
  it('未知正式字段、无效嵌套数据与无效 JSON 依然不能进入运行', () => {
    for (const [kind, config] of configs) {
      expect(removeLegacyFlowTestInputs(kind, JSON.stringify({ ...config, unknownPermission: true, _testInputs: legacy }))).toBeNull()
      expect(removeLegacyFlowTestInputs(kind, JSON.stringify({ ...config, schemaVersion: 900, _testInputs: legacy }))).toBeNull()
      expect(removeLegacyFlowTestInputs(kind, '{"_testInputs":')).toBeNull()
      expect(removeLegacyFlowTestInputs(kind, undefined)).toBeNull()
    }
    const nested = { ...DEFAULT_AGENT_NODE_CONFIG, skills: [{ id: 'skill', version: 'v1', _testInputs: legacy }] }
    expect(removeLegacyFlowTestInputs('agent', JSON.stringify({ ...nested, _testInputs: legacy }))).toBeNull()
    expect(removeLegacyFlowTestInputs('processor', JSON.stringify({ operation: 'pass', _testInputs: legacy }))).toBeNull()
  })
  it('迁移幂等且不加撤销步骤，测试内容不进入其他项目或新画布', () => {
    const [kind, config] = configs[0]
    const shape = record(kind, { ...config, _testInputs: legacy })
    const invalid = record('state-machine', { ...DEFAULT_STATE_NODE_CONFIG, schemaVersion: 9, _testInputs: legacy })
    const invalidRaw = invalid.props.config
    const updateShapes = vi.fn((patches: { id: string; props: { config: string } }[]) => {
      const patch = patches.find((candidate) => candidate.id === shape.id)
      if (patch) shape.props.config = patch.props.config
    })
    const run = vi.fn((f: () => void) => f())
    const editor = { store: { allRecords: () => [shape, invalid] }, updateShapes, run } as unknown as Editor
    migrateLegacyFlowTestInputs(editor, 'current')
    expect(JSON.parse(shape.props.config)).toEqual(config)
    expect(invalid.props.config).toBe(invalidRaw)
    expect(run).toHaveBeenCalledWith(expect.any(Function), { history: 'ignore' })
    expect(readFlowTestDrafts(editor, 'current', shape)).toEqual(legacy)
    writeFlowTestDraft(editor, 'current', shape, 'in-text', { type: 'text', value: '新测试未保存' })
    writeFlowTestDraft(editor, 'current', shape, 'in-image', { type: 'image', value: '' })
    expect(readFlowTestDrafts(editor, 'current', shape)).toEqual({
      'in-text': { type: 'text', value: '新测试未保存' }, 'in-image': { type: 'image', value: '' }
    })
    expect(readFlowTestDrafts(editor, 'other-project', shape)).toEqual({})
    expect(readFlowTestDrafts({} as Editor, 'current', shape)).toEqual({})
    migrateLegacyFlowTestInputs(editor, 'current')
    expect(updateShapes).toHaveBeenCalledTimes(1)
    expect(JSON.parse(shape.props.config)).toEqual(config)
  })
})
describe('协作草稿与运行界面边界', () => {
  const view = (taskId = 'task-a', waitRevision = 1, gateId = 'gate-a', revision = 3) =>
    ({ task: { taskId, waitRevision, humanGate: { taskId, waitRevision, gateId } },
      revision } as FlowAgentCollaborationView)
  it('同轮笔记不影响草稿，换任务、轮次、门禁、节点或项目不能串稿', () => {
    const base = collaborationDraftScope('p', 'n', view())
    expect(collaborationDraftScope('p', 'n', view('task-a', 1, 'gate-a', 9))).toBe(base)
    for (const changed of [
      collaborationDraftScope('q', 'n', view()), collaborationDraftScope('p', 'm', view()),
      collaborationDraftScope('p', 'n', view('task-b')), collaborationDraftScope('p', 'n', view('task-a', 2)),
      collaborationDraftScope('p', 'n', view('task-a', 1, 'gate-b'))
    ]) expect(changed).not.toBe(base)
    const wrongGate = view()
    wrongGate.task.humanGate!.taskId = 'wrong'
    expect(collaborationDraftScope('p', 'n', wrongGate)).toBeNull()
  })
  it('改稿绑定完整候选引用，清除选中稿不清其他版和交接', () => {
    const ref = { assetId: 'asset', versionId: 'v1', sourceNodeId: 'source', sourcePortId: 'out-text' }
    const a = collaborationRefKey(ref)
    for (const change of [
      { assetId: 'other' }, { versionId: 'v2' }, { sourceNodeId: 'elsewhere' }, { sourcePortId: 'out-json' }
    ]) expect(collaborationRefKey({ ...ref, ...change })).not.toBe(a)
    const b = collaborationRefKey({ ...ref, versionId: 'v2' })
    const draft = { text: '笔记', handoffNote: '交接', output: 'v1', outputKey: a, inputs: {}, edits: {} }
    const changed = setCollaborationEdit(setCollaborationEdit(draft, a, { kind: 'text', body: '改稿一' }),
      b, { kind: 'json', body: '{"稿":2}' })
    expect(setCollaborationEdit(changed, a)).toEqual({ ...draft, edits: { [b]: { kind: 'json', body: '{"稿":2}' } } })
  })
  it('窄窗定位在未遮挡区域，列栏和底部工具条避让', () => {
    const card = { x: 300, y: 200, w: 340, h: 480 }
    const viewport = { x: 0, y: 44, w: 960, h: 596 }
    const next = fitNodeBesidePanel(card, viewport, { paletteRight: 96, panelLeft: 620, railBottom: 90 })!
    expect((card.x + next.x) * next.z + viewport.x).toBeGreaterThanOrEqual(116)
    expect((card.x + card.w + next.x) * next.z + viewport.x).toBeLessThanOrEqual(596)
    expect((card.y + next.y) * next.z + viewport.y).toBeGreaterThanOrEqual(102)
    expect((card.y + card.h + next.y) * next.z + viewport.y).toBeLessThanOrEqual(570.001)
    expect(fitNodeBesidePanel(card, viewport, { paletteRight: 470, panelLeft: 500, railBottom: 0 })).toBeNull()
  })
  it('诊断时钟按本地时区且保留毫秒', () => {
    const sample = new Date(2026, 11, 17, 14, 20, 18, 820)
    expect(formatRunDiagnosticTime(sample.toISOString())).toBe('14:20:18.820')
    expect(formatRunDiagnosticTime(undefined)).toBe('时间未知')
    expect(formatRunDiagnosticTime('invalid')).toBe('时间未知')
  })
})
