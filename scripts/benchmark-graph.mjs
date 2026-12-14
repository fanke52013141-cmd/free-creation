/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { performance } from 'node:perf_hooks'
import { compileIterationGraph, topoSort } from '../src/renderer/src/engine/topology.ts'

function buildGraph(size) {
  const nodes = Array.from({ length: size }, (_, index) => ({
    id: `node-${index}`, type: index === 0 ? 'iterate' : 'processor'
  }))
  const edges = []
  const connect = (from, to) => edges.push({
    id: `e-${from}-${to}`,
    from: { nodeId: `node-${from}`, portId: from === 0 ? 'out-item' : 'out-value' },
    to: { nodeId: `node-${to}`, portId: 'in-value' }
  })
  for (let index = 1; index < size; index += 1) {
    connect(index - 1, index)
    if (index > 1 && index % 3 === 0) connect(index - 2, index)
  }
  return { nodes, edges }
}

console.log('Canvas Studio graph baseline (production implementation)')
console.log('size\tedges\ttopo ms\tloop ms\tjson ms')
for (const size of [100, 500, 1000]) {
  const graph = buildGraph(size)
  const start = performance.now()
  const result = topoSort(graph)
  const sorted = performance.now()
  const plan = compileIterationGraph(graph)
  const compiled = performance.now()
  JSON.stringify(graph)
  const end = performance.now()
  if (!result || plan.bodies.get('node-0')?.order.length !== size - 1) {
    throw new Error(`invalid execution plan for ${size} nodes`)
  }
  console.log([size, graph.edges.length, (sorted - start).toFixed(3), (compiled - sorted).toFixed(3), (end - compiled).toFixed(3)].join('\t'))
}
