// @vitest-environment jsdom
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { NodeCardShell } from '../src/renderer/src/canvas/NodePresentation'
import { InlineNoModelHint, NoModelHint } from '../src/renderer/src/nodes/specs/bodies/shared'
import type { NodeTypeSpec } from '../src/renderer/src/nodes/registry'
import { useAppStore } from '../src/renderer/src/stores/app'
import { useGatewayStore } from '../src/renderer/src/stores/gateway'

it.each([
  { inline: false, label: '模型设置' },
  { inline: true, label: '前往设置' }
])('opens model settings in place through $label without leaving the project', ({ inline, label }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const project = { id: 'qa', name: '编辑中', createdAt: 1, updatedAt: 1, graphVersion: 1 }
  const bubbled = vi.fn()
  useAppStore.getState().openProject(project)
  useGatewayStore.setState({ settingsOpen: false, providers: [], loaded: true })
  try {
    act(() => root.render(
      <div onClick={bubbled}>
        <NodeCardShell spec={{ icon: 'chat' } as NodeTypeSpec} busy={false} openDescription={vi.fn()}>
          {inline ? <InlineNoModelHint /> : <NoModelHint />}
        </NodeCardShell>
      </div>
    ))
    const button = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === label)
    expect(host.textContent).toContain('尚未配置可用模型')
    expect(button).toBeDefined()
    act(() => button!.click())
    expect(useGatewayStore.getState().settingsOpen).toBe(true)
    expect(bubbled).not.toHaveBeenCalled()
    act(() => useGatewayStore.getState().closeSettings())
    expect(useAppStore.getState().view).toBe('canvas')
    expect(useAppStore.getState().currentProject).toBe(project)
    expect(useGatewayStore.getState().settingsOpen).toBe(false)
  } finally {
    act(() => root.unmount())
    useGatewayStore.setState(useGatewayStore.getInitialState(), true)
    useAppStore.setState(useAppStore.getInitialState(), true)
    vi.unstubAllGlobals()
  }
})
