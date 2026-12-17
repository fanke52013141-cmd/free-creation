// @vitest-environment jsdom
// Regression coverage for read-time states and version identity. No live stores or vendor calls.
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import type { FlowAgentCollaborationView } from '../src/shared/agent-flow/desktop-tasks'
import { AgentCollaborationPanel } from '../src/renderer/src/nodes/specs/AgentCollaborationPanel'
import { useAgentCollaboration } from '../src/renderer/src/canvas/use-agent-collaboration'

const harness = vi.hoisted(() => ({ save: vi.fn() }))
vi.mock('../src/renderer/src/canvas/flow-asset-actions', () => ({
  ensureCanvasSaved: harness.save
}))
vi.mock('../src/renderer/src/canvas/history', () => ({ markUndoPoint: vi.fn() }))
vi.mock('../src/renderer/src/stores/save-coordinator', () => ({
  useSaveCoordinator: { getState: () => ({ deps: { projectId: 'test-project' } }) }
}))
vi.mock('../src/renderer/src/components/AppSelect', () => ({
  AppSelect: (props: React.SelectHTMLAttributes<HTMLSelectElement>) => <select {...props} />
}))

const ref = (versionId: string) => ({
  assetId: 'asset', sourceNodeId: 'shape:output', sourcePortId: 'out-text', versionId
})
const waiting = {
  task: { taskId: 'waiting-1', waitRevision: 1, state: 'waiting', waitKind: 'human' },
  goal: '测试目标', revision: 2, inputs: [], messages: [], candidates: [ref('a'), ref('b')]
} as FlowAgentCollaborationView
const envelope = <D,>(data: D) => ({ ok: true as const, data })
function deferred<D>() {
  let resolve!: (value: D) => void
  const promise = new Promise<D>((done) => { resolve = done })
  return { promise, resolve }
}
const value = (id: string) => envelope({ ref: ref(id), value: { kind: 'text', text: '正文-' + id } })

