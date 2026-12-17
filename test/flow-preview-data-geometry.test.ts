// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { compiledPreviewPortAnchors } from '@renderer/canvas/flow-preview-data-geometry'
import type { FlowBuildPreviewLike } from '@renderer/canvas/flow-build-preview-store'

vi.mock('@renderer/nodes/registry', () => {
  const inPorts = [
    { id: 'in-text', type: 'text', dir: 'in' },
    { id: 'in-json', type: 'json', dir: 'in' }
  ]
  const outPorts = [
    { id: 'out-text', type: 'text', dir: 'out' },
    { id: 'out-json', type: 'json', dir: 'out' }
  ]
  const spec = { contractVersion: 1, defaultSize: { w: 340, h: 300 }, ports: { in: inPorts, out: outPorts } }
  return {
    getNodeType: (id: string) => id === 'fixture' ? spec : undefined,
    getNodePorts: (_spec: typeof spec, shape: { props: { config: string } }) =>
      shape.props.config === 'invalid' ? (() => { throw new Error('invalid dynamic ports') })() : spec.ports,
    portOffsets: (count: number, h: number) => Array.from({ length: count }, (_, i) => h * (i + 1) / (count + 1))
  }
})

function data(overrides: Partial<FlowBuildPreviewLike> = {}): FlowBuildPreviewLike {
  const a = { id: 'shape:a', type: 'fixture', x: 100, y: 180, title: 'A', text: '', config: '{}', contractVersion: 1 }
  const b = { ...a, id: 'shape:b', title: 'B', x: 600, y: 220 }
  return {
    source: 'graph', state: 'preview', buildId: 'fixture', projectId: 'p', nodeId: a.id,
    semanticRevision: 'r', nodes: [a, b],
    edges: ['json', 'text'].map((kind) => ({
      from: { nodeId: a.id, portId: 'out-' + kind },
      to: { nodeId: b.id, portId: 'in-' + kind }
    })),
    ...overrides
  }
}

describe('compiled FlowGraph preview data-edge geometry', () => {
  it('uses bound declaration slots and the same world-space port inset as committed edges', () => {
    const proof = compiledPreviewPortAnchors(data())
    expect([...proof.values()]).toEqual([
      { start: { x: 464, y: 380 }, end: { x: 576, y: 420 }, backward: false },
      { start: { x: 464, y: 280 }, end: { x: 576, y: 320 }, backward: false }
    ])
  })

  it('keeps out on the right, in on the left for a reverse curve', () => {
    const seeded = data()
    const proof = compiledPreviewPortAnchors(data({
      nodes: seeded.nodes.map((n, i) => ({ ...n, x: i === 0 ? 600 : 100 }))
    }))
    expect(proof.get('data-0')).toEqual({
      start: { x: 964, y: 380 }, end: { x: 76, y: 420 }, backward: true
    })
  })

  it('does not assert an anchor for existing, absent, invalid or unresolved endpoints', () => {
    const seeded = data()
    expect(compiledPreviewPortAnchors(data({ source: undefined })).size).toBe(0)
    expect(compiledPreviewPortAnchors(data({ nodes: seeded.nodes.slice(0, 1) })).size).toBe(0)
    expect(compiledPreviewPortAnchors(data({
      edges: [{ from: { nodeId: 'shape:a', portId: '' }, to: { nodeId: 'shape:b', portId: 'in-json' } }]
    })).size).toBe(0)
    expect(compiledPreviewPortAnchors(data({
      edges: [{ from: { nodeId: 'shape:a', portId: 'unknown' }, to: { nodeId: 'shape:b', portId: 'in-json' } }]
    })).size).toBe(0)
    expect(compiledPreviewPortAnchors(data({
      nodes: seeded.nodes.map((node) => ({ ...node, config: 'invalid' }))
    })).size).toBe(0)
  })
})
