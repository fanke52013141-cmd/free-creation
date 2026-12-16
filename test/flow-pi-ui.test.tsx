// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { atom, type Editor } from 'tldraw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  declaredFlowPiIssues,
  flowPiTargetIssue,
  hasDeclaredFlowPiOwner,
  FLOW_CHAT_UNAVAILABLE
} from '@renderer/canvas/flow-pi-readiness'
import { FlowNodeTargets } from '@renderer/nodes/specs/agentFlowEditors'
import {
  ChatSkillAgentSettings,
  SkillAgentSettings
} from '@renderer/nodes/specs/bodies/SkillAgentSettings'
import { useAppStore } from '@renderer/stores/app'
import type { NodeCardShape } from '@renderer/canvas/NodeCardShape'
import {
  DEFAULT_AGENT_NODE_CONFIG,
  DEFAULT_REVIEW_NODE_CONFIG
} from '@shared/agent-flow/node-contracts'

const picker = vi.hoisted(() => ({ render: vi.fn() }))
vi.mock('@renderer/capabilities/NodeCapabilityPicker', () => ({
  NodeCapabilityPicker: (props: { current: () => boolean }) => {
    picker.render(props)
    return <div role="dialog">已有节点授权</div>
  }
}))

const binding = {
  skills: [],
  tools: [{ serverId: 's', name: 'get', contentHash: 'sha256:' + 'a'.repeat(64) }]
}
const process = { mode: 'text', piCapabilities: binding }
const control = (ids: string[]) => ({ ...DEFAULT_AGENT_NODE_CONFIG, allowedNodeIds: ids })
function card(id: string, nodeType: string, config: object): NodeCardShape {
  return {
    id: 'shape:' + id,
    type: 'node-card',
    props: { title: id, nodeType, config: JSON.stringify(config), exec: 'idle' },
    meta: {}
  } as NodeCardShape
}
const worker = card('worker', 'ai-process', process)
const chat = card('chat', 'chat', { piCapabilities: binding })
const operatorId = 'shape:expert'
const initial = [worker, chat, card('expert', 'agent', control([]))]

describe('Flow Pi 提前提示只读、可撤销、保留原授权', () => {
  let host: HTMLDivElement
  let root: Root
  const shapes = atom('Flow declarations', initial)
  const editor = {
    getCurrentPageShapes: () => shapes.get(),
    getShape: (id: string) => shapes.get().find((entry) => entry.id === id),
    updateShape: vi.fn(),
    markHistoryStoppingPoint: vi.fn()
  } as unknown as Editor

  function setTargets(ids: string[]): void {
    act(() => {
      shapes.set([worker, chat, card('expert', 'agent', control(ids))])
    })
  }

  const trigger = (): HTMLButtonElement => host.querySelector('button[aria-label^="选择节点能力"]')!
  const change = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('React', React)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.clearAllMocks()
    shapes.set(initial)
    useAppStore.setState({
      currentProject: { id: 'test-project' } as NonNullable<
        ReturnType<typeof useAppStore.getState>['currentProject']
      >
    })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    useAppStore.setState(useAppStore.getInitialState(), true)
    host.remove()
    vi.unstubAllGlobals()
  })

  it('reactively locks a real picker on scope changes, without revoking, saving or reopening', () => {
    act(() => root.render(<SkillAgentSettings shape={worker} editor={editor} onChange={change} />))
    expect(trigger().disabled).toBe(false)
    act(() => trigger().click())
    expect(host.querySelector('[role="dialog"]')).not.toBeNull()
    const oldAttempt = picker.render.mock.lastCall?.[0]
    expect(oldAttempt.current()).toBe(true)
    setTargets([worker.id])
    expect(trigger().disabled).toBe(true)
    expect(oldAttempt.current()).toBe(false)
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(host.querySelector('[data-flow-capability-notice]')?.textContent).toMatch(/保留/)
    expect(declaredFlowPiIssues(editor, operatorId)[0]).toMatchObject({
      nodeId: worker.id,
      message: expect.stringContaining('独立运行的 Skill 或 MCP')
    })
    setTargets([])
    expect(trigger().disabled).toBe(false)
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(change).not.toHaveBeenCalled()
    expect(editor.updateShape).not.toHaveBeenCalled()
    expect(editor.getShape(worker.id)?.props).toEqual(worker.props)
  })

  it('only a saved executable declaration locks an ordinary chat; review and observe are not ownership', () => {
    const review = card('check', 'ai-review', {
      ...DEFAULT_REVIEW_NODE_CONFIG,
      gatedNodeIds: [chat.id]
    })
    const observer = card('expert', 'agent', {
      ...control([]),
      relations: [
        { relationId: 'observe', kind: 'observes', sourceNodeId: operatorId, targetNodeId: chat.id }
      ]
    })
    shapes.set([worker, chat, observer, review])
    act(() => root.render(<ChatSkillAgentSettings shape={chat} editor={editor} />))
    expect(hasDeclaredFlowPiOwner(editor, chat.id)).toBe(false)
    expect(trigger().disabled).toBe(false)
    setTargets([chat.id])
    expect(trigger().disabled).toBe(true)
    expect(host.textContent).toContain(FLOW_CHAT_UNAVAILABLE)
    expect(declaredFlowPiIssues(editor, operatorId)[0]?.nodeId).toBe(chat.id)
    setTargets([])
    expect(trigger().disabled).toBe(false)
    expect(editor.updateShape).not.toHaveBeenCalled()
  })

  it('prevents a new unsupported control choice but allows removing an existing one', () => {
    const options = [
      {
        id: worker.id,
        label: 'AI 处理',
        flowIssue: flowPiTargetIssue('ai-process', worker.props.config)
      },
      { id: chat.id, label: 'AI 对话', flowIssue: flowPiTargetIssue('chat', chat.props.config) },
      { id: 'shape:text', label: '文本' }
    ]
    act(() =>
      root.render(
        <FlowNodeTargets
          label="允许处理的节点"
          values={[worker.id]}
          options={options}
          onChange={change}
        />
      )
    )
    const [existing, unsupported, supported] = Array.from(host.querySelectorAll('input'))
    expect(existing.checked).toBe(true)
    expect(existing.disabled).toBe(false)
    expect(unsupported.disabled).toBe(true)
    expect(supported.disabled).toBe(false)
    act(() => unsupported.click())
    expect(change).not.toHaveBeenCalled()
    act(() => existing.click())
    expect(change).toHaveBeenCalledExactlyOnceWith([])
  })

  it('keeps existing plain flow capabilities and valid frozen JSON available', () => {
    expect(
      flowPiTargetIssue('ai-process', JSON.stringify({ mode: 'text', system: '格式化' }))
    ).toBeUndefined()
    expect(
      flowPiTargetIssue(
        'ai-process',
        JSON.stringify({ mode: 'text', piCapabilities: { skills: [], tools: [] } })
      )
    ).toBeUndefined()
    const frozen = {
      mode: 'json',
      jsonSchema: { id: 'storyboard.shots', version: 2 },
      featureKey: 'studio.process',
      flowJsonModel: {
        featureKey: 'studio.process',
        expectedModelKey: 'studio::text',
        requestBudgetBytes: 4096
      }
    }
    expect(flowPiTargetIssue('ai-process', JSON.stringify(frozen))).toBeUndefined()
    expect(
      flowPiTargetIssue('ai-process', JSON.stringify({ ...frozen, piCapabilities: binding }))
    ).toMatch(/固定/)
  })
})
