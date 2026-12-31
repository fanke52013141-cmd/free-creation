// @vitest-environment jsdom
// Real GUI scheduler resume path with in-memory tldraw editor and no provider calls.
import { webcrypto } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { planWholeCanvas, runAdmittedWholeCanvas } from '@renderer/engine/whole-canvas-run'
import { readNodeRunRecord } from '@renderer/engine/runRecord'
import type { Editor } from 'tldraw'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { buildFlowEditor, resetEnginePhase } from './helpers/flowHarness'

const project = 'qa-resume'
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

async function runWhole(
  editor: Editor,
  options: { resumeCompletedNodeIds?: readonly string[] } = {}
): Promise<string> {
  const plan = await planWholeCanvas(editor, project)
  return runAdmittedWholeCanvas(editor, project, [], {
    expectedScopeHash: plan.scopeHash,
    expectedGraphVersion: 3,
    getGraphVersion: () => 3,
    abortSignal: new AbortController().signal,
    ...options
  })
}

describe('external run resume on the whole-canvas scheduler', () => {
  it('skips a succeeded step and reuses its persisted output without executing it again', async () => {
    const { editor, node } = buildFlowEditor([{ id: 'shape:root', nodeType: 'text', text: 'hello' }])
    expect(await runWhole(editor)).toBe('completed')
    const before = readNodeRunRecord(node('shape:root')!.meta.nodeRun)!
    expect(before.status).toBe('success')
    expect(await runWhole(editor, { resumeCompletedNodeIds: ['shape:root'] })).toBe('completed')
    const after = readNodeRunRecord(node('shape:root')!.meta.nodeRun)!
    // A rerun would assign a new runId; unchanged runId proves no execution happened.
    expect(after.runId).toBe(before.runId)
  })

  it('rejects resume when a completed step has no reusable saved output', async () => {
    const { editor } = buildFlowEditor([
      { id: 'shape:root', nodeType: 'processor', config: { operation: 'pass' } }
    ])
    await expect(
      runWhole(editor, { resumeCompletedNodeIds: ['shape:root'] })
    ).rejects.toThrow('RECOVERY_INPUT_UNAVAILABLE')
  })
})
