import type { CompositeManifest } from '../../src/shared/composite/manifest'

export function publishedTextFlow(): CompositeManifest {
  return {
    schemaVersion: 1, runtimeVersion: 2, capabilityId: 'expand-text', version: '1.0', name: '展开文本',
    inputs: [],
    outputs: [{
      id: 'result', label: '结果', type: 'text', required: true, cardinality: 'one',
      source: { nodeId: 'n1', portId: 'out-text' }
    }],
    graph: {
      nodes: [{
        id: 'n1', nodeType: 'text', contractVersion: 3, title: '文本',
        dx: 20, dy: 30, w: 340, h: 260, text: 'result',
        ports: [{ id: 'out-text', name: '文本', dir: 'out', type: 'text', required: true, cardinality: 'one' }]
      }],
      edges: []
    },
    dependencies: [{ kind: 'node', id: 'text', contractVersion: 3 }]
  }
}
