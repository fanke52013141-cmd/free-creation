// @vitest-environment jsdom
// Real whole-canvas compiler, GUI engine, node executors and run records; in-memory Editor, no real provider.
import { webcrypto } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { planWholeCanvas, runAdmittedWholeCanvas } from '@renderer/engine/whole-canvas-run'
import { readNodeRunRecord } from '@renderer/engine/runRecord'
import { getNodeType } from '@renderer/nodes/registry'
import { useConfirmStore } from '@renderer/stores/confirm'
import { usePendingInputs } from '@renderer/stores/workflowInput'
import type { Editor } from 'tldraw'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { buildFlowEditor, flowNode, resetEnginePhase } from './helpers/flowHarness'

const project = 'qa-canvas'
const nativeCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
beforeAll(() => {
  registerAllNodeTypes()
  if (!globalThis.crypto?.subtle)
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto })
})
afterAll(() => {
  if (nativeCrypto) Object.defineProperty(globalThis, 'crypto', nativeCrypto)
})
beforeEach(resetEnginePhase)
afterEach(() => {
  vi.restoreAllMocks()
})
const text = (id: string) => ({ id, nodeType: 'text', text: id })
const source = (i: number) => text('shape:root-' + i)
const admit = async (
  editor: Editor,
  signal: AbortSignal,
  opts: Partial<Parameters<typeof runAdmittedWholeCanvas>[3]> = {}
) => {
  const plan = await planWholeCanvas(editor, project)
  return runAdmittedWholeCanvas(editor, project, [], {
    expectedScopeHash: plan.scopeHash,
    expectedGraphVersion: 3,
    getGraphVersion: () => 3,
    abortSignal: signal,
    ...opts
  })
}

describe('external canvas request uses the whole GUI scheduler', () => {
  it('runs 51 independent roots and a dependent processor in one real execution trace, not chunks of the targeted API', async () => {
    const roots = Array.from({ length: 51 }, (_, n) => source(n))
    const { editor, node } = buildFlowEditor(
      [...roots, { id: 'shape:child', nodeType: 'processor', config: { operation: 'pass' } }],
      [{ from: roots[50].id, fromPort: 'out-text', to: 'shape:child', toPort: 'in-value' }]
    )
    const plan = await planWholeCanvas(editor, project)
    expect(plan).toMatchObject({ nodeCount: 52, edgeCount: 1 })
    expect(plan.scopeHash).toMatch(/^[a-f0-9]{64}$/)
    expect(await admit(editor, new AbortController().signal)).toBe('completed')
    const records = [...roots.map((r) => r.id), 'shape:child'].map((id) =>
      readNodeRunRecord(node(id)!.meta.nodeRun)
    )
    expect(records.map((r) => r?.status)).toEqual(Array.from({ length: 52 }, () => 'success'))
    expect(new Set(records.map((r) => r?.runId)).size).toBe(1)
  })

  it('rejects structural or content changes that are still unsaved under the same numeric revision', async () => {
    const { editor, node, shapes } = buildFlowEditor([source(0)])
    const { scopeHash } = await planWholeCanvas(editor, project)
    node(source(0).id)!.props.text = 'changed without saving'
    const options = {
      expectedScopeHash: scopeHash,
      expectedGraphVersion: 3,
      getGraphVersion: () => 3,
      abortSignal: new AbortController().signal
    }
    await expect(runAdmittedWholeCanvas(editor, project, [], options)).rejects.toThrow(
      'REVISION_CONFLICT'
    )
    const { scopeHash: afterText } = await planWholeCanvas(editor, project)
    shapes.set(source(1).id, flowNode(source(1)))
    await expect(
      runAdmittedWholeCanvas(editor, project, [], { ...options, expectedScopeHash: afterText })
    ).rejects.toThrow('REVISION_CONFLICT')
    expect(node(source(0).id)?.meta.nodeRun).toBeUndefined()
    expect(node(source(1).id)?.meta.nodeRun).toBeUndefined()
  })

  it('waits for a human at the GUI cost prompt, accepts cancellation without a click, and never dispatches the paid root or other tasks', async () => {
    const { editor, node } = buildFlowEditor([
      source(0),
      { id: 'shape:paid', nodeType: 'image-gen', text: 'offline test' }
    ])
    const generate = vi.spyOn(getNodeType('image-gen')!, 'executor')
    const controller = new AbortController()
    const office = admit(editor, controller.signal)
    try {
      await vi.waitFor(() => expect(useConfirmStore.getState().options?.title).toBe('运行整个画布'))
      expect(generate).not.toHaveBeenCalled()
      controller.abort()
      expect(
        await Promise.race([
          office,
          new Promise((resolve) => setTimeout(() => resolve('still waiting'), 750))
        ])
      ).toBe('cancelled')
      expect(useConfirmStore.getState().options).toBeNull()
      expect(generate).not.toHaveBeenCalled()
      expect(node('shape:paid')?.meta.nodeRun).toBeUndefined()
      expect(node(source(0).id)?.meta.nodeRun).toBeUndefined()
    } finally {
      if (useConfirmStore.getState().resolver) useConfirmStore.getState().resolve(false)
      await office
    }
  })

  it('cancels all 51 queued branches during the real GUI input form without consuming pending input', async () => {
    const members = Array.from({ length: 51 }, (_, i) => source(i))
    const { editor, node } = buildFlowEditor([{ ...members[0], text: '' }, ...members.slice(1)])
    const controller = new AbortController()
    const pending = admit(editor, controller.signal)
    try {
      await vi.waitFor(() => expect(usePendingInputs.getState().request?.gaps).toHaveLength(1))
      expect(usePendingInputs.getState().request?.gaps[0].nodeId).toBe(members[0].id)
      controller.abort()
      expect(await pending).toBe('cancelled')
      expect(usePendingInputs.getState().request).toBeNull()
      expect(members.every((n) => node(n.id)?.meta.nodeRun === undefined)).toBe(true)
    } finally {
      usePendingInputs.getState().request?.finish(null)
      await pending
    }
  })

  it('shows the real manual gate and does not dispatch its downstream or mark the whole workflow successful', async () => {
    const { editor, node } = buildFlowEditor(
      [
        {
          id: 'shape:human',
          nodeType: 'human-task',
          config: { schemaVersion: 1, outputType: 'text' }
        },
        { id: 'shape:child', nodeType: 'processor', config: { operation: 'pass' } }
      ],
      [{ from: 'shape:human', to: 'shape:child', fromPort: 'out-text', toPort: 'in-value' }]
    )
    const result = await admit(editor, new AbortController().signal)
    expect(result).toBe('waiting')
    expect(node('shape:child')?.meta.nodeRun).toBeUndefined()
    expect(readNodeRunRecord(node('shape:human')?.meta.nodeRun)?.waitingForInput).toBe(true)
  })
})
