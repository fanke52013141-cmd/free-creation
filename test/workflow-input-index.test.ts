// @vitest-environment jsdom
import { performance } from 'node:perf_hooks'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { TLShapeId } from 'tldraw'
import type { WorkflowInput } from '@shared/agent-access/run-ops'
import type { CanvasNode, CanvasEdge, PortDecl } from '@shared/types'
import { portsOf } from '@renderer/engine/contracts'
import { previewWorkflowInputs, runWorkflow } from '@renderer/engine/executor'
import { compileIterationGraph } from '@renderer/engine/topology'
import {
  collectWorkflowInputGaps,
  missingWorkflowPorts,
  type WorkflowInputGap
} from '@renderer/engine/workflow-inputs'
import { buildFlowEditor, installWindowApi, resetEnginePhase } from './helpers/flowHarness'
import { registerAllNodeTypes } from './helpers/registerNodes'

beforeAll(() => registerAllNodeTypes())
type ReadProps = Parameters<typeof collectWorkflowInputGaps>[3]
const blank = (): { text: string } => ({ text: '' })
function port(id: string, extras: Partial<PortDecl> = {}): PortDecl {
  return { id, name: id, dir: 'in', type: 'text', required: true, cardinality: 'one', ...extras }
}
function node(
  id: string,
  type: CanvasNode['type'],
  ports: PortDecl[] = [],
  params: CanvasNode['params'] = {}
): CanvasNode {
  return {
    id,
    type,
    title: id,
    ports,
    params,
    content: { kind: 'empty' },
    exec: { status: 'idle' },
    meta: { source: 'input', createdAt: 1 },
    contractVersion: 1,
    x: 0,
    y: 0,
    w: 300,
    h: 240
  }
}
function edge(
  id: string,
  from: string,
  to: string,
  portId: string,
  connectOrder?: number
): CanvasEdge {
  return {
    id,
    from: { nodeId: from, portId: 'out-text' },
    to: { nodeId: to, portId },
    ...(connectOrder === undefined ? {} : { connectOrder })
  }
}
function temporary(nodeId: string, portId: string, text = '本次输入'): WorkflowInput {
  return { nodeId, portId, value: { kind: 'text', text } }
}

// Exact prior workflowPortGaps loop, including image-source and explicit-value behavior.
function legacy(
  order: readonly CanvasNode[],
  edges: readonly CanvasEdge[],
  supplied: readonly WorkflowInput[],
  readProps: ReadProps
): WorkflowInputGap[] {
  return order.flatMap((n) => {
    const props = readProps(n.id)
    if (!props) return []
    const ports = missingWorkflowPorts(n, props.text, edges, new Map(), supplied)
    if (n.type === 'image' && (!props.mediaId || !props.mediaPath)) {
      const source = portsOf(n).out.find((p) => p.id === 'out-image')
      if (source) ports.push(source)
    }
    return ports
      .filter((p) => !supplied.some((item) => item.nodeId === n.id && item.portId === p.id))
      .map((p) => ({ nodeId: n.id, title: n.title || n.type, port: p }))
  })
}
function compositeWithDefault(id: string): CanvasNode {
  const manifest = {
    schemaVersion: 1,
    runtimeVersion: 2,
    capabilityId: 'loft',
    version: '1.0',
    name: '模型前检查',
    inputs: [
      {
        id: 'body',
        label: '默认输入',
        type: 'text',
        required: true,
        cardinality: 'one',
        defaultValue: { kind: 'text', text: '固定内容' },
        targets: [{ nodeId: 'n1', portId: 'in-text' }]
      }
    ],
    outputs: [
      {
        id: 'out',
        label: '结果',
        type: 'text',
        required: true,
        cardinality: 'one',
        source: { nodeId: 'n1', portId: 'out-text' }
      }
    ],
    graph: {
      nodes: [
        {
          id: 'n1',
          nodeType: 'text',
          contractVersion: 3,
          title: '文本',
          dx: 0,
          dy: 0,
          w: 300,
          h: 240
        }
      ],
      edges: []
    }
  }
  return node(id, 'composite', [port('in-body')], { config: JSON.stringify({ manifest }) })
}

