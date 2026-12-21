// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Editor } from 'tldraw'
import type { CanvasRestoreDiff, CanvasRestorePreview } from '@shared/history-restore'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HistoryRestorePreview } from '@renderer/canvas/HistoryRestorePreview'
import { useCanvasHistoryRestore } from '@renderer/canvas/use-canvas-history-restore'

const api = vi.hoisted(() => ({
  run: vi.fn(),
  subscribe: vi.fn(),
  update: vi.fn(),
  load: vi.fn(),
  toast: vi.fn()
}))
vi.mock('@renderer/canvas/history-restore-session', () => ({ restoreCanvasHistory: api.run }))
vi.mock('@renderer/canvas/agent-snapshot-proposals', () => ({
  subscribeSnapshotProposal: api.subscribe,
  updateSnapshotProposal: api.update
}))
vi.mock('@renderer/stores/history-snapshots', () => ({
  useHistorySnapshots: { getState: () => ({ load: api.load }) }
}))
vi.mock('@renderer/stores/toast', () => ({ toast: api.toast }))

function diff(): CanvasRestoreDiff {
  return {
    added: { count: 0, examples: [] },
    removed: { count: 0, examples: [] },
    modified: { count: 0, examples: [] }
  }
}

function preview(overrides: Partial<CanvasRestorePreview> = {}): CanvasRestorePreview {
  const edges = diff()
  edges.modified = { count: 26, examples: [{ id: 'edge1', label: '分镜 → 首帧' }] }
  return {
    restoreId: 'restore-1', snapshotId: 'snapshot-1', label: '分镜初版', createdAt: Date.UTC(2026, 11, 21),
    currentNodes: 2, targetNodes: 2,
    changes: { nodes: diff(), edges, groups: diff(), backdrops: diff() },
    media: { available: ['img1'], missing: [] }, noChange: false, ...overrides
  }
}

const button = (name: string): HTMLButtonElement | null =>
  document.querySelector(`button[data-testid="history-restore-${name}"]`)
const overlay = (): HTMLElement | null =>
  document.querySelector('[data-testid="history-restore-preview"]')

async function click(name: string): Promise<void> {
  const target = button(name)
  expect(target).not.toBeNull()
  await act(async () => target!.click())
}

const editor = {} as Editor
function Canvas({ projectId = 'project-1' }: { projectId?: string }): React.JSX.Element {
  const restore = useCanvasHistoryRestore(projectId, editor)
  return (
    <>
      <button data-testid="entry" onClick={() => restore.start('snapshot-1', '版本一')}>预览恢复</button>
      {restore.dialog && (
        <HistoryRestorePreview
          state={restore.dialog}
          onCancel={restore.close}
          onConfirm={restore.confirm}
          onRefresh={restore.refresh}
        />
      )}
      {restore.receipt && <output data-testid="checkpoint">{restore.receipt.checkpointSnapshotId}</output>}
    </>
  )
}

