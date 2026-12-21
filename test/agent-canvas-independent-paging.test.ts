import { expect, it } from 'vitest'
import { toGraphView, projectBackdrops, persistedBackdrops, resolvePatchReferences, type GraphPatchOp } from '../src/shared/agent-access/graph-ops'

it('retains old first-page caps, and exposes every edge and group beyond those caps', () => {
  const nodes = ['a', 'b'].map(id => ({
    id, type: 'text', contractVersion: 1, title: id, x: 0, y: 0, w: 100, h: 100,
    ports: [], content: { kind: 'empty' }
  }))
  const edges = Array.from({ length: 2001 }, (_, i) => ({
    id: 'edge' + String(i).padStart(5, '0'),
    from: { nodeId: 'a', portId: 'out-text' }, to: { nodeId: 'b', portId: 'in-text' }
  }))
  const groups = Array.from({ length: 201 }, (_, i) => ({
    id: 'group' + String(i).padStart(3, '0'), name: '组', nodeIds: ['a', 'b']
  }))
  const source = { nodes, edges, groups }
  const first = toGraphView(source, 0, 1)
  const last = toGraphView(source, 1, 1, { edges: { offset: 2000, limit: 2 }, groups: { offset: 200, limit: 2 } })
  expect(first.pages.edges).toEqual({ total: 2001, offset: 0, nextOffset: 2000 })
  expect(first.pages.groups).toEqual({ total: 201, offset: 0, nextOffset: 200 })
  expect(first.pages.nodes.nextOffset).toBe(1)
  expect(last.pages.edges.nextOffset).toBeNull()
  expect([...first.edges, ...last.edges].map(e => e.edgeId)).toEqual(edges.map(e => e.id))
  expect([...first.groups, ...last.groups].map(g => g.groupId)).toEqual(groups.map(g => g.id))
})
it('normalizes pre-title legacy boards, never exposes other shapes or metadata', () => {
  const board = { id: 'shape:m', typeName: 'shape', type: 'backdrop', x: 1, y: 2,
    props: { w: 10, h: 20, color: '#123456', fillOpacity: 0.4 }, meta: { note: 'secret' } }
  const expected = [{ backdropId: 'shape:m', x: 1, y: 2, w: 10, h: 20, nodeIds: [], title: '', color: '#123456', fillOpacity: 0.4 }]
  expect(projectBackdrops([board, { ...board, type: 'node-card' }])).toEqual(expected)
  expect(persistedBackdrops({ store: { m: board } })).toEqual(expected)
  expect(persistedBackdrops(undefined)).toEqual([])
})
it('prechecks a backdrop membership ref only after its declaration', () => {
  const create: GraphPatchOp = { action: 'node.create', ref: 'first', nodeType: 'image', x: 0, y: 0 }
  const board: GraphPatchOp = { action: 'backdrop.create', backdropId: 'shape:board', nodeIds: ['first', 'shape:second'] }
  const graph = { nodes: [{ id: 'shape:second' }], edges: [] }
  expect(resolvePatchReferences([create, board], graph)).toEqual({ ok: true })
  expect(resolvePatchReferences([board, create], graph)).toEqual({ ok: false, errors: [{ index: 0, code: 'NODE_NOT_FOUND' }] })
})
