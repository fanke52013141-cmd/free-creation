// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as codeRuntime from '@renderer/engine/codeRuntime'
import { runWorkflow, runWorkflowForNodes } from '@renderer/engine/executor'
import { collectContractInputs } from '@renderer/engine/contracts'
import { deriveGraph } from '@renderer/canvas/graph'
import { registerAllNodeTypes } from './helpers/registerNodes'
import {
  approveAllConfirms,
  bindSaveCoordinator,
  buildFlowEditor,
  resetEnginePhase,
  runStateOf
} from './helpers/flowHarness'

beforeAll(() => {
  registerAllNodeTypes()
  bindSaveCoordinator()
})
beforeEach(() => {
  resetEnginePhase()
  return approveAllConfirms()
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('画布数据保真', () => {
  it.each(['A$&B', 'A$$B', "A$'B", 'A$`B', '中文$12.50', '{{value}}'])(
    '模板把上游文字 %s 当字面值，两个占位均只替换一次',
    async (value) => {
      const flow = buildFlowEditor(
        [
          { id: 'source', nodeType: 'text', text: value },
          {
            id: 'target',
            nodeType: 'processor',
            config: { operation: 'template', template: 'L{{value}}/{{ value }}R' }
          }
        ],
        [{ from: 'source', fromPort: 'out-text', to: 'target', toPort: 'in-value' }]
      )
      await runWorkflow(flow.editor, 'literal', [])
      expect(runStateOf(flow.node('target'))).toMatchObject({
        run: 'success',
        result: { kind: 'text', text: `L${value}/${value}R` }
      })
    }
  )

  it.each(['canvas', 'selection'])(
    '删除动态输出字段后保留的旧线不可静默使用固定值（%s）',
    async (entry) => {
      const produce = vi.spyOn(codeRuntime, 'runCodeTransform').mockResolvedValue({
        kind: 'json',
        data: { caption: '原文', spare: '保留字段' }
      })
      const codeConfig = (names: string[]) => ({
        source: 'async function main(){ return { caption: "原文", spare: "保留字段" } }',
        inputType: 'any',
        outputMode: 'fields',
        outputs: names.map((name) => ({ name, type: 'string' }))
      })
      const flow = buildFlowEditor(
        [
          { id: 'source', nodeType: 'code', config: codeConfig(['caption', 'spare']) },
          {
            id: 'target',
            nodeType: 'processor',
            config: { operation: 'pass', fallback: '不可静默兜底' }
          },
          {
            id: 'healthy',
            nodeType: 'processor',
            config: { operation: 'pass', fallback: '独立分支' }
          }
        ],
        [{ from: 'source', fromPort: 'out-caption', to: 'target', toPort: 'in-value' }]
      )
      const run = () =>
        entry === 'canvas'
          ? runWorkflow(flow.editor, 'dynamic-port', [])
          : runWorkflowForNodes(flow.editor, 'dynamic-port', [], ['source', 'target', 'healthy'])
      await run()
      expect(runStateOf(flow.node('target'))).toMatchObject({
        run: 'success',
        result: { text: '原文' }
      })
      const source = flow.node('source')!
      flow.editor.updateShape({
        id: source.id,
        type: 'node-card',
        props: { config: JSON.stringify(codeConfig(['spare'])) }
      })
      await run()
      expect(produce).toHaveBeenCalledTimes(2)
      expect(runStateOf(flow.node('healthy'))).toMatchObject({
        run: 'success',
        result: { text: '独立分支' }
      })
      expect(runStateOf(flow.node('target'))).toMatchObject({
        phase: 'input',
        reason: expect.stringContaining('out-caption')
      })
      expect(runStateOf(flow.node('target')).result).not.toMatchObject({ text: '不可静默兜底' })
    }
  )

  it('已声明的可选端口不产值仍允许；被删除的端口即便有旧数据包也拒绝', () => {
    const flow = buildFlowEditor(
      [
        { id: 'source', nodeType: 'file' },
        { id: 'target', nodeType: 'processor' }
      ],
      [{ from: 'source', fromPort: 'out-text', to: 'target', toPort: 'in-value' }]
    )
    const graph = deriveGraph(flow.editor)
    const sourceNodes = new Map(graph.nodes.map((node) => [node.id, node]))
    expect(sourceNodes.get('source')!.ports.find((port) => port.id === 'out-text')?.required).toBe(
      false
    )
    const target = sourceNodes.get('target')!
    const optional = collectContractInputs(target, graph.edges, new Map([['source', {}]]), {
      sourceNodes
    })
    expect(optional.errors).toEqual([])
    expect(optional.absentInputs.get('in-value')?.[0].absent.reason).toBe('optional-not-produced')
    const oldEdge = { ...graph.edges[0], from: { nodeId: 'source', portId: 'out-removed' } }
    const stale = collectContractInputs(
      target,
      [oldEdge],
      new Map([
        [
          'source',
          {
            'out-removed': {
              type: 'text',
              value: { kind: 'text', text: '过期' },
              source: { ...oldEdge.from, runId: 'old' },
              createdAt: 0
            }
          }
        ]
      ]),
      { sourceNodes }
    )
    expect(stale.errors).toEqual([expect.stringContaining('out-removed')])
    expect(stale.value.has('in-value')).toBe(false)
  })
})