describe('desktop history restore UI', () => {
  let root: ReturnType<typeof createRoot>
  let host: HTMLDivElement
  let accept: ReturnType<typeof vi.fn>
  const proposal = (overrides = {}) => ({
    projectId: 'project-1', snapshotId: 'snapshot-1', proposalId: 'proposal-1',
    expiresAt: Date.now() + 300_000, ...overrides
  })
  function openFromAgent(value = proposal()): void {
    api.subscribe.mock.lastCall![1](value)
  }
  function openLocal(): void {
    host.querySelector<HTMLButtonElement>('[data-testid="entry"]')!.click()
  }
  beforeEach(async () => {
    vi.stubGlobal('React', React)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.resetAllMocks()
    api.update.mockReturnValue(true)
    api.subscribe.mockReturnValue(() => undefined)
    api.load.mockResolvedValue(undefined)
    accept = vi.fn()
    api.run.mockImplementation(async (
      projectId: string, snapshotId: string, confirm: (input: CanvasRestorePreview) => Promise<boolean>
    ) => {
      if (!(await confirm(preview()))) return null
      accept()
      return { projectId, snapshotId, restoreId: 'restore-1', outcome: 'applied', graphVersion: 4,
        checkpointSnapshotId: 'checkpoint-1' }
    })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    await act(async () => root.render(<Canvas />))
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  })

  it('shows real link changes despite unchanged node count; Esc cancels with zero applies', async () => {
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="entry"]')!
    trigger.focus()
    await act(async () => { openLocal(); await new Promise((resolve) => setTimeout(resolve, 2)) })
    await vi.waitFor(() => expect(document.activeElement).toBe(button('cancel')))
    expect(overlay()?.textContent).toContain('节点 2 → 2')
    expect(overlay()?.textContent).toContain('分镜 → 首帧')
    expect(overlay()?.textContent).toContain('另有 25 项')
    await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(overlay()).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(accept).not.toHaveBeenCalled()
  })

  it('agent proposal cannot apply by itself, publishes counts, and leaves one checkpoint after double click', async () => {
    await act(async () => openFromAgent())
    expect(overlay()?.textContent).toContain('外部 Agent 请求')
    expect(api.update).toHaveBeenCalledWith('project-1', 'proposal-1', 'awaiting_confirmation',
      { changes: { added: 0, removed: 0, modified: 26 } })
    expect(accept).not.toHaveBeenCalled()
    const confirm = button('confirm')!
    await act(async () => {
      confirm.click()
      confirm.click()
    })
    expect(accept).toHaveBeenCalledTimes(1)
    expect(api.update).toHaveBeenCalledWith('project-1', 'proposal-1', 'applying', { restoreId: 'restore-1' })
    expect(api.update).toHaveBeenCalledWith('project-1', 'proposal-1', 'restored', {
      restoreId: 'restore-1', checkpointSnapshotId: 'checkpoint-1', graphVersion: 4
    })
    expect(host.querySelector('output')?.textContent).toBe('checkpoint-1')
    expect(api.load).toHaveBeenCalledWith('project-1', { force: true })
  })

  it('blocks missing files and keeps the confirm action absent', async () => {
    api.run.mockImplementation(async (_project, _snapshot, confirm) => {
      expect(await confirm(preview({ media: { available: [], missing: ['missing-img'] } }))).toBe(false)
      return null
    })
    await act(async () => openFromAgent())
    expect(button('confirm')).toBeNull()
    expect(overlay()?.textContent).toContain('缺少 1 项素材')
    expect(overlay()?.textContent).toContain('missing-img')
    expect(api.update).toHaveBeenCalledWith('project-1', 'proposal-1', 'blocked',
      { reason: 'MEDIA_MISSING', changes: { added: 0, removed: 0, modified: 26 } })
  })

  it('shows no-op and leaves nothing to apply', async () => {
    api.run.mockImplementation(async (_project, _snapshot, confirm) => {
      expect(await confirm(preview({ noChange: true }))).toBe(false)
      return null
    })
    await act(async () => openLocal())
    expect(overlay()?.textContent).toContain('画布已是此版本')
    expect(button('confirm')).toBeNull()
    expect(host.querySelector('output')).toBeNull()
  })

  it.each(['expired', 'storage unavailable'])('fails closed when the proposal is %s at click time', async (why) => {
    api.update.mockImplementation((_p, _id, state) => {
      if (state !== 'applying') return true
      if (why === 'storage unavailable') throw new Error('failed')
      return false
    })
    await act(async () => openFromAgent())
    await click('confirm')
    expect(accept).not.toHaveBeenCalled()
    expect(button('confirm')).toBeNull()
    expect(overlay()?.textContent).toContain('这次 Agent 请求')
  })

  it('requires a fresh preview and second click after the graph becomes stale', async () => {
    const success = api.run.getMockImplementation()!
    api.run.mockImplementationOnce(async (_project, _snapshot, confirm) => {
      if (await confirm(preview()))
        throw Object.assign(new Error('changed'), { code: 'RESTORE_PREVIEW_STALE' })
      return null
    })
    await act(async () => openLocal())
    await click('confirm')
    expect(overlay()?.textContent).toContain('画布有新变化')
    expect(accept).not.toHaveBeenCalled()
    expect(button('confirm')).toBeNull()
    api.run.mockImplementation(success)
    await click('refresh')
    expect(accept).not.toHaveBeenCalled()
    await click('confirm')
    expect(accept).toHaveBeenCalledTimes(1)
  })

  it('tells the user to restart the app rather than retry an unverified write', async () => {
    api.run.mockImplementationOnce(async (_project, _snapshot, confirm) => {
      if (await confirm(preview()))
        throw Object.assign(new Error('could not reconcile'), { code: 'RESTORE_UNKNOWN' })
      return null
    })
    await act(async () => openFromAgent())
    await click('confirm')
    expect(overlay()?.textContent).toContain('已暂停保存')
    expect(overlay()?.textContent).toContain('可能仍显示旧内容')
    expect(overlay()?.textContent).toContain('退出并重启 Free Creation')
    expect(button('confirm')).toBeNull()
    expect(button('refresh')).toBeNull()
    expect(api.update).toHaveBeenCalledWith('project-1', 'proposal-1', 'unknown', { reason: 'RESTORE_UNKNOWN' })
    expect(api.update.mock.calls.some(([, , status]) => status === 'restored')).toBe(false)
  })

  it('dismisses only the old preview when the mounted project switches', async () => {
    await act(async () => openFromAgent())
    await act(async () => root.render(<Canvas projectId="project-2" />))
    expect(overlay()).toBeNull()
    expect(accept).not.toHaveBeenCalled()
    expect(api.update).toHaveBeenCalledWith('project-1', 'proposal-1', 'cancelled', undefined)
    expect(host.querySelector('output')).toBeNull()
  })
})
