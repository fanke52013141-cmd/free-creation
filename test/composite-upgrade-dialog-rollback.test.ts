// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { CompositeManifest } from '../src/shared/composite/manifest'
import { CompositeUpgradeDialog } from '../src/renderer/src/composite/CompositeUpgradeDialog'

const st = vi.hoisted(() => ({ save: vi.fn(), toast: vi.fn() }))
vi.mock('../src/renderer/src/canvas/flow-asset-actions', () => ({ ensureCanvasSaved: st.save }))
vi.mock('../src/renderer/src/stores/toast', () => ({ toast: st.toast }))

describe('节点流升级事务期间不重新预检', () => {
  it.each([false,true])('保存延迟失败时反转原绑定、只保存原图、保留弹窗可重试 (concurrent=%s)', async (concurrent) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const previous: CompositeManifest = {
      schemaVersion: 1,
      runtimeVersion: 2,
      capabilityId: 'fixture',
      version: '1.0',
      name: '同一节点流',
      inputs: [],
      outputs: [
        {
          id: 'result',
          label: '文本',
          type: 'text',
          required: true,
          cardinality: 'one',
          source: { nodeId: 'n1', portId: 'out-text' }
        }
      ],
      graph: {
        nodes: [
          {
            id: 'n1',
            nodeType: 'text',
            contractVersion: 3,
            title: '文本',
            dx: 0,
            dy: 0,
            w: 340,
            h: 300,
            text: 'v1',
            ports: [
              {
                id: 'out-text',
                name: '文本',
                dir: 'out',
                type: 'text',
                required: true,
                cardinality: 'one'
              }
            ]
          }
        ],
        edges: []
      },
      dependencies: [{ kind: 'node', id: 'text', contractVersion: 3 }]
    }
    const next = { ...previous, version: '2.0' }
    const record = (manifest: CompositeManifest) => ({
      version: manifest.version,
      contentHash: (manifest.version === '2.0' ? 'b' : 'a').repeat(64),
      manifest
    })
    const version = () => JSON.parse(shape.props.config).version
    const original = {
      id: 'shape:fixture',
      type: 'node-card',
      props: {
        nodeType: 'composite',
        title: '原名',
        exec: 'idle',
        config: JSON.stringify({
          capabilityId: previous.capabilityId,
          version: previous.version,
          contentHash: record(previous).contentHash
        })
      },
      meta: { compositeManifest: previous }
    }
    let shape = original
    let epoch = 0
    const editor = {
      store: {history:{get:()=>epoch},put:vi.fn(([value]:[typeof original])=>{shape=value;epoch++})},
      getShape: () => shape,
      getCurrentPageShapes: () => [shape],
      markHistoryStoppingPoint: vi.fn(() => 'apply'),
      updateShape: (patch: { props: object; meta: object }) => {
        epoch++
        shape = {
          ...shape,
          props: { ...shape.props, ...patch.props },
          meta: { ...shape.meta, ...patch.meta }
        }
      },
      bailToMark: vi.fn(() => {
        shape = original
      })
    }
    const preview = vi.fn(async () => ({ ok: true, data: { ok: true, impact: null } }))
    vi.stubGlobal('api', {
      composite: {
        versionList: async () => ({ ok: true, data: [record(next), record(previous)] }),
        versionGet: async () => ({ ok: true, data: record(next) }),
        upgradePreview: preview
      }
    })
    const synced: string[] = []
    st.save.mockReset().mockImplementation(async () => {
      synced.push(version())
    })
    st.toast.mockReset()
    const onClose = vi.fn()
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const confirm = () =>
      Array.from(document.querySelectorAll('button')).find((b) => b.textContent === '确认升级')!
    try {
      await act(async () =>
        root.render(
          createElement(CompositeUpgradeDialog, {
            editor,
            projectId: 'test',
            shapeId: shape.id,
            onClose
          } as never)
        )
      )
      expect(synced).toEqual(['1.0'])
      let fail: (error: Error) => void = () => {}
      st.save.mockImplementationOnce(() => {
        synced.push(version())
        return new Promise((_, reject) => {
          fail = reject
        })
      })
      await act(async () => confirm().click())
      expect(version()).toBe('2.0')
      expect(synced).toEqual(['1.0', '2.0'])
      expect(preview).toHaveBeenCalledTimes(1)
      if(concurrent) {
        epoch++
        shape={...shape,props:{...shape.props,title:'并发改名'}}
      }
      await act(async () => fail(new Error('isolated disk write rejection')))
      if (concurrent) {
        expect(shape).toEqual({...original,props:{...original.props,title:'并发改名'}})
        expect(editor.store.put).toHaveBeenCalledOnce()
      }else expect(shape).toBe(original)
      expect(synced).toEqual(['1.0', '2.0', '1.0'])
      if(concurrent) expect(editor.bailToMark).not.toHaveBeenCalled()
      else expect(editor.bailToMark).toHaveBeenCalledOnce()
      expect(onClose).not.toHaveBeenCalled()
      expect(document.body.textContent).toContain('升级未保存')
      expect(confirm().disabled).toBe(false)
      await act(async () => confirm().click())
      expect(synced).toEqual(['1.0', '2.0', '1.0', '2.0'])
      expect(preview).toHaveBeenCalledTimes(1)
      expect(onClose).toHaveBeenCalledOnce()
    } finally {
      await act(async () => root.unmount())
      container.remove()
      vi.unstubAllGlobals()
    }
  })
})
