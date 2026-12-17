// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Editor } from 'tldraw'
import type { FlowAgentCollaborationView, FlowAgentView } from '@shared/agent-flow/desktop-tasks'
import type { FlowAgentWorkbench } from '@shared/agent-flow/workbench'
import { DEFAULT_AGENT_NODE_CONFIG } from '@shared/agent-flow/node-contracts'
import { AgentCollaborationPanel } from '@renderer/nodes/specs/AgentCollaborationPanel'
import { AgentStageStudio } from '@renderer/canvas/AgentStageStudio'
import { flowConfigOwners } from '@renderer/canvas/use-flow-config-lock'
import { runNodeManually } from '@renderer/engine/executor'
import { ensureCanvasSaved } from '@renderer/canvas/flow-asset-actions'
import { agentTaskStatus } from '@renderer/canvas/agent-workbench-view'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'

vi.mock('@renderer/engine/executor', () => ({ runNodeManually: vi.fn() }))
vi.mock('@renderer/canvas/flow-asset-actions', () => ({
  ensureCanvasSaved: vi.fn().mockResolvedValue(undefined)
}))
vi.mock('@renderer/stores/save-coordinator', () => ({
  useSaveCoordinator: { getState: () => ({ deps: { projectId: 'project' } }) }
}))
vi.mock('@renderer/components/AppSelect', () => ({
  AppSelect: (props: React.SelectHTMLAttributes<HTMLSelectElement>) => <select {...props} />
}))

const digest = 'sha256:' + 'a'.repeat(64)
const ref = (versionId: string) => ({
  assetId: 'asset',
  versionId,
  sourceNodeId: 'shape:expert',
  sourcePortId: 'out-text'
})
const v1 = ref('candidate-v1')
const v2 = ref('accepted-v2-by-host')
const waiting: FlowAgentView = {
  taskId: 'task-1',
  state: 'waiting',
  waitKind: 'human',
  waitRevision: 3,
  tools: 0,
  decisions: 0,
  humanGate: {
    taskId: 'task-1',
    waitRevision: 3,
    gateId: digest,
    roleId: 'owner',
    allowed: ['approve', 'edit', 'reject', 'respond'],
    candidates: [v1],
    proposalRefs: [v1],
    purpose: 'adoption'
  }
}
const projection: FlowAgentWorkbench = {
  scope: {
    runId: 'run-1',
    taskId: 'task-1',
    waitRevision: 3,
    gateId: digest,
    definitionRevision: digest
  },
  phase: 'decision-pending',
  inputs: { state: 'ready', count: 1 },
  candidateRefs: [v1],
  proposedRefs: [v1],
  delivery: { state: 'none', refs: [] },
  declarations: []
}
const view: FlowAgentCollaborationView = {
  task: waiting,
  workbench: projection,
  goal: '固定目标',
  revision: 4,
  candidates: [v1],
  inputs: [],
  workingDraft: '候选 V1 正文',
  messages: [{ eventId: 'discussion', kind: 'discuss', text: '讨论', reply: '讨论回复不是候选' }],
  effectiveInputs: {
    state: 'ready',
    taskId: 'task-1',
    waitRevision: 3,
    planHash: digest,
    budget: { limitBytes: 4096, usedBytes: 70, visibleBytes: 4 },
    entries: [
      {
        consumer: { kind: 'model' },
        sourceStageKey: 'source-stage',
        sourceNodeId: 'shape:source',
        sourcePortId: 'out-text',
        path: 'summary',
        required: true,
        ref: {
          assetId: 'source-asset',
          versionId: 'source-v1',
          sourceNodeId: 'shape:source',
          sourcePortId: 'out-text'
        },
        bytes: 4,
        contentHash: digest,
        value: { kind: 'text', text: '授权片段' }
      }
    ]
  }
}