describe('indexed workflow input forms', () => {
  it('retains declared port order, schema, explicit duplicate choices, and a composite default', () => {
    const choice = port('in-action', {
      type: 'json',
      schema: { id: 'json.any', version: 1 },
      exclusiveGroup: 'form',
      cardinality: 'many'
    })
    const alternatives = [port('in-script', { exclusiveGroup: 'form' }), choice]
    const flexible = node('shape:params', 'code', [...alternatives, port('in-extra')])
    const allowed = node('shape:default', 'code', alternatives)
    const present = node('shape:filled', 'code', alternatives)
    const composite = compositeWithDefault('shape:flow')
    const order = [allowed, flexible, present, composite]
    const edges = [
      edge('invalid-elsewhere', 'absent', 'not-visible', 'in-script'),
      edge('chosen', 'shape:default', present.id, 'in-action')
    ]
    const supplied = [
      temporary(flexible.id, 'not-a-real-port'),
      { nodeId: flexible.id, portId: 'in-action', value: { kind: 'json', data: { shot: 1 } } },
      temporary(flexible.id, 'in-script'),
      { nodeId: flexible.id, portId: 'in-action', value: { kind: 'json', data: { shot: 2 } } }
    ]
    const compiled = compileIterationGraph({ nodes: order, edges })
    expect(compiled.preflightIncoming).toBe(compiled.incoming)
    const empty = collectWorkflowInputGaps(order, compiled.preflightIncoming, [], blank)
    expect(empty.map((g) => [g.nodeId, g.port.id])).toEqual([
      [allowed.id, 'in-script'],
      [flexible.id, 'in-script'],
      [flexible.id, 'in-extra']
    ])
    const indexed = collectWorkflowInputGaps(order, compiled.preflightIncoming, supplied, blank)
    expect(indexed).toEqual(legacy(order, edges, supplied, blank))
    expect(indexed.map((g) => [g.nodeId, g.port.id])).toEqual([
      [allowed.id, 'in-script'],
      [flexible.id, 'in-extra']
    ])
    const only = compileIterationGraph({ nodes: [node('shape:json', 'code', [choice])], edges: [] })
    expect(
      collectWorkflowInputGaps(only.order!, only.preflightIncoming, [], blank)[0].port
    ).toEqual(choice)
  })

  it('preserves a legacy dangling source for the form only, without promoting a phantom dependency or reordering edges', () => {
    const nodes = [node('s', 'text'), node('t', 'text', [port('in-text')])]
    const edges = [
      edge('z', 's', 't', 'in-note', 3),
      edge('a', 'missing', 't', 'in-text', 2),
      edge('b', 's', 't', 'in-other', 1)
    ]
    const plan = compileIterationGraph({ nodes, edges })
    expect(plan.incoming.get('t')?.map((e) => e.id)).toEqual(['z', 'b'])
    expect(plan.preflightIncoming.get('t')?.map((e) => e.id)).toEqual(['z', 'a', 'b'])
    expect(plan.order?.map((n) => n.id)).toEqual(['s', 't'])
    expect(collectWorkflowInputGaps([nodes[1]], plan.preflightIncoming, [], blank)).toEqual([])
    expect(
      missingWorkflowPorts(nodes[1], '', plan.incoming.get('t') ?? [], new Map(), []).map(
        (p) => p.id
      )
    ).toEqual(['in-text'])
  })

  it('omits a missing card, preserves media source input and keeps direct and workflow preview results aligned', async () => {
    const media = node('shape:crop-source', 'image', [
      port('out-image', { type: 'image', dir: 'out' })
    ])
    const absent = node('shape:missing', 'text')
    const plan = compileIterationGraph({ nodes: [media, absent], edges: [] })
    const props: ReadProps = (id) =>
      id === media.id ? { text: '', mediaId: 'ref', mediaPath: '' } : undefined
    expect(
      collectWorkflowInputGaps(plan.order!, plan.preflightIncoming, [], props).map((g) => g.port.id)
    ).toEqual(['out-image'])
    expect(
      collectWorkflowInputGaps(
        plan.order!,
        plan.preflightIncoming,
        [{ nodeId: media.id, portId: 'out-image', value: { kind: 'media', mediaId: 'ref' } }],
        props
      )
    ).toEqual([])
    const flow = buildFlowEditor(
      [
        { id: 'shape:first', nodeType: 'text' },
        { id: 'shape:then', nodeType: 'text' }
      ],
      [{ from: 'shape:first', to: 'shape:then', fromPort: 'out-text', toPort: 'in-text' }]
    )
    expect(previewWorkflowInputs(flow.editor, ['shape:then'])).toMatchObject({
      nodeCount: 2,
      missing: [{ nodeId: 'shape:first', portId: 'in-text', type: 'text' }]
    })
    expect(() => previewWorkflowInputs(flow.editor, ['shape:absent'])).toThrow('NODE_NOT_FOUND')
    resetEnginePhase()
    const reset = installWindowApi({})
    try {
      const requestInputs = vi.fn(async () => null)
      await expect(runWorkflow(flow.editor, 'p', [], { requestInputs })).resolves.toBe('cancelled')
      expect(requestInputs).toHaveBeenCalledTimes(1)
      expect(requestInputs).toHaveBeenCalledWith(
        expect.objectContaining({
          gaps: [
            expect.objectContaining({
              nodeId: 'shape:first',
              port: expect.objectContaining({ id: 'in-text' })
            })
          ]
        })
      )
    } finally {
      reset()
    }
  })

  it('continues to reject a cycle and excludes iteration body cards from the whole-flow form', () => {
    const simple = [
      { id: 'a', nodeType: 'text' },
      { id: 'b', nodeType: 'text' }
    ]
    const cycle = buildFlowEditor(simple, [
      {
        from: 'a',
        to: 'b',
        fromPort: 'out-text',
        toPort: 'in-text'
      },
      {
        from: 'b',
        to: 'a',
        fromPort: 'out-text',
        toPort: 'in-text'
      }
    ])
    expect(() => previewWorkflowInputs(cycle.editor, ['b'])).toThrow('WORKFLOW_CYCLE')
    const iteration = buildFlowEditor(
      [
        { id: 'loop', nodeType: 'iterate' },
        { id: 'participant', nodeType: 'text' },
        { id: 'outer', nodeType: 'processor' }
      ],
      [
        { from: 'loop', to: 'participant', fromPort: 'out-item', toPort: 'in-text' },
        { from: 'loop', to: 'outer', fromPort: 'out-items', toPort: 'in-value' }
      ]
    )
    const preview = previewWorkflowInputs(iteration.editor, ['outer'])
    expect(preview.nodeCount).toBe(2)
    expect(preview.missing.map((g) => g.nodeId)).toEqual(['loop'])
  })

  it('matches the previous scan by value and order across 256 deterministic mixed graphs', () => {
    for (let seed = 1; seed <= 256; seed++) {
      let state = seed
      const rnd = (size: number): number => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return (state >>> 8) % size
      }
      const types = [
        'text',
        'ai-process',
        'structured',
        'processor',
        'chat',
        'image',
        'code',
        'json'
      ] as const
      const nodes = Array.from({ length: 9 + rnd(45) }, (_, index) => {
        const type = types[rnd(types.length)]
        const ports =
          rnd(3) === 0 && type !== 'image'
            ? [
                port('in-x'),
                port('in-text', { required: false }),
                port('in-json', {
                  type: 'json',
                  required: false,
                  schema: { id: 'json.any', version: 1 }
                }),
                port('in-a', { exclusiveGroup: 'one' }),
                port('in-b', { exclusiveGroup: 'one' })
              ]
            : []
        return node('node-' + index, type, ports)
      })
      const edges = Array.from({ length: rnd(nodes.length * 5) }, (_, i) => {
        const to = 1 + rnd(nodes.length - 1)
        return edge(
          'e-' + i,
          rnd(8) === 0 ? 'removed' : 'node-' + rnd(to),
          rnd(9) === 0 ? 'missing-target' : nodes[to].id,
          ['in-x', 'in-text', 'in-json', 'in-a', 'in-b', 'in-value'][rnd(6)],
          rnd(32)
        )
      })
      const supplied = Array.from({ length: rnd(nodes.length * 3) }, () =>
        temporary(nodes[rnd(nodes.length)].id, ['in-text', 'in-b', 'out-image', 'in-a'][rnd(4)])
      )
      const read = new Map(
        nodes.map((n) => [
          n.id,
          rnd(10) === 0
            ? undefined
            : {
                text: ['', '正 文', '{"messages":[{"role":"user"}]}'][rnd(3)],
                mediaId: rnd(2) ? 'frozen-media' : '',
                mediaPath: rnd(3) ? 'frozen-file' : ''
              }
        ])
      )
      const plan = compileIterationGraph({ nodes, edges })
      expect(plan.order).not.toBeNull()
      const lookup = (id: string) => read.get(id)
      expect(
        collectWorkflowInputGaps(plan.order!, plan.preflightIncoming, supplied, lookup),
        String(seed)
      ).toEqual(legacy(plan.order!, edges, supplied, lookup))
    }
  })
})

