// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Editor, TLShapeId } from 'tldraw'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'
import type { FlowAgentCollaborationView } from '@shared/agent-flow/desktop-tasks'
import { AgentStageStudio } from '@renderer/canvas/AgentStageStudio'
import { AgentCollaborationPanel } from '@renderer/nodes/specs/AgentCollaborationPanel'
import {
  EMPTY_DISCUSSION_CHOICE,
  scopedDiscussionPreflight,
  sourceDiscussionSlice
} from '@renderer/canvas/scoped-discussion-view'

const mock = vi.hoisted(() => ({ save: vi.fn() }))
vi.mock('@renderer/canvas/flow-asset-actions', () => ({ ensureCanvasSaved: mock.save }))
vi.mock('@renderer/stores/save-coordinator', () => ({
  useSaveCoordinator: { getState: () => ({ deps: { projectId: 'project' } }) }
}))

const draft = '甲\r\n😀乙内容勿自动带入'
const sha = 'sha256:' + 'c'.repeat(64)
const ref = {
  assetId: 'asset',
  versionId: 'draft-2',
  sourceNodeId: 'shape:canvas',
  sourcePortId: 'out-text'
}
const scoped: FlowAgentCollaborationView = {
  task: {
    taskId: 'task',
    waitRevision: 2,
    state: 'waiting',
    waitKind: 'human',
    decisions: 0,
    tools: 0
  },
  goal: '固定任务目标',
  revision: 4,
  candidates: [ref],
  inputs: [],
  workingDraft: draft,
  messages: [
    { eventId: 'old-task', kind: 'discuss', text: '上一轮讨论，不许带入', reply: '旧 AI 回复' },
    { eventId: 'picked', kind: 'discuss', text: '此轮可选的问题', reply: '此轮可选的回复' }
  ],
  effectiveInputs: {
    state: 'ready',
    taskId: 'task',
    waitRevision: 2,
    planHash: sha,
    budget: { limitBytes: 4096, usedBytes: 0, visibleBytes: 0 },
    entries: []
  },
  discussionContext: {
    protocol: 'scoped-v2',
    state: 'ready',
    planHash: sha,
    definitionRevision: sha,
    round: 3,
    requestBudgetBytes: 4096,
    draft: {
      ref,
      digest: sha,
      length: draft.length,
      bytes: new TextEncoder().encode(draft).byteLength
    },
    events: [{ eventId: 'picked', bytes: 39 }]
  }
}
const envelope = <T,>(data: T) => ({ ok: true as const, data })

