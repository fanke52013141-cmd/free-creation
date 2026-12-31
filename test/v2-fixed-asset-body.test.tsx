// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { it, expect, vi } from 'vitest'
import { FixedFlowAssetBody } from '@renderer/canvas/FixedFlowAssetBody'
import { useAppStore } from '@renderer/stores/app'
import { flowNode } from './helpers/flowHarness'
vi.mock('tldraw', async (original) => ({
  ...(await original<typeof import('tldraw')>()),
  useEditor: () => ({})
}))
vi.mock('@renderer/nodes/specs/bodies/shared', () => ({ useClickGuard: () => ({}) }))
vi.mock('@renderer/canvas/NodePresentation', () => ({
  NodePrimaryButton: ({ children }: React.PropsWithChildren) => <button>{children}</button>
}))
it('O05 mounted card rejects missing or switched-project proofs and ignores late responses, while an owned version still renders', async () => {
  const project = 'synthetic-a',
    value = { kind: 'text', text: 'specific fixed content' },
    ref = { assetId: 'a', versionId: 'v', sourceNodeId: 'doc', sourcePortId: 'out-text' }
  const shape = flowNode({
    id: 'shape:preview',
    nodeType: 'text',
    text: 'editable fallback must never render',
    meta: {
      flowAssetProjectId: project,
      flowAssetRef: JSON.stringify(ref),
      pinnedOutput: JSON.stringify({ version: 1, outputs: { 'out-text': value } })
    }
  })
  const prior = window.api,
    old = useAppStore.getState().currentProject
  let finish: (data: unknown) => void = () => {}
  const load = vi.fn(
    () =>
      new Promise((resolve) => {
        finish = resolve
      })
  )
  Object.defineProperty(window, 'api', { value: { readFlowAsset: load }, configurable: true })
  const host = document.createElement('div'),
    root = createRoot(host)
  const enter = async (id: string) => {
    await act(async () => {
      useAppStore.setState({ currentProject: { id } as never })
      root.render(<FixedFlowAssetBody shape={shape} />)
    })
  }
  const ok = { ok: true, data: { projectId: project, ref, value } }
  try {
    await enter(project)
    expect(host.textContent).not.toContain(value.text)
    expect(load).toHaveBeenCalledWith({ projectId: project, versionId: 'v' })
    await act(async () => finish({ ok: false, error: { code: 'ASSET_VERSION_MISSING' } }))
    expect(host.textContent).toBe('固定版本不可用')
    expect(host.querySelector('button')).toBeNull()
    await enter('synthetic-b')
    await enter(project)
    await enter('synthetic-b')
    await act(async () => finish(ok))
    expect(host.textContent).toBe('固定版本不可用')
    expect(host.textContent).not.toContain(value.text)
    await enter(project)
    await act(async () => finish(ok))
    expect(host.textContent).toContain(value.text)
    expect(host.querySelector('button')).not.toBeNull()
    expect(host.textContent).not.toContain(shape.props.text)
    // Re-entering A does not briefly expose a previously validated but now missing version.
    await enter('synthetic-b')
    await enter(project)
    expect(host.textContent).toBe('正在核对固定版本')
    expect(host.querySelector('button')).toBeNull()
    await act(async () => finish({ ok: false }))
    expect(host.textContent).toBe('固定版本不可用')
  } finally {
    await act(async () => root.unmount())
    useAppStore.setState({ currentProject: old })
    Object.defineProperty(window, 'api', { value: prior, configurable: true })
  }
})
