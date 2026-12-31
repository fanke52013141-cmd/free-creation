// @vitest-environment jsdom
import { expect, it } from 'vitest'
import {
  createTLStore,
  Editor,
  createShapeId,
  defaultBindingUtils,
  defaultTools,
  type TLPointerEventInfo
} from 'tldraw'
import { NodeCardUtil, type NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { markUndoPoint, applyCanvasDocumentHistory } from '@renderer/canvas/history'
import { registerAllNodeTypes } from './helpers/registerNodes'
registerAllNodeTypes()

it('one real canvas-history undo restores the sentinel after right-click and blank-canvas focus', () => {
  const utils = [NodeCardUtil, CarrierArrowUtil]
  const editor = new Editor({
    store: createTLStore({ shapeUtils: utils, bindingUtils: defaultBindingUtils }),
    shapeUtils: utils,
    bindingUtils: defaultBindingUtils,
    tools: defaultTools,
    initialState: 'select',
    getContainer: () => document.createElement('div')
  })
  try {
    const contextNode = createShapeId('context-node'),
      sentinel = createShapeId('sentinel')
    editor.createShape({
      id: contextNode,
      type: 'node-card',
      x: 0,
      y: 0,
      props: { nodeType: 'text', title: 'context' }
    } as never)
    editor.createShape({
      id: sentinel,
      type: 'node-card',
      x: 650,
      y: 0,
      props: { nodeType: 'text', title: 'original' }
    } as never)
    editor.clearHistory()
    editor.updateShape({ id: sentinel, type: 'node-card', props: { title: 'sentinel edit' } })
    markUndoPoint(editor, 'agent-graph-patch')
    const pointer = {
      type: 'pointer',
      pointerId: 1,
      isPen: false,
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      accelKey: false
    } as const
    // Real tldraw selection tool dispatch, not an asserted/fabricated history step.
    const hit = editor.getShape(contextNode)!
    editor.dispatch({
      ...pointer,
      name: 'pointer_down',
      target: 'shape',
      shape: hit,
      button: 2,
      point: { x: 30, y: 30 }
    } satisfies TLPointerEventInfo)
    editor.dispatch({
      ...pointer,
      name: 'pointer_up',
      target: 'shape',
      shape: hit,
      button: 2,
      point: { x: 30, y: 30 }
    } satisfies TLPointerEventInfo)
    expect(editor.getSelectedShapeIds()).toEqual([contextNode])
    const afterContextSelection = {
      canUndo: editor.canUndo(),
      selected: editor.getSelectedShapeIds().length
    }
    editor.dispatch({
      ...pointer,
      name: 'pointer_down',
      target: 'canvas',
      button: 0,
      point: { x: 500, y: 600 }
    } satisfies TLPointerEventInfo)
    editor.dispatch({
      ...pointer,
      name: 'pointer_up',
      target: 'canvas',
      button: 0,
      point: { x: 500, y: 600 }
    } satisfies TLPointerEventInfo)
    expect(editor.getSelectedShapeIds()).toEqual([])
    const beforeUndo = editor.store.getStoreSnapshot('document')
    expect(editor.getShape<NodeCardShape>(sentinel)!.props.title).toBe('sentinel edit')
    expect(applyCanvasDocumentHistory(editor, 'undo')).toBe('document')
    console.info(
      JSON.stringify({
        afterContextSelection,
        selectionAfterUndo: editor.getSelectedShapeIds().length,
        titleAfterUndo: editor.getShape<NodeCardShape>(sentinel)!.props.title,
        documentChanged:
          JSON.stringify(editor.store.getStoreSnapshot('document')) !== JSON.stringify(beforeUndo)
      })
    )
    expect(editor.getShape<NodeCardShape>(sentinel)!.props.title).toBe('original')
    expect(applyCanvasDocumentHistory(editor, 'redo')).toBe('document')
    expect(editor.getShape<NodeCardShape>(sentinel)!.props.title).toBe('sentinel edit')
  } finally {
    editor.dispose()
  }
})

function documentHistoryFixture() {
  const utils = [NodeCardUtil, CarrierArrowUtil]
  const editor = new Editor({
    store: createTLStore({ shapeUtils: utils, bindingUtils: defaultBindingUtils }),
    shapeUtils: utils,
    bindingUtils: defaultBindingUtils,
    tools: defaultTools,
    initialState: 'select',
    getContainer: () => document.createElement('div')
  })
  const a = createShapeId('a'),
    b = createShapeId('b'),
    c = createShapeId('c')
  for (const [id, x] of [
    [a, 0],
    [b, 600],
    [c, 1200]
  ] as const)
    editor.createShape({
      id,
      type: 'node-card',
      x,
      y: 0,
      props: { nodeType: 'text', title: id }
    } as never)
  editor.clearHistory()
  const title = (id: typeof a) => editor.getShape<NodeCardShape>(id)?.props.title
  const select = (id: typeof a) => {
    editor.markHistoryStoppingPoint('actual selection')
    editor.select(id)
  }
  const blank = () => {
    editor.markHistoryStoppingPoint('actual clear')
    editor.selectNone()
  }
  return { editor, a, b, c, title, select, blank }
}

it('one business undo/redo traverses many session-only groups but never crosses a second real document group', () => {
  const { editor, a, b, c, title, select, blank } = documentHistoryFixture()
  try {
    editor.updateShape({ id: a, type: 'node-card', props: { title: 'first document edit' } })
    markUndoPoint(editor, 'first')
    for (const id of [b, c, a, b, c, a, b, c]) select(id)
    blank()
    editor.run(() => {
      editor.updateShape({ id: b, type: 'node-card', props: { title: 'second document edit' } })
      editor.select(b)
    })
    markUndoPoint(editor, 'mixed document and selection')
    for (const id of [a, c, b, a, c, b]) select(id)
    blank()
    expect(applyCanvasDocumentHistory(editor, 'undo')).toBe('document')
    expect(title(a)).toBe('first document edit')
    expect(title(b)).toBe(b)
    expect(title(c)).toBe(c)
    expect(applyCanvasDocumentHistory(editor, 'redo')).toBe('document')
    expect(title(a)).toBe('first document edit')
    expect(title(b)).toBe('second document edit')
    expect(applyCanvasDocumentHistory(editor, 'undo')).toBe('document')
    expect(title(b)).toBe(b)
    expect(applyCanvasDocumentHistory(editor, 'undo')).toBe('document')
    expect(title(a)).toBe(a)
    expect(applyCanvasDocumentHistory(editor, 'redo')).toBe('document')
    expect(title(a)).toBe('first document edit')
    expect(title(b)).toBe(b)
    expect(applyCanvasDocumentHistory(editor, 'redo')).toBe('document')
    expect(title(b)).toBe('second document edit')
    expect(applyCanvasDocumentHistory(editor, 'redo')).toBe('exhausted')
    expect(title(b)).toBe('second document edit')
  } finally {
    editor.dispose()
  }
})

it('empty and selection-only history never creates a document write or document outcome', () => {
  const { editor, a, b, c, select, blank } = documentHistoryFixture()
  try {
    const original = editor.store.getStoreSnapshot('document')
    expect(applyCanvasDocumentHistory(editor, 'undo')).toBe('exhausted')
    expect(applyCanvasDocumentHistory(editor, 'redo')).toBe('exhausted')
    select(a)
    select(b)
    select(c)
    blank()
    expect(applyCanvasDocumentHistory(editor, 'undo')).toBe('exhausted')
    expect(editor.store.getStoreSnapshot('document')).toEqual(original)
    expect(applyCanvasDocumentHistory(editor, 'redo')).toBe('exhausted')
    expect(editor.store.getStoreSnapshot('document')).toEqual(original)
  } finally {
    editor.dispose()
  }
})

it('selection-only gesture cancellation uses the original bail and leaves document undo/redo intact', () => {
  const { editor, a, b, c, title } = documentHistoryFixture()
  try {
    editor.updateShape({ id: a, type: 'node-card', props: { title: 'user document edit' } })
    markUndoPoint(editor, 'document')
    editor.select(b)
    markUndoPoint(editor, 'before gesture')
    const gesture = editor.markHistoryStoppingPoint('selection gesture')
    editor.select(a, c)
    expect(editor.getSelectedShapeIds()).toEqual([a, c])
    editor.bailToMark(gesture)
    expect(editor.getSelectedShapeIds()).toEqual([b])
    expect(title(a)).toBe('user document edit')
    expect(applyCanvasDocumentHistory(editor, 'undo')).toBe('document')
    expect(title(a)).toBe(a)
    expect(applyCanvasDocumentHistory(editor, 'redo')).toBe('document')
    expect(title(a)).toBe('user document edit')
  } finally {
    editor.dispose()
  }
})

it('mixed deletion and selection remains one document undo and redo preserving independent nodes', () => {
  const { editor, a, b, c, select } = documentHistoryFixture()
  try {
    select(a)
    editor.deleteShapes([a])
    markUndoPoint(editor, 'node deletion')
    select(b)
    select(c)
    expect(editor.getShape(a)).toBeUndefined()
    expect(applyCanvasDocumentHistory(editor, 'undo')).toBe('document')
    expect(editor.getShape(a)).toBeDefined()
    expect(editor.getShape(b)).toBeDefined()
    expect(editor.getShape(c)).toBeDefined()
    expect(applyCanvasDocumentHistory(editor, 'redo')).toBe('document')
    expect(editor.getShape(a)).toBeUndefined()
    expect(editor.getShape(b)).toBeDefined()
    expect(editor.getShape(c)).toBeDefined()
  } finally {
    editor.dispose()
  }
})
