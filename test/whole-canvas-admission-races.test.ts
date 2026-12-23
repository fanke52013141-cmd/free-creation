// @vitest-environment jsdom
import { webcrypto } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { planWholeCanvas, runAdmittedWholeCanvas } from '@renderer/engine/whole-canvas-run'
import { useConfirmStore } from '@renderer/stores/confirm'
import { getNodeType } from '@renderer/nodes/registry'
import { buildFlowEditor, resetEnginePhase, stubProviders } from './helpers/flowHarness'
import { registerAllNodeTypes } from './helpers/registerNodes'

beforeAll(() => {
  vi.stubGlobal('crypto', webcrypto)
  registerAllNodeTypes()
})
afterAll(() => vi.unstubAllGlobals())
afterEach(() => {
  vi.restoreAllMocks()
  resetEnginePhase()
})

describe('whole canvas admission binds real inputs and owns only its own prompt', () => {
  it.each([
    ['human-task', 'humanTaskPending'],
    ['human-task', 'humanTaskView'],
    ['human-task', 'humanTaskDraft']
  ])(
    '%s.%s changes while hashing reject the old plan, even without a new saved revision',
    async (nodeType, field) => {
      const { editor, node } = buildFlowEditor([{ id: 'shape:x', nodeType }])
      const pending = planWholeCanvas(editor, 'p')
      Object.assign(node('shape:x')!.meta, { [field]: 'changed locally' })
      await expect(pending).rejects.toThrow('REVISION_CONFLICT')
    }
  )

  it('replacing a pinned text asset while hashing rejects the stale input, even at the same revision', async () => {
    const pinned = (text: string): string =>
      JSON.stringify({ version: 1, outputs: { 'out-text': { kind: 'text', text } } })
    const { editor, node } = buildFlowEditor([
      {
        id: 'shape:asset',
        nodeType: 'text',
        meta: {
          flowAssetRef: JSON.stringify({
            assetId: 'asset-a',
            versionId: 'v1',
            sourcePortId: 'out-text'
          }),
          pinnedOutput: pinned('first')
        }
      }
    ])
    const first = await planWholeCanvas(editor, 'p')
    const pending = planWholeCanvas(editor, 'p')
    Object.assign(node('shape:asset')!.meta, { pinnedOutput: pinned('second') })
    await expect(pending).rejects.toThrow('REVISION_CONFLICT')
    expect(() => first.assertCurrent()).toThrow('REVISION_CONFLICT')
    expect((await planWholeCanvas(editor, 'p')).scopeHash).not.toBe(first.scopeHash)
  })

  it('same-revision edit during real fee confirmation prevents the first executor call', async () => {
    const { editor, node } = buildFlowEditor([
      { id: 'shape:pic', nodeType: 'image-gen', text: 'initial prompt' }
    ])
    const generate = vi.spyOn(getNodeType('image-gen')!, 'executor')
    const before = await planWholeCanvas(editor, 'p')
    const pending = runAdmittedWholeCanvas(
      editor,
      'p',
      stubProviders(),
      {
        expectedGraphVersion: 1,
        expectedScopeHash: before.scopeHash,
        getGraphVersion: () => 1,
        abortSignal: new AbortController().signal
      },
      before
    )
    await vi.waitFor(() => expect(useConfirmStore.getState().options?.title).toBe('运行整个画布'))
    node('shape:pic')!.props.text = 'changed after estimate'
    useConfirmStore.getState().resolve(true)
    await expect(pending).rejects.toThrow('REVISION_CONFLICT')
    expect(generate).not.toHaveBeenCalled()
  })

  it('cancelling an external fee prompt behind another dialog never dismisses or approves its predecessor', async () => {
    const other = useConfirmStore.getState().confirm({ title: 'unrelated' })
    const { editor } = buildFlowEditor([
      { id: 'shape:pic', nodeType: 'image-gen', text: 'fixture' }
    ])
    const generate = vi.spyOn(getNodeType('image-gen')!, 'executor')
    const before = await planWholeCanvas(editor, 'p')
    const ctrl = new AbortController()
    const pending = runAdmittedWholeCanvas(
      editor,
      'p',
      stubProviders(),
      {
        expectedGraphVersion: 1,
        expectedScopeHash: before.scopeHash,
        getGraphVersion: () => 1,
        abortSignal: ctrl.signal
      },
      before
    )
    await vi.waitFor(() => expect(useConfirmStore.getState().queue).toHaveLength(1))
    ctrl.abort()
    await expect(pending).resolves.toBe('cancelled')
    expect(useConfirmStore.getState().queue).toHaveLength(0)
    expect(useConfirmStore.getState().options?.title).toBe('unrelated')
    expect(generate).not.toHaveBeenCalled()
    useConfirmStore.getState().resolve(true)
    await expect(other).resolves.toBe(true)
  })
})