describe('scoped discussion, as sent by the actual workbench and inspector', () => {
  let host: HTMLDivElement
  let root: Root
  const api = {
    flowAgentCollaboration: vi.fn(),
    cooperateFlowAgent: vi.fn(),
    readFlowAsset: vi.fn(),
    listFlowAssets: vi.fn()
  }
  const worker = {
    id: 'shape:expert',
    type: 'node-card',
    x: 0,
    y: 0,
    props: {
      nodeType: 'agent',
      title: '剧本专家',
      config: '{"interactionMode":"collaborative"}',
      text: '',
      exec: 'waiting',
      w: 340,
      h: 300
    },
    meta: {}
  } as NodeCardShape
  const coordinator = {
    ...worker,
    id: 'shape:lead',
    props: {
      ...worker.props,
      config: JSON.stringify({
        role: 'coordinator',
        allowedNodeIds: [worker.id],
        graph: { inputProtocol: 'scoped-v2', nodes: [{ nodeId: worker.id }] }
      })
    }
  } as NodeCardShape
  const editor = {
    getShape: (id: TLShapeId) => [worker, coordinator].find((item) => item.id === id),
    getCurrentPageShapes: () => [worker, coordinator],
    updateShape: vi.fn(),
    markHistoryStoppingPoint: vi.fn()
  } as unknown as Editor
  const props = { editor, projectId: 'project', shapeId: worker.id, onClose: vi.fn() }
  const byText = (name: string): HTMLButtonElement =>
    [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === name)!
  const type = async (value: string, selector = '.ass-chat-input') => {
    const element = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!
    const prototype =
      element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype
    await act(async () => {
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value)
      element.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(element.value).toBe(value)
  }
  const iso = (view = scoped) => {
    api.flowAgentCollaboration.mockResolvedValue(envelope(view))
    return act(async () => root.render(<AgentStageStudio {...props} />))
  }
  const reveal = () => {
    const disclosure = document.querySelector<HTMLDetailsElement>(
      '[data-scoped-discussion] details'
    )!
    disclosure.open = true
  }
  const fullDraft = () =>
    [...document.querySelectorAll('[data-scoped-discussion] label')]
      .find((item) => item.textContent?.includes('发送当前候选工作稿全文'))!
      .querySelector<HTMLInputElement>('input')!
  const selectedEvent = () =>
    document.querySelector<HTMLInputElement>('input[aria-label="附带历史讨论 1"]')!

  beforeEach(() => {
    vi.stubGlobal('React', React)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('api', api)
    for (const event of Object.values(api)) event.mockReset()
    vi.mocked(editor.updateShape).mockClear()
    mock.save.mockResolvedValue(undefined)
    api.readFlowAsset.mockResolvedValue(envelope({ ref, value: { kind: 'text', text: draft } }))
    api.cooperateFlowAgent.mockResolvedValue(
      envelope({
        ...scoped,
        revision: 5,
        messages: [
          ...scoped.messages,
          { eventId: 'new', kind: 'discuss', text: '新问题', reply: '新回复' }
        ]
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

  it('defaults to no optional context and a discussion receipt is not accepted, projected or run', async () => {
    await iso()
    await type('给我一条分镜意见')
    expect(document.querySelector('[data-scoped-discussion]')?.textContent).toContain('已授权输入')
    expect(fullDraft().checked).toBe(false)
    expect(selectedEvent().checked).toBe(false)
    await act(async () => byText('发送给 AI').click())
    const sent = api.cooperateFlowAgent.mock.lastCall?.[0]
    expect(sent).toMatchObject({
      action: 'discuss',
      taskId: 'task',
      waitRevision: 2,
      revision: 4,
      text: '给我一条分镜意见'
    })
    expect(sent).not.toHaveProperty('discussionSelection')
    expect(sent).not.toHaveProperty('selectedOutputs')
    expect(sent).not.toHaveProperty('accepted')
    expect(document.body.textContent).toContain('AI 回复 · 未交付')
    expect(editor.updateShape).not.toHaveBeenCalled()
  })

  it('sends exact chosen candidate and current-thread event ids only, not their bodies', async () => {
    await iso()
    await type('只检查这份')
    reveal()
    await act(async () => {
      fullDraft().click()
      selectedEvent().click()
    })
    expect(
      document.querySelectorAll('[data-scoped-discussion] input[type="checkbox"]')
    ).toHaveLength(1)
    await act(async () => byText('发送给 AI').click())
    const sent = api.cooperateFlowAgent.mock.lastCall?.[0]
    expect(sent.discussionSelection).toEqual({
      protocol: 'scoped-v2',
      planHash: sha,
      definitionRevision: sha,
      round: 3,
      draft: { ref, digest: sha },
      eventIds: ['picked']
    })
    expect(JSON.stringify(sent)).not.toMatch(/乙内容勿自动带入|上一轮讨论|此轮可选的问题/)
    expect(fullDraft().checked).toBe(false)
    expect(selectedEvent().checked).toBe(false)
  })

  it('over-budget context cannot submit; a rejected stale view clears picks, preserves the message', async () => {
    const ctx = scoped.discussionContext!
    const tiny = {
      ...scoped,
      discussionContext: { ...ctx, requestBudgetBytes: 18 }
    } as FlowAgentCollaborationView
    await iso(tiny)
    await type('看一下')
    reveal()
    await act(async () => fullDraft().click())
    expect(byText('发送给 AI').disabled).toBe(true)
    expect(document.body.textContent).toContain('超出预算')
    expect(api.cooperateFlowAgent).not.toHaveBeenCalled()
    const none = [...document.querySelectorAll('[data-scoped-discussion] label')]
      .find((item) => item.textContent?.includes('不发送工作稿'))!
      .querySelector('input')!
    await act(async () => none.click())
    api.cooperateFlowAgent.mockResolvedValueOnce({
      ok: false,
      error: { code: 'FLOW_DISCUSSION_SELECTION_STALE' }
    })
    await act(async () => byText('发送给 AI').click())
    expect(byText('发送给 AI').disabled).toBe(true)
    expect(document.body.textContent).toContain('已变化，未发送')
    api.flowAgentCollaboration.mockResolvedValue(envelope({ ...scoped, revision: 5 }))
    await act(async () => byText('重新读取发送范围').click())
    expect(document.querySelector<HTMLInputElement>('.ass-chat-input')?.value).toBe('看一下')
    expect(selectedEvent().checked).toBe(false)
    expect(byText('发送给 AI').disabled).toBe(false)
    expect(api.cooperateFlowAgent).toHaveBeenCalledTimes(1)
  })

  it('the inspector sends only default scoped material without editing adoption state', async () => {
    api.flowAgentCollaboration.mockResolvedValue(envelope(scoped))
    await act(async () =>
      root.render(<AgentCollaborationPanel shape={worker} editor={editor} projectId="project" />)
    )
    expect(document.body.textContent).toContain('不会自动发送给 AI')
    expect(document.body.textContent).toContain('不附带工作稿或历史')
    expect(document.querySelector('[data-scoped-discussion]')).toBeNull()
    await type('侧栏讨论', 'textarea[aria-label="讨论或反馈"]')
    await act(async () => byText('发送给 AI').click())
    const sent = api.cooperateFlowAgent.mock.lastCall?.[0]
    expect(sent).toMatchObject({ action: 'discuss', text: '侧栏讨论' })
    expect(sent).not.toHaveProperty('discussionSelection')
    expect(editor.updateShape).not.toHaveBeenCalled()
  })

  it('keeps unscoped discussion visible and sends the old request shape', async () => {
    await iso({ ...scoped, effectiveInputs: undefined, discussionContext: undefined })
    await type('传统讨论')
    expect(document.querySelector('[data-scoped-discussion]')).toBeNull()
    await act(async () => byText('发送').click())
    expect(api.cooperateFlowAgent.mock.lastCall?.[0]).toMatchObject({
      action: 'discuss',
      text: '传统讨论'
    })
    expect(api.cooperateFlowAgent.mock.lastCall?.[0]).not.toHaveProperty('discussionSelection')
  })
})

describe('scope preview Unicode and identity guards', () => {
  it('maps textarea offsets to original CRLF UTF-16 and refuses a partial surrogate or unselected event', () => {
    const slice = sourceDiscussionSlice(draft, 2, 4)
    expect(slice).toEqual({ start: 3, end: 5 })
    expect(draft.slice(slice!.start, slice!.end)).toBe('😀')
    expect(sourceDiscussionSlice(draft, 2, 3)).toBeUndefined()
    expect(
      scopedDiscussionPreflight(scoped, { mode: 'slice', slice, eventIds: [] }, 'x').selection
        ?.draft?.slice
    ).toEqual(slice)
    expect(
      scopedDiscussionPreflight(scoped, { mode: 'none', eventIds: ['old-task'] }, 'x').issue
    ).toContain('已变化')
    expect(
      scopedDiscussionPreflight(scoped, EMPTY_DISCUSSION_CHOICE, 'x').selection
    ).toBeUndefined()
  })

  it('missing or different authorized scope cannot be treated as an empty context', () => {
    for (const changed of [
      { ...scoped, discussionContext: undefined },
      { ...scoped, effectiveInputs: { state: 'unrecorded' } as const },
      { ...scoped, task: { ...scoped.task, waitRevision: 3 } }
    ]) {
      expect(scopedDiscussionPreflight(changed, EMPTY_DISCUSSION_CHOICE, 'x').issue).toBeDefined()
    }
  })
})