describe('协作界面只信当前读取及精确候选', () => {
  let host: HTMLDivElement
  let root: Root
  const api = {
    flowAgentCollaboration: vi.fn(),
    readFlowAsset: vi.fn(),
    listFlowAssets: vi.fn(),
    cooperateFlowAgent: vi.fn()
  }
  const props = {
    projectId: 'test-project',
    shape: { id: 'shape:node', props: { text: '原始提示' } },
    editor: { getShape: () => ({ meta: {}, props: { title: '处理结果' } }), updateShape: vi.fn() }
  } as unknown as ComponentProps<typeof AgentCollaborationPanel>
  const render = async (component = <AgentCollaborationPanel {...props} />) =>
    await act(async () => root.render(component))
  const select = async (id: string) => {
    const el = host.querySelector<HTMLSelectElement>('select[aria-label="选择交付版本"]')!
    await act(async () => {
      el.value = id
      el.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }
  const tap = async (part: string) => {
    const button = [...host.querySelectorAll('button')].find((el) => el.textContent?.includes(part))
    if (!button) throw new Error('Missing button: ' + part)
    await act(async () => button.click())
    return button
  }
  const primary = () => host.querySelector<HTMLButtonElement>('.agent-flow-accept')!

  beforeEach(() => {
    props.editor = { ...props.editor } as typeof props.editor
    vi.stubGlobal('React', React)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('api', api)
    for (const mock of Object.values(api)) mock.mockReset()
    api.flowAgentCollaboration.mockResolvedValue(envelope(waiting))
    api.cooperateFlowAgent.mockResolvedValue({ ok: false, error: { message: '拒绝提交测试夹具' } })
    harness.save.mockReset().mockResolvedValue(undefined)
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  })

  it('读取中和错误不是不存在；重试返回 null 后才显示空态', async () => {
    const read = deferred<unknown>()
    api.flowAgentCollaboration.mockReturnValueOnce(read.promise)
    await render()
    expect(host.textContent).toContain('正在读取协作记录')
    expect(host.textContent).not.toContain('暂无任务')
    await act(async () => read.resolve({ ok: false, error: { message: '隔离故障' } }))
    expect(host.querySelector('[role=alert]')?.textContent).toContain('隔离故障')
    expect(host.textContent).not.toContain('暂无任务')
    api.flowAgentCollaboration.mockResolvedValueOnce(envelope(null))
    await tap('重试读取')
    expect(host.textContent).toContain('暂无任务')
  })

  it('忽略旧选项迟到成功和迟到失败，不显示其他候选正文', async () => {
    await render()
    const staleOk = deferred<unknown>()
    const staleError = deferred<unknown>()
    api.readFlowAsset.mockReturnValueOnce(staleOk.promise)
      .mockReturnValueOnce(staleError.promise).mockResolvedValueOnce(value('b'))
    await select('a')
    await tap('查看所选版本')
    await select('b')
    await act(async () => staleOk.resolve(value('a')))
    expect(host.textContent).not.toContain('正文-a')
    await select('a')
    await tap('查看所选版本')
    await select('b')
    await tap('查看所选版本')
    await act(async () => staleError.resolve({ ok: false, error: { message: '由旧请求返回的故障' } }))
    expect(host.textContent).toContain('正文-b')
    expect(host.textContent).not.toContain('由旧请求返回')
    expect(primary().disabled).toBe(false)
  })

  it('当前回执版本错误不可交付；主动选择恢复可选预览并只发对应版本', async () => {
    await render()
    api.readFlowAsset.mockResolvedValueOnce(value('a'))
    await select('b')
    await tap('查看所选版本')
    expect(host.textContent).toContain('候选 2 读取失败')
    expect(primary().disabled).toBe(true)
    await tap('提交意见与选择')
    expect(api.cooperateFlowAgent).not.toHaveBeenCalled()
    await select('a')
    expect(primary().disabled).toBe(false)
    await tap('提交意见与选择')
    expect(api.cooperateFlowAgent.mock.calls[0]?.[0].selectedOutputs).toEqual([ref('a')])
  })

  it('保存画布中重复点击只占一次；换节点后旧点击不调用 IPC', async () => {
    await render()
    await select('b')
    const saving = deferred<void>()
    harness.save.mockReturnValueOnce(saving.promise)
    await act(async () => {
      primary().click()
      primary().click()
    })
    expect(harness.save).toHaveBeenCalledTimes(1)
    await render(<AgentCollaborationPanel key="new" {...props} />)
    await act(async () => saving.resolve())
    expect(api.cooperateFlowAgent).not.toHaveBeenCalled()
  })

  it('工作台切换后迟到旧请求不能替换最新节点状态', async () => {
    function Hook({ id }: { id: string }) {
      const { load } = useAgentCollaboration('test-project', id)
      return <span>{load.state === 'ready' ? load.view.goal : load.state}</span>
    }
    const stale = deferred<unknown>()
    api.flowAgentCollaboration.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(envelope(null))
    await render(<Hook id="shape:a" />)
    expect(host.textContent).toBe('loading')
    await render(<Hook id="shape:b" />)
    expect(host.textContent).toBe('empty')
    await act(async () => stale.resolve(envelope(waiting)))
    expect(host.textContent).toBe('empty')
  })
  it('显式决定必须核对固定版本，V2 通过专用 editedOutput 而非讨论文本提交', async () => {
    const gateId = 'sha256:' + 'a'.repeat(64)
    const gated = { ...waiting, task: { ...waiting.task, humanGate: {
      gateId, taskId: waiting.task.taskId, waitRevision: 1, roleId: 'owner',
      allowed: ['approve', 'edit', 'reject', 'respond'], candidates: [ref('a'), ref('b')],
      proposalRefs: [ref('a')], purpose: 'adoption'
    } } } as FlowAgentCollaborationView
    api.flowAgentCollaboration.mockResolvedValueOnce(envelope(gated))
    await render()
    expect(primary().disabled).toBe(true)
    await select('a')
    expect(primary().disabled).toBe(true)
    api.readFlowAsset.mockResolvedValueOnce(value('a'))
    await tap('查看所选版本')
    await tap('编辑后采用')
    const textarea = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="修改交付版本"]')!
    expect(textarea.value).toBe('正文-a')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '人工修订 V2')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(textarea.value).toBe('人工修订 V2')
    await tap('确认修改并交付')
    expect(api.cooperateFlowAgent.mock.calls[0]?.[0]).toMatchObject({
      action: 'submit', decision: 'edit', gateId, accepted: true, text: '',
      selectedOutputs: [ref('a')], editedOutput: { kind: 'text', text: '人工修订 V2' }
    })
  })

  it('切换页签和只存笔记保留同轮草稿；旧预览、其他候选和新轮不可沿用改稿', async () => {
    const gated = { ...waiting, task: { ...waiting.task, humanGate: {
      gateId: 'sha256:' + 'c'.repeat(64), taskId: waiting.task.taskId, waitRevision: 1, roleId: 'owner',
      allowed: ['approve', 'edit', 'reject', 'respond'], candidates: [ref('a'), ref('b')],
      proposalRefs: [ref('a')], purpose: 'adoption'
    } } } as FlowAgentCollaborationView
    api.flowAgentCollaboration.mockResolvedValue(envelope(gated))
    api.readFlowAsset.mockImplementation((input) => Promise.resolve(value(input.versionId)))
    await render()
    const note = 'textarea[aria-label="讨论或反馈"]'
    const edit = 'textarea[aria-label="修改交付版本"]'
    const handoff = 'textarea[aria-describedby="collaboration-handoff-limit"]'
    const textarea = (selector: string) => host.querySelector<HTMLTextAreaElement>(selector)
    const fill = async (selector: string, value: string) => {
      const field = textarea(selector)!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value)
        field.dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    await select('a')
    await tap('查看所选版本')
    await tap('编辑后采用')
    await fill(edit, '尚未交付的改稿')
    await fill(handoff, '请使用修改版')
    await fill(note, '单独的笔记')
    await render(<div>其他页签</div>)
    await render()
    expect(textarea(note)?.value).toBe('单独的笔记')
    expect(textarea(edit)?.value).toBe('尚未交付的改稿')
    expect(textarea(handoff)?.value).toBe('请使用修改版')
    expect(primary().disabled).toBe(true)
    await tap('确认修改并交付')
    expect(api.cooperateFlowAgent).not.toHaveBeenCalled()
    await tap('查看所选版本')
    expect(primary().disabled).toBe(false)
    api.cooperateFlowAgent.mockResolvedValueOnce(envelope({ ...gated, revision: gated.revision + 1 }))
    await tap('保存讨论')
    expect(api.cooperateFlowAgent.mock.calls.map(([input]) => input.action)).toEqual(['note'])
    expect(textarea(note)?.value).toBe('')
    expect(textarea(edit)?.value).toBe('尚未交付的改稿')
    expect(textarea(handoff)?.value).toBe('请使用修改版')
    expect(primary().disabled).toBe(false)
    await select('b')
    expect(textarea(edit)).toBeNull()
    expect(primary().disabled).toBe(true)
    await select('a')
    expect(textarea(edit)?.value).toBe('尚未交付的改稿')
    const nextRound = { ...gated, task: { ...gated.task, waitRevision: 2, humanGate: {
      ...gated.task.humanGate!, waitRevision: 2
    } } }
    api.flowAgentCollaboration.mockResolvedValue(envelope(nextRound))
    await render(<AgentCollaborationPanel key="new-wait" {...props} />)
    expect(textarea(edit)).toBeNull()
    expect(textarea(handoff)?.value).toBe('')
    expect(primary().disabled).toBe(true)
  })

  it('没有候选时仅显示合法的回复或拒绝，不误报采用', async () => {
    const gateId = 'sha256:' + 'b'.repeat(64)
    const gated = { ...waiting, candidates: [], task: { ...waiting.task, humanGate: {
      gateId, taskId: waiting.task.taskId, waitRevision: 1, roleId: 'owner',
      allowed: ['reject', 'respond'], candidates: [], proposalRefs: [], purpose: 'discussion'
    } } } as FlowAgentCollaborationView
    api.flowAgentCollaboration.mockResolvedValueOnce(envelope(gated))
    await render()
    expect(primary().disabled).toBe(true)
    expect(host.textContent).toContain('本轮固定提案：0 项成果')
    await tap('提交拒绝意见')
    expect(api.cooperateFlowAgent.mock.calls[0]?.[0]).toMatchObject({
      action: 'submit', decision: 'reject', gateId, accepted: false, selectedOutputs: []
    })
  })

  it('固定提案默认采用前核对所有资产，版本不匹配不可确认', async () => {
    const gateId = 'sha256:' + 'c'.repeat(64)
    const gated = { ...waiting, task: { ...waiting.task, humanGate: {
      gateId, taskId: waiting.task.taskId, waitRevision: 1, roleId: 'owner',
      allowed: ['approve'], candidates: [ref('a'), ref('b')], proposalRefs: [ref('a'),ref('b')], purpose: 'adoption'
    } } } as FlowAgentCollaborationView
    api.flowAgentCollaboration.mockResolvedValueOnce(envelope(gated))
    await render()
    expect(primary().disabled).toBe(true)
    api.readFlowAsset.mockResolvedValueOnce(value('a')).mockResolvedValueOnce(value('a'))
    await tap('核对本轮提案')
    expect(primary().disabled).toBe(true)
    expect(host.textContent).toContain('提案读取失败')
    api.readFlowAsset.mockResolvedValueOnce(value('a')).mockResolvedValueOnce(value('b'))
    await tap('核对本轮提案')
    expect(primary().disabled).toBe(false)
    await tap('确认采用并交付')
    expect(api.cooperateFlowAgent.mock.calls[0]?.[0]).toMatchObject({ decision: 'approve', gateId, accepted: true, selectedOutputs: [] })
  })

})
