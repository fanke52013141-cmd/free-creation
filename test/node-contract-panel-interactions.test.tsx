// @vitest-environment jsdom
// 真实详情组件，隔离画布、执行器及资产服务，不接触供应商、用户项目和 Electron。
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Editor, TLShapeId } from 'tldraw'
import { NodeContractPanel } from '../src/renderer/src/canvas/NodeContractPanel'

const env = vi.hoisted(() => ({
  run: vi.fn(),
  load: vi.fn(),
  edges: [] as { arrowId: string; startId: string; fromPort: string; toPort: string }[]
}))

vi.mock('tldraw', () => ({ useValue: (_name: string, get: () => unknown) => get() }))
vi.mock('../src/renderer/src/nodes/registry', () => ({
  getNodeType: () => ({ icon: 'file', label: '样例' }),
  nodeIconColor: () => '#999',
  getNodePorts: (_spec: unknown, shape: { props: { nodeType: string } }) => {
    const kind = shape.props.nodeType
    const type = kind === 'processor' ? 'any' : kind === 'state-machine' ? 'json' :
      ['agent', 'ai-review', 'human-task'].includes(kind) ? 'text' : kind
    return {
      in: [{ id: type === 'any' ? 'in-value' : 'in-' + type, type, name: '测试字段' }],
      out: []
    }
  },
  PORT_TYPE_LABELS: {}
}))
vi.mock('../src/renderer/src/canvas/node-page-index', () => ({
  nodePageIndex: () => ({
    orderedIncomingByNode: new Map([['shape:target', env.edges]]),
    outgoingByNode: new Map()
  })
}))
vi.mock('../src/renderer/src/nodes/nodeValues', () => ({
  projectNodeVisibility: (shape: { props: { text: string } }) => ({kind:'normal',outputs:{
    'out-text': {kind:'text',text:shape.props.text}
  }}),
  projectNodeOutputs: (shape: { props: { text: string } }) => ({
    'out-text': { kind: 'text', text: shape.props.text }
  })
}))
vi.mock('../src/renderer/src/components/AppSelect', () => ({
  AppSelect: (props: React.SelectHTMLAttributes<HTMLSelectElement>) => <select {...props} />
}))
vi.mock('../src/renderer/src/components/Icon', () => ({ Icon: () => null }))
vi.mock('../src/renderer/src/canvas/FlowAssetPanel', () => ({ FlowAssetPanel: () => null }))
vi.mock('../src/renderer/src/nodes/specs/AgentCollaborationPanel', () => ({
  AgentCollaborationPanel: () => null
}))
vi.mock('../src/renderer/src/stores/save-coordinator', () => ({
  useSaveCoordinator: () => 'saved'
}))
vi.mock('../src/renderer/src/canvas/panel-autosave', () => ({ usePanelDraftPending: () => 0 }))
vi.mock('../src/renderer/src/canvas/focus-canvas', () => ({ revealPanelNode: vi.fn() }))
vi.mock('../src/renderer/src/canvas/history', () => ({ markUndoPoint: vi.fn() }))
vi.mock('../src/renderer/src/canvas/node-persistence', () => ({ readNodeConfig: () => '' }))
vi.mock('../src/renderer/src/stores/media', () => ({
  useProjectMedia: () => [],
  useMediaStore: () => env.load
}))
vi.mock('../src/renderer/src/stores/workflowInput', () => ({ guiWorkflowInputOptions: {} }))
vi.mock('../src/renderer/src/engine/executor', () => ({
  runNodeTest: env.run,
  runNodeManually: vi.fn(),
  runWorkflowToNode: vi.fn()
}))

