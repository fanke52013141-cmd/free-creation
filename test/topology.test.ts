import { describe, expect, it } from 'vitest'
import type { CanvasEdge, CanvasNode } from '../src/shared/types'
import { topoSort } from '../src/renderer/src/engine/topology'

function node(id: string): CanvasNode {
  return {
    id,
    type: 'text',
    contractVersion: 1,
    title: id,
    x: 0,
    y: 0,
    w: 340,
    h: 200,
    ports: [],
    params: {},
    content: { kind: 'text', text: id },
    exec: { status: 'idle' },
    meta: { source: 'input', createdAt: 0 }
  }
}

function edge(from: string, to: string): CanvasEdge {
  return {
    id: `${from}->${to}`,
    from: { nodeId: from, portId: 'out-text' },
    to: { nodeId: to, portId: 'in-text' }
  }
}

describe('topoSort', () => {
  it('returns a stable dependency-first order', () => {
    const result = topoSort({
      nodes: ['a', 'b', 'c'].map(node),
      edges: [edge('a', 'c'), edge('b', 'c')]
    })
    expect(result?.map((item) => item.id)).toEqual(['a', 'b', 'c'])
  })

  it('returns null when the graph contains a cycle', () => {
    expect(
      topoSort({
        nodes: ['a', 'b'].map(node),
        edges: [edge('a', 'b'), edge('b', 'a')]
      })
    ).toBeNull()
  })

  it('ignores stale edge references without invalidating the graph', () => {
    const result = topoSort({ nodes: [node('a')], edges: [edge('missing', 'a')] })
    expect(result?.map((item) => item.id)).toEqual(['a'])
  })
})

import { compileIterationGraph } from '../src/renderer/src/engine/topology'
import { iterationBodyFingerprint } from '../src/renderer/src/engine/iteration-fingerprint'
import type { ContractOutputs } from '@shared/engine/inputs'

function loopNode(id: string): CanvasNode {
  return { ...node(id), type: 'iterate' }
}

function connect(from: string, portId: string, to: string, order?: number): CanvasEdge {
  return { ...edge(from, to), from: { nodeId: from, portId }, connectOrder: order }
}

describe('production iteration graph plan', () => {
  it('ENG-08 lifts external inputs to the owning loop while leaving aggregate consumers outside', () => {
    const nodes = [loopNode('loop'), ...['root', 'style', 'body', 'sink'].map(node)]
    const edges = [
      edge('root', 'style'),
      connect('loop', 'out-item', 'body'),
      edge('style', 'body'),
      connect('loop', 'out-items', 'sink'),
      edge('body', 'sink')
    ]
    const plan = compileIterationGraph({ nodes, edges })
    expect(plan.order?.map((item) => item.id)).toEqual(['root', 'style', 'loop', 'body', 'sink'])
    expect(plan.bodies.get('loop')?.order).toEqual(['body'])
    expect(plan.bodies.get('loop')?.external).toEqual([edge('style', 'body')])
    expect(plan.incoming.has('loop')).toBe(false)
  })

  it('ENG-11 separates nested ownership, rejects sibling writes and detects cycles', () => {
    const nodes = [loopNode('outer'), loopNode('inner'), node('item'), node('aggregate')]
    const edges = [
      connect('outer', 'out-item', 'inner'),
      connect('inner', 'out-item', 'item'),
      connect('inner', 'out-items', 'aggregate')
    ]
    const plan = compileIterationGraph({ nodes, edges })
    expect(plan.bodies.get('outer')?.order).toEqual(['inner', 'aggregate'])
    expect(plan.bodies.get('inner')?.order).toEqual(['item'])
    expect(
      compileIterationGraph({
        nodes,
        edges: [connect('outer', 'out-item', 'item'), connect('inner', 'out-item', 'item')]
      }).invalidScope
    ).toContain('独立循环')
    expect(
      compileIterationGraph({ nodes, edges: [...edges, edge('item', 'inner')] }).order
    ).toBeNull()
  })

  it.each([50, 100, 200, 400])('ENG-11 indexes a chain once in O(E): %i edges', (size) => {
    const nodes = [loopNode('loop'), ...Array.from({ length: size }, (_, i) => node('n' + i))]
    const edges = nodes
      .slice(1)
      .map((target, i) => connect(nodes[i].id, i ? 'out-text' : 'out-item', target.id))
    let reads = 0
    const counted = new Proxy(edges, {
      get(target, key, receiver) {
        if (/^\d+$/.test(String(key))) reads++
        return Reflect.get(target, key, receiver)
      }
    })
    const plan = compileIterationGraph({ nodes, edges: counted })
    expect(plan.bodies.get('loop')?.order).toHaveLength(size)
    expect(reads).toBeLessThanOrEqual(size * 2)
    for (let item = 0; item < 100; item++) expect(plan.bodies.get('loop')?.order).toHaveLength(size)
    expect(reads).toBeLessThanOrEqual(size * 2)
  })

  it('ENG-11/12 retains all 500 fan-out children exactly once with duplicate and stale edges', () => {
    const nodes = [loopNode('loop'), ...Array.from({ length: 500 }, (_, i) => node('n' + i))]
    const edges = nodes.slice(1).map((target) => connect('loop', 'out-item', target.id))
    edges.push(edges[0], connect('loop', 'out-item', 'deleted'))
    const compiled = compileIterationGraph({ nodes, edges })
    expect(compiled.order).toHaveLength(501)
    expect(compiled.bodies.get('loop')?.order).toEqual(nodes.slice(1).map((target) => target.id))
    expect(compiled.bodyIds.has('deleted')).toBe(false)
  })

  it('ENG-03 hashes actual external value/version, contract, port, input order; not layout or run ID', () => {
    const nodes = [loopNode('loop'), node('body'), node('a'), node('b')]
    const edges = [
      connect('loop', 'out-item', 'body'),
      connect('a', 'out-text', 'body', 1),
      connect('b', 'out-text', 'body', 2)
    ]
    const inputs = new Map<string, ContractOutputs>([
      [
        'a',
        {
          'out-text': {
            value: { kind: 'text', text: 'red' },
            source: {
              nodeId: 'a',
              portId: 'out-text',
              runId: 'run-1',
              assetId: 'a',
              versionId: 'v1'
            },
            type: 'text',
            createdAt: 100
          }
        }
      ]
    ])
    const digest = (): string =>
      iterationBodyFingerprint(compileIterationGraph({ nodes, edges }), 'loop', inputs)
    const original = digest()
    const packet = inputs.get('a')!['out-text']!
    packet.createdAt++
    packet.source.runId = 'run-2'
    nodes[1].x += 10
    edges.reverse()
    expect(digest()).toBe(original)
    packet.source.versionId = 'v2'
    expect(digest()).not.toBe(original)
    packet.source.versionId = 'v1'
    edges[0].connectOrder = 0
    expect(digest()).not.toBe(original)
    edges[0].connectOrder = 2
    edges[0].to.portId = 'in-context'
    expect(digest()).not.toBe(original)
    edges[0].to.portId = 'in-text'
    nodes[1].contractVersion++
    expect(digest()).not.toBe(original)
  })
})
