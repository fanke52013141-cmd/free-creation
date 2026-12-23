// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import type { Editor } from 'tldraw'
import type { ProjectMeta } from '@shared/types'
import { committedCanvasOpenVersion } from '@renderer/canvas/agent-open-receipt'
import { CanvasSaveSession } from '@renderer/canvas/canvas-save-session'
import { useAppStore } from '@renderer/stores/app'
import { useEditorStore } from '@renderer/stores/editor'
import { useSaveCoordinator } from '@renderer/stores/save-coordinator'

function mount(saveEffect?: () => Promise<void>) {
  const projectId = 'p'
  let version = 0
  let doc = { store: { 'shape:example': { text: 'original' } } }
  const editor = { store: { getStoreSnapshot: () => doc } } as unknown as Editor
  const session = new CanvasSaveSession()
  session.ready = true
  session.needsInitialization = true
  session.baseline = doc
  useAppStore.getState().openProject({ id: projectId } as ProjectMeta)
  useEditorStore.getState().setEditor(editor)
  const save = vi.fn(async () => {
    await saveEffect?.()
    session.needsInitialization = false
    session.baseline = doc
    return { graphVersion: ++version }
  })
  useSaveCoordinator.getState().bind({
    projectId,
    getGraphVersion: () => version,
    hasUncommittedDocument: () => session.hasUncommittedDocument(editor),
    save,
    onConflict: vi.fn(),
    onFailure: vi.fn()
  })
  useSaveCoordinator.getState().reset(0)
  const unsaved = (): boolean => session.isUnsaved(editor, useSaveCoordinator.getState())
  return {
    save,
    unsaved,
    edit: () => {
      doc = { store: { 'shape:example': { text: 'edited' } } }
    },
    receipt: (expiresAt = Date.now() + 5000) => committedCanvasOpenVersion(projectId, expiresAt)
  }
}

describe('agent project.open returns the settled graph revision', () => {
  it('initializes once; latest reads do not persist anything and see synchronous edits', async () => {
    const f = mount()
    expect(useSaveCoordinator.getState().phase).toBe('saved')
    expect(f.unsaved()).toBe(true)
    expect(f.save).not.toHaveBeenCalled()
    await expect(f.receipt()).resolves.toBe(1)
    expect(f.unsaved()).toBe(false)
    await expect(f.receipt()).resolves.toBe(1)
    expect(f.save).toHaveBeenCalledTimes(1)
    f.edit()
    expect(f.unsaved()).toBe(true)
    expect(f.save).toHaveBeenCalledTimes(1)
    await expect(f.receipt()).resolves.toBe(2)
    expect(f.unsaved()).toBe(false)
  })

  it('fails the open instead of returning an acknowledged version on storage failure', async () => {
    const f = mount(async () => {
      throw new Error('save failed')
    })
    await expect(f.receipt()).rejects.toThrow()
    expect(f.save).toHaveBeenCalledTimes(1)
    expect(useSaveCoordinator.getState().phase).toBe('failed')
  })

  it('cannot acknowledge another canvas or an expired request', async () => {
    const f = mount(async () => useAppStore.getState().setHome())
    await expect(f.receipt(Date.now() - 1)).rejects.toThrow('REQUEST_EXPIRED')
    expect(f.save).not.toHaveBeenCalled()
    await expect(f.receipt()).rejects.toThrow('CANVAS_CHANGED')
  })

  it('rejects a late save receipt without pretending storage was rolled back', async () => {
    let now = 100
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const f = mount(async () => {
        now = 201
      })
      await expect(f.receipt(200)).rejects.toThrow('REQUEST_EXPIRED')
      expect(f.unsaved()).toBe(false)
      expect(f.save).toHaveBeenCalledTimes(1)
    } finally {
      clock.mockRestore()
    }
  })
})
