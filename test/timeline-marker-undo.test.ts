// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { Editor, createTLStore, createShapeId, defaultBindingUtils, defaultTools } from 'tldraw'
import { NodeCardUtil, type NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { markUndoPoint } from '@renderer/canvas/history'
import { planGraphPatch } from '@renderer/canvas/graph-patch'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { createEmptyTimeline } from '@shared/timeline'
import { compileTimelineEditPlan } from '@shared/timeline-edit-plan'
registerAllNodeTypes()
it('真实 tldraw 编辑器：一次撤销同时复原轨道文档与自动模式，一次重做恢复', () => {
  const shapeUtils = [NodeCardUtil, CarrierArrowUtil],
    e = new Editor({
      store: createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils }),
      shapeUtils,
      bindingUtils: defaultBindingUtils,
      tools: defaultTools,
      initialState: 'select',
      getContainer: () => document.createElement('div')
    })
  try {
    const id = createShapeId('timeline'),
      doc = createEmptyTimeline(),
      trackId = doc.tracks[0].id
    const text = JSON.stringify({
      ...doc,
      clips: [
        {
          id: 'a',
          trackId,
          kind: 'image',
          mediaId: 'm',
          mediaPath: 'p/m.png',
          startMs: 0,
          durationMs: 1000,
          inMs: 0,
          name: '图'
        }
      ]
    })
    e.createShape({
      id,
      type: 'node-card',
      props: { nodeType: 'timeline', title: '轨道', text, config: '{"assembleMode":"auto"}' }
    })
    markUndoPoint(e, 'seed')
    const target = compileTimelineEditPlan(
      text,
      {
        version: 1,
        markers: [{ action: 'place', markerId: 'p', clipId: 'a', trackId, startMs: 500 }]
      },
      new Map(),
      () => undefined
    )
    const p = planGraphPatch(
      e,
      [{ action: 'node.update', nodeId: id, text: target, config: { assembleMode: 'manual' } }],
      []
    )
    if (!p.ok) throw Error(p.issue.detail)
    e.run(() => p.plan.apply(e))
    markUndoPoint(e, 'agent-graph-patch')
    const read = () => (e.getShape(id) as NodeCardShape).props
    expect(read().text).toBe(target)
    expect(JSON.parse(read().config)).toMatchObject({ assembleMode: 'manual' })
    e.undo()
    expect(read().text).toBe(text)
    expect(JSON.parse(read().config)).toMatchObject({ assembleMode: 'auto' })
    e.redo()
    expect(read().text).toBe(target)
  } finally {
    e.dispose()
  }
}, 60_000)
