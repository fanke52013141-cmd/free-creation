// @vitest-environment jsdom
import * as React from 'react'
import { act, useLayoutEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Editor, createShapeId, createTLStore, defaultBindingUtils, defaultTools } from 'tldraw'
import { NodeCardUtil, type NodeCardShape } from '@renderer/canvas/NodeCardShape'
import { CarrierArrowUtil } from '@renderer/canvas/CarrierArrowUtil'
import { createEdge } from '@renderer/canvas/graph'
import * as executor from '@renderer/engine/executor'
import { ChatComposer } from '@renderer/canvas/ChatComposer'
import { ProviderSettingsPanel } from '@renderer/gateway/ProviderSettingsPanel'
import { ChatTurnFailure } from '@renderer/canvas/ChatTurnFailure'
import { parseChat, serializeChat, updateActiveChatConversation } from '@renderer/nodes/chatData'
import { useChatWorkbench, type ChatWorkbench } from '@renderer/canvas/use-chat-workbench'
import { useAppStore } from '@renderer/stores/app'
import { useGatewayStore } from '@renderer/stores/gateway'
import { useToastStore } from '@renderer/stores/toast'
import { registerAllNodeTypes } from './helpers/registerNodes'

registerAllNodeTypes()
let editor: Editor
let root: Root
let host: HTMLDivElement
let chat: ChatWorkbench
const render = vi.fn()
const start = vi.fn()
const chatId = createShapeId('chat')
const sourceId = createShapeId('source')
const otherId = createShapeId('unrelated')
const nodeType = 'node-card' as const

function Probe({ composer = false }: { composer?: boolean } = {}) {
  const value = useChatWorkbench(editor, chatId)
  useLayoutEffect(() => {
    chat = value
    render()
  }, [value])
  return (
    <>
      <ChatTurnFailure chat={value} />
      {composer && <><ChatComposer chat={value} /><ProviderSettingsPanel /></>}
      <output data-mode={value.mode} data-active={value.activeConversation.id}>
        {JSON.stringify([
          value.draft,
          value.editingText,
          value.data.documents ?? [],
          value.sources
        ])}
      </output>
    </>
  )
}

