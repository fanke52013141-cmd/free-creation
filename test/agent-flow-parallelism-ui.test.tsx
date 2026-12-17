// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerAgentFlowNodeTypes } from '../src/renderer/src/nodes/specs/agentFlow'
import { getNodeType, type NodeSettingsProps } from '../src/renderer/src/nodes/registry'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'
import { compileFlowGraph } from '../src/shared/agent-flow/flow-graph-compiler'
import { AgentNodeConfigSchema } from '../src/shared/agent-flow/node-contracts'
import { buildCapabilityCatalog } from '../src/shared/agent-flow/capability-catalog'
import { exportCanvasFlowGraph } from '../src/main/agent-flow/graph-canvas-export'
import type { ProjectFile } from '../src/shared/types'

function savedCanvas(scoped: boolean, cap?: number) {
  const graph = FlowGraphSchema.parse({
    schemaVersion: 1,
    name: '主控',
    graphId: 'parallel',
    goal: '按图执行',
    entry: 'brief',
    exits: ['text'],
    ...(scoped ? { inputProtocol: 'scoped-v2' } : {}),
    budgets: cap === undefined ? {} : { maxParallelTasks: cap },
    nodes: [
      {
        nodeId: 'brief',
        title: '确认',
        goal: '确认正文',
        completion: '已确认',
        kind: 'human-task',
        participation: 'human',
        ...(scoped ? { scopedInputs: { budgetBytes: 0, selectors: [] } } : {})
      },
      {
        nodeId: 'text',
        title: '交付',
        goal: '交付正文',
        completion: '已交付',
        kind: 'capability',
        participation: 'autonomous',
        capability: 'text-pass@1',
        ...(scoped
          ? {
              scopedInputs: {
                budgetBytes: 1024,
                selectors: [
                  {
                    sourceStageKey: 'brief',
                    sourcePortId: 'out-text',
                    path: 'text',
                    required: true,
                    consumer: { kind: 'tool', nodeId: 'text', targetPortId: 'in-value' }
                  }
                ]
              }
            }
          : {})
      }
    ],
    edges: [
      { from: { nodeId: 'brief', portId: 'out-text' }, to: { nodeId: 'text', portId: 'in-value' } }
    ]
  })
  const compiled = compileFlowGraph(graph)
  const preview = {
    ...compiled,
    nodeId: compiled.coordinatorNodeId,
    state: 'committed' as const,
    projectId: 'p',
    source: 'graph' as const,
    buildId: 'built',
    semanticRevision: 'saved',
    graph
  }
  const store = Object.fromEntries(
    compiled.nodes.map(({ id, type, title, text, config }) => [
      id,
      {
        id,
        type: 'node-card',
        props: { nodeType: type, title, text, config },
        meta: { flowBuildId: preview.buildId }
      }
    ])
  )
  const id = compiled.coordinatorNodeId
  const editor = {
    // The production lock checks the latest persisted owner, not just the settings props.
    getShape: (shapeId: string) => store[shapeId],
    getCurrentPageShapes: () => Object.values(store),
    markHistoryStoppingPoint: vi.fn(),
    updateShape: vi.fn((input: { id: string; props: { config: string } }) => {
      const before = store[input.id]!
      store[input.id] = { ...before, props: { ...before.props, ...input.props } }
    })
  }
  return {
    editor,
    settings: () => ({ shape: store[id], editor, projectId: 'p' }) as unknown as NodeSettingsProps,
    read: () => AgentNodeConfigSchema.parse(JSON.parse(store[id]!.props.config)),
    exportGraph: () => {
      const file = JSON.parse(
        JSON.stringify({ nodes: compiled.nodes, edges: compiled.edges, tldrawSnapshot: { store } })
      ) as ProjectFile
      return exportCanvasFlowGraph(file, preview, buildCapabilityCatalog()).graph
    }
  }
}

