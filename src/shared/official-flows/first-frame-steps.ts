import type { OfficialFlowDefinition } from './types'

/** Same data edges for the storyboard card shortcut and the bundled reusable flow.
 * The generic shortcut can generate an unreferenced shot; the official reference
 * workflow must have an actual bound image even when a row has no named asset slots. */
export function firstFrameLoopBody(
  requireReference = false
): Pick<OfficialFlowDefinition, 'nodes' | 'edges'> {
  return {
    nodes: [
      {
        nodeType: 'iterate',
        title: '逐镜运行',
        dx: 0,
        dy: 0,
        w: 340,
        h: 300,
        config: JSON.stringify({
          runMode: 'changed',
          onFailure: 'skip',
          maxRetries: 0,
          concurrency: 2
        })
      },
      {
        nodeType: 'image-gen',
        title: '生成本镜首帧',
        dx: 450,
        dy: 0,
        w: 340,
        h: 300,
        config: JSON.stringify({
          count: 1,
          ...(requireReference ? { requireReference: true } : {})
        })
      }
    ],
    edges: [{ fromIdx: 0, toIdx: 1, fromPort: 'out-item', toPort: 'in-prompt' }]
  }
}
