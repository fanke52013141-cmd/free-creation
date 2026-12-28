import { describe, expect, it } from 'vitest'
import type { CompositeManifest } from '../src/shared/composite/manifest'
import { compositeExpandEntry } from '../src/main/agent-access/composite-expand-ops'

describe('composite.expand payload', () => {
  it('keeps the fixed graph topology and carries media only by source ID', () => {
    const manifest: CompositeManifest = {
      schemaVersion: 1,
      capabilityId: 'fixed-flow',
      version: '1.0',
      name: '固定节点流',
      inputs: [],
      outputs: [{
        id: 'result', label: '结果', type: 'text', required: true, cardinality: 'one',
        source: { nodeId: 'second', portId: 'out-text' }
      }],
      graph: {
        nodes: [
          {
            id: 'first', nodeType: 'text', contractVersion: 3, title: '输入',
            dx: 0, dy: 0, w: 340, h: 260, text: '正文', config: '{}',
            mediaRefs: [{ mediaId: 'source-media', mediaPath: 'projects/other/secret.png', mime: 'image/png' }]
          },
          {
            id: 'second', nodeType: 'text', contractVersion: 3, title: '输出',
            dx: 400, dy: 0, w: 340, h: 260, text: '', config: '{}'
          }
        ],
        edges: [{ from: { nodeId: 'first', portId: 'out-text' }, to: { nodeId: 'second', portId: 'in-text' }, order: 2 }]
      }
    }
    const entry = compositeExpandEntry(manifest)
    expect(entry.nodes[0]).toMatchObject({ media: { mediaId: 'source-media', mime: 'image/png' } })
    expect(JSON.stringify(entry)).not.toContain('projects/other/secret.png')
    expect(entry.edges).toEqual([{ fromIdx: 0, toIdx: 1, fromPort: 'out-text', toPort: 'in-text', connectOrder: 2 }])
  })
})