describe('主控任务调度：实际设置面板的保存与模板反导', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('React', React)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('api', {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    HTMLElement.prototype.scrollIntoView = vi.fn()
    HTMLElement.prototype.hasPointerCapture = vi.fn(() => false)
    HTMLElement.prototype.setPointerCapture = vi.fn()
    HTMLElement.prototype.releasePointerCapture = vi.fn()
    registerAgentFlowNodeTypes()
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const choose = async (index: number) => {
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="任务调度"]')!
    await act(async () => {
      trigger.focus()
      trigger.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }))
    })
    const options = document.body.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')
    expect(options).toHaveLength(4)
    await act(async () => options[index]!.click())
  }

  it.each([3, undefined])('编辑上限 %s → 2，重新打开后改为 1，真实声明随画布回读', async (cap) => {
    const canvas = savedCanvas(true, cap)
    const Settings = getNodeType('agent')!.SettingsPanel!
    await act(async () => root.render(<Settings {...canvas.settings()} />))
    const mode = host.querySelector<HTMLButtonElement>('button[aria-label="执行模式"]')!
    expect(mode.disabled).toBe(true)
    expect(mode.textContent).toContain('按流程图执行')
    expect(canvas.editor.updateShape).not.toHaveBeenCalled()
    await choose(1)
    await act(async () => vi.advanceTimersByTimeAsync(810))
    expect(host.querySelector('[role=alert]')?.textContent).toBeUndefined()
    expect(canvas.editor.updateShape).toHaveBeenCalledTimes(1)
    expect(canvas.read()).toMatchObject({
      maxParallelTasks: 2,
      graph: { budgets: { maxParallelTasks: 2 } }
    })
    expect(canvas.exportGraph().budgets.maxParallelTasks).toBe(2)
    await act(async () => root.render(<Settings key="reopened" {...canvas.settings()} />))
    expect(host.querySelector('button[aria-label="任务调度"]')?.textContent).toContain('最多两路')
    await choose(0)
    await act(async () => host.querySelector<HTMLButtonElement>('.website-settings-save')!.click())
    expect(canvas.read()).toMatchObject({
      maxParallelTasks: 1,
      graph: { budgets: { maxParallelTasks: 1 } }
    })
    expect(canvas.exportGraph().budgets.maxParallelTasks).toBe(1)
    const tampered = canvas.read()
    tampered.graph!.budgets.maxActiveMs += 1
    canvas.editor.updateShape({
      id: canvas.settings().shape.id,
      props: { config: JSON.stringify(tampered) }
    })
    expect(() => canvas.exportGraph()).toThrow(/FLOW_CANVAS_EXPORT_UNSUPPORTED/)
  })

  it('没有桌面查询桥时，仍按已保存的等待任务锁住调度设置，不写入模板', async () => {
    const canvas = savedCanvas(true, 3)
    const Settings = getNodeType('agent')!.SettingsPanel!
    const owner = canvas.editor.getShape(canvas.settings().shape.id)!
    Object.assign(owner.meta, { agentTask: JSON.stringify({ state: 'waiting' }) })
    await act(async () => root.render(<Settings {...canvas.settings()} />))
    expect(host.querySelector('[data-agent-config-frozen]')?.textContent).toContain('本轮已固定配置')
    expect(host.querySelector<HTMLFieldSetElement>('fieldset[aria-label="任务配置"]')?.disabled).toBe(
      true
    )
    await act(async () => vi.advanceTimersByTimeAsync(810))
    expect(canvas.editor.updateShape).not.toHaveBeenCalled()
    expect(canvas.read().graph?.budgets.maxParallelTasks).toBe(3)
  })

  it('旧图仅沿用原协调器设置，不隐式迁移协议或模板字段', async () => {
    const canvas = savedCanvas(false)
    const Settings = getNodeType('agent')!.SettingsPanel!
    await act(async () => root.render(<Settings {...canvas.settings()} />))
    expect(canvas.read().graph?.budgets).not.toHaveProperty('maxParallelTasks')
    await choose(2)
    await act(async () => vi.advanceTimersByTimeAsync(810))
    expect(canvas.read().maxParallelTasks).toBe(3)
    expect(canvas.read().graph).not.toHaveProperty('inputProtocol')
    expect(canvas.read().graph?.budgets).not.toHaveProperty('maxParallelTasks')
  })
})