describe('节点详情：草稿、连接预览和键盘交互', () => {
  let host: HTMLDivElement
  let root: ReturnType<typeof createRoot>
  let opener: HTMLButtonElement
  const id = 'shape:target' as TLShapeId
  const onClose = vi.fn()
  const outcome = {
    status: 'done',
    outputs: { 'out-text': { value: { kind: 'text', text: '旧结果' } } }
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('React', React)
    opener = document.createElement('button')
    host = document.createElement('div')
    document.body.append(opener, host)
    opener.focus()
    root = createRoot(host)
    env.edges = []
    env.run.mockReset().mockResolvedValue(outcome)
    onClose.mockReset()
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    opener.remove()
    vi.unstubAllGlobals()
  })

  function get<T extends HTMLElement = HTMLButtonElement>(selector: string): T {
    const found = host.querySelector<T>(selector)
    if (!found) throw new Error('未找到：' + selector)
    return found
  }
  function click(selector: string): void {
    act(() => get(selector).click())
  }
  function send(value: string, tag: 'textarea' | 'select' = 'textarea'): void {
    const node = get<HTMLSelectElement | HTMLTextAreaElement>('.contract-test-harness ' + tag)
    const proto = tag === 'select' ? HTMLSelectElement.prototype : HTMLTextAreaElement.prototype
    act(() => {
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(node, value)
      node.dispatchEvent(new Event(tag === 'select' ? 'change' : 'input', { bubbles: true }))
    })
  }

  function mount(nodeType: string, text = '', config = ''): { text: string; config: string } {
    const props = { nodeType, title: '样例', text, config, exec: 'idle' }
    const shape = { type: 'node-card', id, props, meta: {} }
    const editor = {
      getIsReadonly: () => false,
      isShapeOrAncestorLocked: () => false,
      getShape: (key: string) =>
        key === id
          ? shape
          : {
              type: 'node-card',
              id: key,
              props: { title: '同名节点', text: key.startsWith('same') ? '相同正文' : key }
            },
      updateShape: (patch: { props: Partial<typeof props> }) => Object.assign(props, patch.props)
    } as unknown as Editor
    act(() =>
      root.render(
        <NodeContractPanel
          localShapeId={id}
          editor={editor}
          projectId="test-project"
          providers={[]}
          onClose={onClose}
        />
      )
    )
    click('#contract-tab-io')
    return props
  }

  it('直接点击测试时先写回正文且不重复注入；已有正文同样只走一路', async () => {
    const props = mount('text', '初始正文')
    await act(async () => get('.contract-test-run').click())
    expect(env.run.mock.calls[0][4]).toEqual({})
    send('更新后的正文')
    expect(host.querySelector('.contract-test-result')).toBeNull()
    await act(async () => get('.contract-test-run').click())
    expect(props.text).toBe('更新后的正文')
    expect(env.run.mock.calls[1][4]).toEqual({})
  })

  it('JSON 草稿重开按对象解析；仅切类型也会保存，清空不复活旧值', async () => {
    const props = mount('processor', '', '{"operation":"pass"}')
    send('json', 'select')
    send('{"片号":26}')
    click('#contract-tab-settings')
    click('#contract-tab-io')
    expect(get<HTMLSelectElement>('.contract-test-harness select').value).toBe('json')
    await act(async () => get('.contract-test-run').click())
    expect(env.run.mock.calls[0][4]).toEqual({ 'in-value': [{ kind: 'json', data: { 片号: 26 } }] })
    send('markdown', 'select')
    expect(host.querySelector('.contract-test-result')).toBeNull()
    expect(JSON.parse(props.config)).toEqual({
      operation: 'pass',
      _testInputs: { 'in-value': { type: 'markdown', value: '' } }
    })
    send('text', 'select')
    expect(JSON.parse(props.config)).toEqual({ operation: 'pass' })
  })

  it.each(['agent', 'state-machine', 'ai-review', 'human-task'])('不把 %s 的未连线测试写回配置，切签保留', async (kind) => {
    const config = '{"schemaVersion":1,"unrelated":"fixture"}'
    const props = mount(kind, '正式目标', config)
    const body = kind === 'state-machine' ? '{"event":"work"}' : '只供测试'
    send(body)
    act(() => get('.contract-test-harness textarea').dispatchEvent(new FocusEvent('focusout', { bubbles: true })))
    click('#contract-tab-settings')
    expect(props).toMatchObject({ config, text: '正式目标' })
    click('#contract-tab-io')
    expect(get<HTMLTextAreaElement>('.contract-test-harness textarea').value).toBe(body)
    await act(async () => get('.contract-test-run').click())
    const input = kind === 'state-machine'
      ? { 'in-json': [{ kind: 'json', data: { event: 'work' } }] }
      : { 'in-text': [{ kind: 'text', text: body }] }
    expect(env.run.mock.calls[0]?.[4]).toEqual(input)
    expect(props).toMatchObject({ config, text: '正式目标' })
  })

  it('迟到的测试成功不能覆盖更新后的输入', async () => {
    mount('json')
    let done!: (x: typeof outcome) => void
    env.run.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          done = resolve
        })
    )
    send('{"分镜":1}')
    click('.contract-test-run')
    send('{"分镜":2}')
    await act(async () => done(outcome))
    expect(host.querySelector('.contract-test-result')).toBeNull()
    expect(get('.contract-test-run').disabled).toBe(false)
    await act(async () => get('.contract-test-run').click())
    expect(env.run.mock.calls[1][4]['in-json'][0].data).toEqual({ 分镜: 2 })
    expect(get('.contract-test-result').textContent).toContain('测试成功')
  })

  it('非法 JSON 给出中文定位提示，不回显用户输入或调用执行器', async () => {
    mount('json')
    send('{"私密样例":1,}')
    await act(async () => get('.contract-test-run').click())
    const error = get('.contract-test-result').textContent
    expect(error).toContain('测试字段的 JSON 格式不正确')
    expect(error).not.toContain('私密样例')
    expect(env.run).not.toHaveBeenCalled()
  })

  it('入边遵守接入顺序，同名同值的不同来源不合并，重复的同一边不重复', () => {
    env.edges = ['第二个接入', '第一个接入', 'same1', 'same2', 'same2'].map((startId, index) => ({
      arrowId: 'edge' + index,
      startId,
      fromPort: 'out-text',
      toPort: 'in-text'
    }))
    mount('text')
    expect([...host.querySelectorAll('.contract-preview')].map((el) => el.textContent)).toEqual(
      ['第二个接入', '第一个接入', '相同正文', '相同正文'].map((x) => '当前值：' + x)
    )
  })

  it('切换滚动容器归零，键盘可选尾页且 Esc 回到入口', () => {
    mount('text')
    const old = get('.contract-scroll')
    old.scrollTop = 90
    const key = (element: HTMLElement, key: string): void => {
      act(() => {
        element.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
        )
      })
    }
    key(get('#contract-tab-io'), 'End')
    expect(document.activeElement).toBe(get('#contract-tab-run'))
    expect(get('.contract-scroll').scrollTop).toBe(0)
    expect(host.querySelectorAll('[role=tab][tabindex="0"]')).toHaveLength(1)
    key(get('#contract-tab-run'), 'ArrowRight')
    expect(document.activeElement).toBe(get('#contract-tab-overview'))
    key(get('#contract-tab-overview'), 'Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(opener)
  })
})