const expert = {
  type: 'node-card',
  id: 'shape:expert',
  props: {
    nodeType: 'agent',
    title: '写作专家',
    text: '原目标',
    exec: 'idle',
    config: '{"interactionMode":"collaborative"}'
  },
  meta: {}
} as NodeCardShape
const editor = {
  getShape: (id: string) => (id === expert.id ? expert : undefined),
  getCurrentPageShapes: () => [expert],
  updateShape: vi.fn(),
  markHistoryStoppingPoint: vi.fn()
} as unknown as Editor
const envelope = <T,>(data: T) => ({ ok: true, data })
const projectId = 'project'
const api = {
  flowAgentCollaboration: vi.fn(),
  cooperateFlowAgent: vi.fn(),
  readFlowAsset: vi.fn(),
  listFlowAssets: vi.fn()
}
const section = (name: string) =>
  document.querySelector<HTMLElement>(`[data-agent-section="${name}"]`)!
const primary = () => document.querySelector<HTMLButtonElement>('[data-agent-primary]')!
const version = () =>
  section('delivery').querySelector<HTMLElement>('[data-agent-delivery-version]')?.dataset
    .agentDeliveryVersion
const deliveryState = () =>
  section('delivery').querySelector<HTMLElement>('[data-agent-delivery-state]')?.dataset
    .agentDeliveryState
const buttonByText = (label: string) =>
  [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === label)!