// A/B benchmark, opt-in: timings are reported, not flaky CI pass/fail assertions.
if (process.env.FREE_CREATION_BENCH_PREFLIGHT === '1') {
  it('reports 50/500/1000-node scan/index p50 and p95, separately with fresh and reused plans', () => {
    function pct(values: number[], q: number): number {
      const sorted = [...values].sort((a, b) => a - b)
      return Number(sorted[Math.floor(q * (sorted.length - 1))].toFixed(4))
    }
    const fixtures = []
    for (const count of [50, 500, 1000]) {
      const nodes = Array.from({ length: count }, (_, i) =>
        node('n-' + i, 'processor', [port('in-value')])
      )
      const edges = nodes
        .slice(1)
        .flatMap((n, i) =>
          Array.from({ length: Math.min(4, i + 1) }, (_, j) =>
            edge('edge-' + i + '-' + j, nodes[i - j].id, n.id, 'in-value', j + 1)
          )
        )
      const graph = { nodes, edges }
      const plan = compileIterationGraph(graph)
      const modes = {
        legacyReused: () => legacy(plan.order!, edges, [], blank),
        indexedReused: () =>
          collectWorkflowInputGaps(plan.order!, plan.preflightIncoming, [], blank),
        legacyFresh: () => legacy(compileIterationGraph(graph).order!, edges, [], blank),
        indexedFresh: () => {
          const fresh = compileIterationGraph(graph)
          return collectWorkflowInputGaps(fresh.order!, fresh.preflightIncoming, [], blank)
        }
      }
      expect(modes.indexedFresh()).toEqual(modes.legacyFresh())
      const names = Object.keys(modes) as Array<keyof typeof modes>
      const samples = Object.fromEntries(names.map((n) => [n, [] as number[]])) as Record<
        keyof typeof modes,
        number[]
      >
      for (let pass = 0; pass < 60; pass++) {
        for (const name of pass % 2 === 0 ? names : [...names].reverse()) {
          const start = performance.now()
          modes[name]()
          if (pass >= 10) samples[name].push(performance.now() - start)
        }
      }
      fixtures.push({
        nodes: count,
        edges: edges.length,
        ...Object.fromEntries(
          names.map((n) => [n, { p50: pct(samples[n], 0.5), p95: pct(samples[n], 0.95) }])
        )
      })
    }
    process.stdout.write(
      'WORKFLOW_PREFLIGHT_BENCHMARK ' +
        JSON.stringify({ unit: 'ms', runsPerCase: 50, fixtures }) +
        '\n'
    )
  }, 30000)
}