beforeEach(() => {
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('api', { gateway: { chatStart: start } })
  useAppStore
    .getState()
    .openProject({ id: 'probe', name: 'probe', graphVersion: 0, createdAt: 1, updatedAt: 1 })
  useGatewayStore.setState({
    loaded: true,
    providers: [
      {
        id: 'probe',
        name: 'probe fixture',
        specId: 'toapis',
        baseURL: 'https://fixture.invalid',
        hasApiKey: true,
        createdAt: 0,
        models: [
          { id: 'fixture', name: 'fixture', modality: 'text', operations: ['text.generate'] }
        ]
      }
    ]
  })
  const shapeUtils = [NodeCardUtil, CarrierArrowUtil]
  editor = new Editor({
    store: createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils }),
    shapeUtils,
    bindingUtils: defaultBindingUtils,
    tools: defaultTools,
    initialState: 'select',
    getContainer: () => document.createElement('div')
  })
  editor.createShapes([
    { id: sourceId, type: nodeType, props: { nodeType: 'text', title: '来源', text: '本文' } },
    { id: otherId, type: nodeType, props: { nodeType: 'text', title: '无关', text: '' } },
    {
      id: chatId,
      type: nodeType,
      x: 720,
      props: {
        nodeType: 'chat',
        text: JSON.stringify({
          modelKey: 'probe::fixture',
          messages: [
            { role: 'user', content: '旧问题' },
            { role: 'assistant', content: '旧回答' }
          ],
          imageSkill: { enabled: true },
          documents: [{ name: '原附件.txt', content: '仅原会话' }]
        })
      }
    }
  ])
  expect(
    createEdge(
      editor,
      { shapeId: sourceId, portId: 'out-text' },
      { shapeId: chatId, portId: 'in-text' },
      false
    )
  ).toBe(true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() => root.render(<Probe />))
  render.mockClear()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  editor.dispose()
  useAppStore.getState().setHome()
  useGatewayStore.setState(useGatewayStore.getInitialState(), true)
  useToastStore.getState().clear()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('C21: 实际 tldraw 节点信号和对话草稿范围', () => {
  it('不可识图时直接打开当前版本的模型设置，关闭后附件和输入仍在，零请求', async () => {
    const listProviders = vi.fn().mockResolvedValue({ ok: true, data: useGatewayStore.getState().providers })
    vi.stubGlobal('api', { gateway: { chatStart: start, listProviders } })
    await act(async () => {
      root.render(<Probe composer />)
      chat.setDraft('这张图是什么？')
      chat.setDraftImages([{ mediaId: 'one', mediaPath: 'media/one.png', name: 'one.png', mime: 'image/png' }])
    })
    const action = Array.from(host.querySelectorAll('button')).find(button => button.textContent === '到模型设置启用识图')
    expect(action).toBeDefined()
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="发送消息"]')?.disabled).toBe(true)
    await act(async () => { action!.click() })
    expect(useGatewayStore.getState().settingsOpen).toBe(true)
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('模型供应商')
    expect(listProviders).toHaveBeenCalled()
    act(() => useGatewayStore.getState().closeSettings())
    expect(chat.draft).toBe('这张图是什么？')
    expect(chat.draftImages.map(x => x.mediaId)).toEqual(['one'])
    expect(start).not.toHaveBeenCalled()
  })

  it('无关节点写入 100 次零重绘；只有直连可见摘要变化或当前节点变化会重绘', () => {
    expect(chat.sources).toMatchObject([
      { title: expect.stringContaining('来源'), available: true }
    ])
    act(() => {
      for (let i = 0; i < 100; i++)
        editor.updateShape({ id: otherId, type: nodeType, props: { text: 'stream ' + i } })
    })
    expect(render).not.toHaveBeenCalled()
    act(() => editor.updateShape({ id: sourceId, type: nodeType, props: { text: '仍有内容' } }))
    expect(render).not.toHaveBeenCalled()
    act(() =>
      editor.updateShape({ id: sourceId, type: nodeType, props: { title: '新来源', text: '' } })
    )
    expect(chat.sources).toMatchObject([
      { title: expect.stringContaining('新来源'), available: false }
    ])
    const arrow = editor.getCurrentPageShapes().find((shape) => shape.type === 'arrow')!
    act(() => editor.deleteShapes([arrow.id]))
    expect(chat.sources).toEqual([])
    act(() => editor.updateShape({ id: chatId, type: nodeType, props: { title: '当前节点更新' } }))
    expect(chat.shape?.props.title).toBe('当前节点更新')
  })

  it('同步换主、草稿和编辑；调用旧控件不会发送或丢掉历史编辑', async () => {
    const original = chat.activeConversation.id
    act(() => {
      chat.setDraft('原草稿')
      chat.setSendMode('image')
    })
    expect(chat.draft).toBe('原草稿')
    expect(chat.mode).toBe('image')
    const former = chat
    const flush = vi.spyOn(editor.store, '_flushHistory').mockImplementation(() => {})
    try {
      await act(async () => {
        former.switchSession()
        // Deliberately call an older handler before React finishes this tick.
        await former.send()
      })
      expect(chat.activeConversation.id).not.toBe(original)
      expect([chat.draft, chat.mode, chat.messages, chat.data.documents]).toEqual([
        '',
        'chat',
        [],
        []
      ])
      expect(start).not.toHaveBeenCalled()
      act(() => chat.switchSession(original))
      expect([chat.draft, chat.mode]).toEqual(['原草稿', 'image'])
      expect(chat.data.documents).toHaveLength(1)
      act(() => chat.beginEdit(0))
      act(() => chat.setEditingText('用户尚未提交的修订'))
      const editing = chat
      const other = chat.conversations.find((s) => s.id !== original)!.id
      await act(async () => {
        editing.switchSession(other)
        await editing.applyEdit(0, '不应提交')
      })
      expect(chat.editingIndex).toBeNull()
      expect(chat.draft).toBe('')
      expect(start).not.toHaveBeenCalled()
      act(() => chat.switchSession(original))
      expect(chat.editingText).toBe('用户尚未提交的修订')
      expect(chat.editingIndex).toBe(0)
      expect(chat.messages[0]?.content).toBe('旧问题')
      expect(
        JSON.parse(editor.getShape<NodeCardShape>(chatId)!.props.text).messages[0].content
      ).toBe('旧问题')
    } finally {
      flush.mockRestore()
    }
  })

  it('只显示当前会话的安全失败提示，不把旧运行错误带入新对话', () => {
    act(() =>
      editor.updateShape({
        id: chatId,
        type: nodeType,
        props: {
          text: serializeChat(
            updateActiveChatConversation(chat.data, [{ role: 'user', content: '待回复的问题' }])
          )
        }
      })
    )
    const finishedAt = chat.activeConversation.updatedAt + 2
    act(() =>
      editor.updateShape({
        id: chatId,
        type: nodeType,
        meta: {
          nodeRun: {
            runId: 'failed-chat-run',
            status: 'failed',
            startedAt: finishedAt - 1,
            finishedAt,
            inputs: {},
            error: {
              phase: 'execution',
              reason: '模型没有返回可显示的内容，请检查图片输入能力和供应商响应'
            }
          }
        }
      })
    )
    expect(chat.failureMessage).toBe('模型没有返回可显示的内容，请检查图片输入能力和供应商响应')
    act(() => chat.switchSession())
    expect(chat.failureMessage).toBeUndefined()
  })
})