describe('P3 task workbench UI, attached to authoritative scope', () => {
  let root: Root
  let host: HTMLElement
  async function render(
    name: 'inspector' | 'studio',
    item: FlowAgentCollaborationView
  ): Promise<void> {
    api.flowAgentCollaboration.mockResolvedValue(envelope(item))
    await act(async () =>
      root.render(
        name === 'inspector' ? (
          <AgentCollaborationPanel shape={expert} editor={editor} projectId={projectId} />
        ) : (
          <AgentStageStudio
            shapeId={expert.id}
            editor={editor}
            projectId={projectId}
            onClose={() => {}}
          />
        )
      )
    )
  }
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('React', React)
    vi.stubGlobal('api', api)
    Object.values(api).forEach((mock) => mock.mockReset())
    vi.mocked(editor.updateShape).mockClear()
    api.readFlowAsset.mockImplementation(async ({ versionId }) =>
      envelope({
        ref: ref(versionId),
        value: {
          kind: 'text',
          text: versionId === v2.versionId ? '已确认 V2 正文' : '候选 V1 正文'
        }
      })
    )
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  })

  it.each(['studio', 'inspector'] as const)(
    '%s separates frozen input, draft, formal result, keeps only one primary, and does not offer to adopt an AI reply',
    async (name) => {
      await render(name, view)
      expect(section('inputs').textContent).toContain('source-stage · out-text')
      expect(section('inputs').textContent).toContain('字段：summary')
      expect(section('inputs').textContent).toContain('固定版本 source-v1')
      expect(section('inputs').textContent).toContain('4096')
      expect(section('candidate').textContent).toContain('候选 V1 正文')
      expect(section('candidate').textContent).not.toContain('讨论回复不是候选')
      expect(section('delivery').textContent).not.toContain('候选 V1 正文')
      expect(deliveryState()).toBe('none')
      expect(version()).toBeUndefined()
      expect(document.querySelectorAll('[data-agent-primary]')).toHaveLength(1)
      expect(primary().dataset.agentPrimary).toBe('approve')
      expect(document.querySelector('[data-agent-config-frozen]')?.textContent).toContain(
        '已固定配置'
      )
      if (name === 'studio')
        expect(document.querySelector<HTMLButtonElement>('[aria-label="高级设置"]')?.disabled).toBe(
          true
        )
      expect(document.querySelector('button[aria-label="采纳到输出"]')).toBeNull()
      expect(api.cooperateFlowAgent).not.toHaveBeenCalled()
    }
  )

  it.each(['studio', 'inspector'] as const)(
    '%s displays committed V2 while pending, then exactly confirmed V2 after a fresh read',
    async (name) => {
      const pendingView: FlowAgentCollaborationView = {
        ...view,
        revision: 5,
        task: {
          ...waiting,
          humanDecisionPending: {
            gateId: digest,
            action: 'edit',
            taskId: 'task-1',
            waitRevision: 3,
            coordinatorNodeId: 'shape:owner',
            coordinatorTaskId: 'owner-task',
            state: 'pending-resume'
          }
        },
        workbench: {
          ...projection,
          phase: 'delivery-pending',
          decision: {
            action: 'edit',
            state: 'pending-resume',
            selectedRefs: [v2]
          },
          delivery: { state: 'pending', refs: [] }
        }
      }
      await render(name, pendingView)
      expect(deliveryState()).toBe('pending')
      expect(version()).toBe(v2.versionId)
      expect(section('delivery').textContent).toContain('继续所属流程后才会正式交付')
      expect(primary().dataset.agentPrimary).toBe('continue')
      expect(document.querySelectorAll('[data-agent-primary]')).toHaveLength(1)
      await act(async () => root.render(null))
      const { gateId: _gateId, ...completedScope } = projection.scope
      await render(name, {
        ...view,
        task: { ...waiting, state: 'completed', waitKind: null, humanGate: undefined },
        workbench: {
          ...projection,
          scope: completedScope,
          phase: 'delivered',
          delivery: { state: 'confirmed', refs: [v2], source: 'stage-receipt' }
        }
      })
      expect(deliveryState()).toBe('confirmed')
      expect(version()).toBe(v2.versionId)
      expect(section('delivery').textContent).not.toContain(v1.versionId)
      expect(document.querySelector('[data-agent-primary]')).toBeNull()
      if (name === 'studio') expect(section('delivery').textContent).toContain('已确认 V2 正文')
    }
  )

  it('stale or mismatched scope offers only a read, hides outdated drafts and inputs, and performs no mutation', async () => {
    await render('inspector', {
      ...view,
      workbench: { ...projection, scope: { ...projection.scope, waitRevision: 2 } }
    })
    expect(section('inputs').textContent).not.toContain('授权片段')
    expect(section('candidate').textContent).not.toContain('候选 V1')
    expect(deliveryState()).toBe('unavailable')
    expect(primary().dataset.agentPrimary).toBe('recheck')
    api.flowAgentCollaboration.mockResolvedValue(envelope(view))
    await act(async () => primary().click())
    expect(primary().dataset.agentPrimary).toBe('approve')
    expect(api.cooperateFlowAgent).not.toHaveBeenCalled()
    expect(editor.updateShape).not.toHaveBeenCalled()
  })

  it('explicitly rejected and paused states never advertise an adopted result or a new run', async () => {
    await render('inspector', {
      ...view,
      task: {
        ...waiting,
        state: 'blocked',
        waitKind: null,
        humanGate: undefined,
        code: 'HUMAN_REJECTED'
      },
      workbench: {
        ...projection,
        phase: 'rejected',
        scope: { ...projection.scope, gateId: undefined },
        candidateRefs: [],
        proposedRefs: []
      }
    })
    expect(section('delivery').textContent).toContain('没有正式交付')
    expect(version()).toBeUndefined()
    expect(document.querySelector('[data-agent-primary]')).toBeNull()
    expect(agentTaskStatus({ ...waiting, waitKind: null, waitReason: 'paused' }).label).toBe(
      '已暂停派发'
    )
    expect(agentTaskStatus({ ...waiting, waitKind: null, waitReason: 'active-child' }).label).toBe(
      '正在执行子任务'
    )
    expect(agentTaskStatus({ ...waiting, waitKind: 'reconcile' }).phase).toBe('external-unknown')
    expect(buttonByText('确认采用并交付')).toBeUndefined()
  })

  it('a real click shows starting and running before a fresh host view, never a local formal result', async () => {
    const automatic = {
      ...expert,
      props: { ...expert.props, config: '{"interactionMode":"autonomous"}' }
    }
    const canvas = {
      ...editor,
      getShape: () => automatic,
      getCurrentPageShapes: () => [automatic]
    } as unknown as Editor
    const save = Promise.withResolvers<void>()
    const execution = Promise.withResolvers<Awaited<ReturnType<typeof runNodeManually>>>()
    vi.mocked(ensureCanvasSaved).mockReturnValueOnce(save.promise)
    vi.mocked(runNodeManually).mockReturnValueOnce(execution.promise)
    api.flowAgentCollaboration.mockResolvedValue(envelope(null))
    await act(async () =>
      root.render(
        <AgentStageStudio
          shapeId={expert.id}
          editor={canvas}
          projectId={projectId}
          onClose={() => {}}
        />
      )
    )
    const badge = () => document.querySelector('[data-agent-phase]')?.textContent
    expect(badge()).toBe('尚未启动')
    await act(async () => primary().click())
    expect(badge()).toBe('正在启动任务…')
    expect(primary().disabled).toBe(true)
    expect(deliveryState()).toBe('none')
    await act(async () => save.resolve())
    expect(vi.mocked(runNodeManually)).toHaveBeenCalledTimes(1)
    expect(badge()).toBe('AI 正在执行')

    // The executor event alone never becomes proof of downstream delivery.
    api.flowAgentCollaboration.mockResolvedValue(
      envelope({
        ...view,
        revision: 7,
        workbench: undefined,
        candidates: [],
        workingDraft: undefined,
        task: { ...waiting, waitKind: null, state: 'completed', humanGate: undefined }
      })
    )
    await act(async () => execution.resolve({ status: 'done' }))
    expect(badge()).toBe('执行已结束')
    expect(deliveryState()).toBe('none')
    expect(version()).toBeUndefined()
  })

  it('an uncertain host result outranks a running hint left on the card', async () => {
    const automatic = {
      ...expert,
      props: { ...expert.props, exec: 'running', config: '{"interactionMode":"autonomous"}' }
    }
    const canvas = {
      ...editor,
      getShape: () => automatic,
      getCurrentPageShapes: () => [automatic]
    } as unknown as Editor
    api.flowAgentCollaboration.mockResolvedValue(
      envelope({
        ...view,
        workbench: {
          ...projection,
          phase: 'external-unknown',
          scope: { ...projection.scope, gateId: undefined }
        },
        task: { ...waiting, waitKind: 'reconcile', humanGate: undefined }
      })
    )
    await act(async () =>
      root.render(
        <AgentStageStudio
          shapeId={expert.id}
          editor={canvas}
          projectId={projectId}
          onClose={() => {}}
        />
      )
    )
    expect(document.querySelector('[data-agent-phase]')?.textContent).toContain(
      '外部执行结果待核对'
    )
    expect(primary().dataset.agentPrimary).toBe('recheck')
    expect(deliveryState()).toBe('unavailable')
    expect(version()).toBeUndefined()
  })

  it('a model/material settings lock follows declared owners, not observations', () => {
    const owner = {
      ...expert,
      id: 'shape:owner',
      props: {
        ...expert.props,
        config: JSON.stringify({
          ...DEFAULT_AGENT_NODE_CONFIG,
          role: 'coordinator',
          allowedNodeIds: [expert.id]
        })
      }
    }
    const observing = {
      ...owner,
      id: 'shape:other',
      props: {
        ...owner.props,
        config: JSON.stringify({
          ...DEFAULT_AGENT_NODE_CONFIG,
          role: 'coordinator',
          allowedNodeIds: [],
          relations: [
            {
              relationId: 'r',
              sourceNodeId: 'shape:other',
              targetNodeId: expert.id,
              kind: 'observes'
            }
          ]
        })
      }
    }
    const canvas = { ...editor, getCurrentPageShapes: () => [expert, owner, observing] }
    expect(flowConfigOwners(canvas as unknown as Editor, expert.id, 'agent')).toEqual([
      expert.id,
      owner.id
    ])
  })
})
