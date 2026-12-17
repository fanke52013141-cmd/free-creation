/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */
const assert = require('node:assert/strict')
const test = require('node:test')
const { createFixture, SCENARIOS, ANCHOR, REFERENCE } = require('./canvas-perf-fixtures.cjs')
const { options, percentile, metrics } = require('./benchmark-canvas-b0.cjs')
const { compare } = require('./compare-canvas-tiers.cjs')

test('seeded fixtures preserve visible location, stable identifiers and physical tldraw edge bindings', () => {
  for (const scenario of SCENARIOS) {
    const a = createFixture(50, scenario, 1)
    const b = createFixture(200, scenario, 1)
    assert.equal(a.hash, createFixture(50, scenario, 1).hash)
    assert.notEqual(a.hash, createFixture(50, scenario, 2).hash)
    assert.equal(a.fixedPrefix[0], ANCHOR)
    assert.equal(a.fixedPrefix[1], REFERENCE)
    assert.deepEqual(a.data.graph.nodes.slice(0, 50), b.data.graph.nodes.slice(0, 50))
    const store = a.data.tldrawSnapshot.store
    assert.equal(store['document:document'].gridSize, 10)
    assert.equal(a.recordCount, 2 + a.nodeCount + a.edgeCount * 3)
    const links = new Set()
    for (const [i, edge] of a.data.graph.edges.entries()) {
      const key = edge.from.nodeId + ':' + edge.from.portId + '>' + edge.to.nodeId + ':' + edge.to.portId
      assert.ok(!links.has(key))
      links.add(key)
      assert.ok(edge.from.nodeId < edge.to.nodeId)
      assert.equal(store[edge.id].type, 'arrow')
      assert.equal(store[`binding:b0-${i}-start`].toId, edge.from.nodeId)
      assert.equal(store[`binding:b0-${i}-end`].toId, edge.to.nodeId)
    }
    if (scenario === 'star') assert.equal(a.edgeCount, 49)
    if (scenario === 'dense') assert.ok(a.edgeCount > 3 * a.nodeCount)
  }
})
test('nearest-rank and sample validity retain small or coalesced trials as exploratory evidence', () => {
  assert.equal(percentile([], 0.95), null)
  assert.equal(percentile([90, 40, 2, 10, 33], 0.95), 90)
  const input = Array.from({ length: 360 }, (_, i) => ({ deliveredMs: i * 16.67, rafMs: 12 }))
  const raw = { input, ticks: [], longTasks: [] }
  const driver = Array.from({ length: 360 }, () => ({ lateMs: 2 }))
  const valid = metrics(Array(312).fill(16.67), [], raw, driver, {})
  assert.equal(valid.acceptedForComparison, true)
  assert.equal(valid.p95Ms, 16.67)
  assert.equal(valid.eventToNextRafP95Ms, 12)
  assert.equal(metrics(Array(299).fill(16.67), [], raw, driver, {}).acceptedForComparison, false)
  assert.equal(metrics(Array(312).fill(16.67), [], { ...raw, input: input.slice(0, 260) }, driver, {}).acceptedForComparison, false)
  assert.equal(metrics(Array(312).fill(16.67), [], raw, Array(360).fill({ lateMs: 35 }), {}).acceptedForComparison, false)
  assert.equal(options(['--hz', '30']).hz, 30)
  assert.throws(() => options(['--hz', '0']))
  assert.throws(() => options(['--sizes', '500,foo']))
  assert.throws(() => options(['--build', 'dev']))
  assert.throws(() => options(['--out', '--trace']))
})

const make = (side, patches = {}) => ({
  schemaVersion: 1, benchmark: 'native-unpackaged-build-canvas-b0',
  createdAt: side, artifact: { mode: 'production', sha256: side, sourceChanges: '' },
  protocol: { seed: 571926, dpr: 1, inputsPerGesture: 360, fixedScheduleHz: 60, window: {} },
  host: { cpu: 'fixture' },
  results: Array.from({ length: 7 }, () => {
    const action = { acceptedForComparison: true, p95Ms: side === 'A' ? 40 : 26,
      facts: { point: { x: 900, y: 410 } } }
    return { scenario: 'sparse', count: 500, fixture: { sha256: 'fixed-hash' }, status: 'passed',
      firstInteractiveMs: 50, asyncSave: { ms: 60 },
      initialSurface: { cssViewport: {}, viewport: {}, visibleCardIds: [ANCHOR, REFERENCE],
        anchor: { x: 305, y: 145, width: 340, height: 300 },
        reference: { x: 725, y: 145, width: 340, height: 300 } },
      runtime: { gpuStatus: 'software' },
      actions: { drag: action, pan: action, zoom: action },
      ...patches }
  })
})

test('matched comparison emits exact ratio and omits underpowered directional claims', () => {
  const baseline = make('A'), candidate = make('B')
  const valid = compare([baseline], [candidate]).comparisons[0]
  assert.equal(valid.actions.pan.comparable, true)
  assert.equal(valid.actions.pan.frameP95BaselineOverCandidate, 40 / 26)
  candidate.results.splice(1)
  const partial = compare([baseline], [candidate]).comparisons[0]
  assert.equal(partial.actions.pan.comparable, false)
  assert.equal(partial.actions.pan.frameP95BaselineOverCandidate, null)
})
test('mismatched baseline builds, fixture, visible scene or behavior cannot show a gain', () => {
  const baseline = make('A'), candidate = make('B')
  assert.throws(() => compare([baseline], [baseline]), /identical binaries/)
  assert.throws(() => compare([baseline], [{ ...candidate, artifact: { ...candidate.artifact, mode: 'qa' } }]),
    /incompatible measurement settings/)
  const mismatched = make('B', { fixture: { sha256: 'different' } })
  assert.deepEqual(compare([baseline], [mismatched]).comparisons[0].problems, ['different graph fixture'])
  const runtime = make('B', { runtime: { gpuStatus: 'hardware' } })
  assert.equal(compare([baseline], [runtime]).comparisons[0].actions.drag.comparable, false)
  const failed = make('B', { status: 'failed', error: 'synthetic integrity failure' })
  assert.equal(compare([baseline], [failed]).comparisons[0].actions.zoom.frameP95BaselineOverCandidate, null)
})