describe('对话工作台中实际发送与失败反馈', () => {
  it('失败显示在当前对话而非回复正文；切换与重开视图仍在，点击重试不重复用户消息', async () => {
    const run = vi
      .spyOn(executor, 'runNodeManually')
      .mockResolvedValueOnce({ status: 'failed', reason: '模型返回为空' })
    const original = chat.activeConversation.id
    act(() => chat.setDraft('这是什么？'))
    await act(async () => {
      await chat.send()
    })
    expect(run).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[role=alert]')?.textContent).toContain('模型没有返回可显示的正文')
    expect(chat.messages.map((m) => m.content)).toEqual(['旧问题', '旧回答', '这是什么？'])
    expect(chat.draft).toBe('')
    act(() => chat.switchSession())
    expect(host.querySelector('[role=alert]')).toBeNull()
    act(() => chat.switchSession(original))
    // Failure must outlive a transient toast and a closed/reopened workspace.
    act(() => root.render(null))
    act(() => root.render(<Probe />))
    expect(host.querySelector('[role=alert] button')?.textContent).toBe('重试此条消息')
    run.mockImplementationOnce(async () => {
      const value = parseChat(editor.getShape<NodeCardShape>(chatId)!.props.text)
      expect(value.messages.filter((m) => m.content === '这是什么？')).toHaveLength(1)
      const done = updateActiveChatConversation(value, [
        ...value.messages,
        { role: 'assistant', content: '正常回复' }
      ])
      editor.updateShape({ id: chatId, type: nodeType, props: { text: serializeChat(done) } })
      return { status: 'done' }
    })
    await act(async () => {
      ;(host.querySelector('[role=alert] button') as HTMLButtonElement).click()
    })
    expect(run).toHaveBeenCalledTimes(2)
    expect(chat.messages.map((m) => m.content)).toEqual([
      '旧问题',
      '旧回答',
      '这是什么？',
      '正常回复'
    ])
    expect(host.querySelector('[role=alert]')).toBeNull()
  })

  it('拒绝核对原任务不是新的失败：保留准确原因和原有消息；拒绝新发消息时恢复草稿', async () => {
    const reason = '原任务可能已经提交或计费。请先核对供应商记录及本地素材，再决定是否重新生成。'
    const run = vi
      .spyOn(executor, 'runNodeManually')
      .mockResolvedValueOnce({ status: 'failed', reason: '供应商拒绝请求参数（HTTP 400）' })
      .mockResolvedValue({ status: 'skipped', reason })
    act(() => chat.setDraft('首次提交'))
    await act(async () => {
      await chat.send()
    })
    const first = editor.getShape<NodeCardShape>(chatId)!
    expect(host.querySelector('[role=alert]')?.textContent).toContain('供应商拒绝请求参数')
    await act(async () => {
      ;(host.querySelector('[role=alert] button') as HTMLButtonElement).click()
    })
    expect(editor.getShape<NodeCardShape>(chatId)!.props.text).toBe(first.props.text)
    expect(editor.getShape<NodeCardShape>(chatId)!.meta.chatTurnFailure).toEqual(
      first.meta.chatTurnFailure
    )
    expect(host.querySelector('[role=alert]')?.textContent).toContain('供应商拒绝请求参数')
    act(() => chat.setDraft('用户想另发的消息'))
    await act(async () => {
      await chat.send()
    })
    expect(chat.draft).toBe('用户想另发的消息')
    expect(chat.messages.map((m) => m.content)).toEqual(['旧问题', '旧回答', '首次提交'])
    expect(editor.getShape<NodeCardShape>(chatId)!.meta.chatTurnFailure).toEqual(
      first.meta.chatTurnFailure
    )
    expect(run).toHaveBeenCalledTimes(3)
  })

  it('异常返回和意外reject均有反馈，不把供应商原文持久化到失败提示', async () => {
    vi.spyOn(executor, 'runNodeManually').mockRejectedValueOnce(
      new Error('HTTP 401 synthetic-secret-do-not-persist')
    )
    act(() => chat.setDraft('hello'))
    await act(async () => {
      await chat.send()
    })
    expect(host.querySelector('[role=alert]')?.textContent).toContain('供应商鉴权失败')
    const stored = JSON.stringify(editor.getShape<NodeCardShape>(chatId)!.meta.chatTurnFailure)
    expect(stored).not.toContain('synthetic-secret')
    expect(stored).not.toContain('hello')
  })

  it('视觉未验证时入口在清空草稿之前拦截，切回纯文本后正常提交', async () => {
    const run = vi
      .spyOn(executor, 'runNodeManually')
      .mockResolvedValue({ status: 'failed', reason: '模型返回为空' })
    act(() => {
      chat.setDraft('识图')
      chat.setDraftImages([
        { mediaId: 'm1', mediaPath: 'media/a.png', mime: 'image/png', name: 'a.png' }
      ])
    })
    await act(async () => {
      await chat.send()
    })
    expect(run).not.toHaveBeenCalled()
    expect(chat.draft).toBe('识图')
    expect(chat.draftImages).toHaveLength(1)
    expect(chat.messages).toHaveLength(2)
    act(() => chat.setDraftImages([]))
    await act(async () => {
      await chat.send()
    })
    expect(run).toHaveBeenCalledTimes(1)
    expect(chat.messages.at(-1)?.content).toBe('识图')
  })
})
