import { describe, it, expect, vi } from 'vitest'
import { projectAiProcessOutputsShared } from '../src/shared/engine/family-projections'
import { chatTextInputs, currentChatRequest } from '../src/shared/engine/chat-text-inputs'
import { TEXT_MERGE_SEPARATOR } from '../src/shared/engine/helpers'
import type { ContractInputMap } from '../src/shared/engine/inputs'
import type { NodeShape, NodeExecutionContext } from '../src/shared/engine/executor-types'
import { chatExecutor } from '../src/shared/engine/executors/chat'
import type { ChatStartInput, GatewayEvent } from '../src/shared/contracts'
import { parseChat, prepareChatRegeneration, serializeChat } from '../src/shared/engine/chat-data'

function prior(config: unknown, result: unknown): NodeShape {
  return {
    props: { config: JSON.stringify(config) },
    meta: { nodeResult: JSON.stringify(result) }
  } as NodeShape
}
describe('AI 处理 · 只投影符合当前输出契约的历史结果', () => {
  it('切换模式或收紧 schema 后不默认转发旧数据，不销毁原答案', () => {
    const result = { kind: 'json', data: { old: true } }
    const shape = prior({ mode: 'json', jsonSchema: { id: 'list.items', version: 1 } }, result)
    expect(projectAiProcessOutputsShared(shape)).toEqual({})
    expect(shape.meta?.nodeResult).toBe(JSON.stringify(result))
    expect(projectAiProcessOutputsShared(prior({ mode: 'text' }, result))).toEqual({})
    expect(
      projectAiProcessOutputsShared(prior({ mode: 'markdown' }, { kind: 'text', text: 'out' }))
    ).toEqual({})
    for (const schema of [{ id: 'list.items', version: '1' }, { id: 'unknown', version: 1 }, null])
      expect(
        projectAiProcessOutputsShared(prior({ mode: 'json', jsonSchema: schema }, result))
      ).toEqual({})
  })
  it('兼容旧配置、默认 json.any 和重新校验成功的结果', () => {
    const json = { kind: 'json', data: [{ id: 'first' }] }
    for (const config of [
      {},
      { mode: 'json' },
      { mode: 'json', jsonSchema: { id: 'list.items', version: 1 } }
    ])
      expect(projectAiProcessOutputsShared(prior(config, json))).toEqual({ 'out-json': json })
    const markdown = { kind: 'markdown', text: '# 明细' }
    expect(projectAiProcessOutputsShared(prior({}, markdown))).toEqual({ 'out-markdown': markdown })
    expect(projectAiProcessOutputsShared(prior({ mode: 'json' }, { kind: 'json' }))).toEqual({})
  })
})
function inputs(text: string): ContractInputMap {
  const packet = {
    type: 'text' as const,
    value: { kind: 'text' as const, text },
    source: { nodeId: 'up', portId: 'out-text', runId: 'r', assetId: 'a', versionId: 'v1' },
    createdAt: 0
  }
  return new Map([
    ['in-text', [packet, packet]],
    ['other', [{ ...packet, value: { kind: 'text' as const, text: 'PRIVATE-OTHER' } }]]
  ])
}
describe('AI 对话 · 按当前会话、显式端口最小化传输', () => {
  it('只读 in-text，按来源与内容指纹去重，剥离旧格式重复上游和内部元数据', async () => {
    const { text, refs } = await chatTextInputs(inputs('素材原文'))
    expect(text).toBe('素材原文')
    expect(refs).toEqual([
      {
        nodeId: 'up',
        portId: 'out-text',
        runId: 'r',
        assetId: 'a',
        versionId: 'v1',
        contentHash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/)
      }
    ])
    const previous = '素材原文' + TEXT_MERGE_SEPARATOR + '第一问'
    expect(
      currentChatRequest(
        [
          { role: 'user', content: previous },
          {
            role: 'assistant',
            content: '旧答复',
            reasoning: '私密',
            deliveryVersion: 'old',
            agentSteps: [{ name: 'tool', status: 'done' }]
          },
          { role: 'assistant', content: '中断答复', completion: 'streaming' },
          { role: 'user', content: '第二问', inputRefs: refs }
        ],
        text,
        'user'
      )
    ).toEqual([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '旧答复' },
      { role: 'user', content: text + TEXT_MERGE_SEPARATOR + '第二问' }
    ])
  })
  it('旧纯端口历史仅在正文完全相同且仍有授权输入时复用；不改原文或新用户输入', async () => {
    const { text, refs } = await chatTextInputs(inputs('原始素材'))
    const old = [
      { role: 'user' as const, content: text },
      { role: 'assistant' as const, content: '旧答复' }
    ]
    const snapshot = structuredClone(old)
    const next = { role: 'user' as const, content: '继续' }
    const migrated = currentChatRequest([...old, next], text, 'user')
    expect(migrated[0].content).toContain('相同')
    expect(JSON.stringify(migrated).split(text)).toHaveLength(2)
    expect(currentChatRequest(old, text, 'summary')[0].content).toContain('相同')
    expect(old).toEqual(snapshot)
    for (const other of ['', '部分' + text, text + ' ']) {
      expect(currentChatRequest([...old, next], other, 'user')[0].content).toBe(text)
    }
    for (const explicit of [
      [{ ...old[0], inputRefs: refs }, old[1]],
      [{ ...old[0], intent: 'image' as const }, old[1]],
      [old[0], { ...old[1], completion: 'complete' as const }]
    ]) {
      expect(currentChatRequest([...explicit, next], text, 'user')[0].content).toBe(text)
    }
    expect(currentChatRequest([old[0]], text, 'user')[0].content).toBe(text)
  })
  it('真实执行器 5 轮只发送 1 份万字上游，保留用户原话、模型默认和重新生成的引用约束', async () => {
    const captured: ChatStartInput[] = []
    const amended: string[] = []
    let listener: ((event: GatewayEvent) => void) | undefined
    const gateway = {
      chatStart: async (input: ChatStartInput) => {
        captured.push(input)
        const taskId = 't' + captured.length
        listener?.({ kind: 'chat-delta', text: '回复', taskId })
        listener?.({ kind: 'chat-done', taskId })
        return { ok: true, data: { taskId } }
      },
      onEvent: (fn: (e: GatewayEvent) => void) => {
        listener = fn
        return () => {
          listener = undefined
        }
      },
      resolveModelFeature: async () => ({
        ok: true,
        data: {
          providerId: 'p',
          modelId: 'm',
          modelKey: 'p::m',
          featureKey: 'text.chat',
          operation: 'text.generate'
        }
      })
    }
    const content = '长'.repeat(10000)
    const ctx = {
      node: { id: 'chat', type: 'chat' },
      projectId: 'p',
      shape: { props: { config: '{}', text: '{}' } },
      inputs: inputs(content),
      signal: { cancelled: false },
      providers: [{ id: 'p', name: 'p', models: [{ id: 'm', name: 'm', modality: 'text' }] }],
      gateway,
      updateProps: vi.fn((patch: { text: string }) => {
        amended.push(patch.text)
      })
    } as unknown as NodeExecutionContext
    let data = parseChat('{}')
    for (let round = 0; round < 5; round++) {
      data.messages.push({ role: 'user', content: '追问' + round })
      ctx.shape.props.text = serializeChat(data)
      expect(await chatExecutor(ctx)).toEqual({ status: 'done' })
      data = parseChat(amended.at(-1)!)
      expect(data.messages.at(-2)).toMatchObject({
        content: '追问' + round,
        inputRefs: [{ versionId: 'v1' }]
      })
      expect(data.messages.at(-1)).toMatchObject({ content: '回复', completion: 'complete' })
      expect(parseChat(amended.at(-2)!).messages.at(-1)?.completion).toBe('streaming')
      expect(data.modelKey).toBe('')
      expect(JSON.stringify(data)).not.toContain(content)
      const wire = JSON.stringify(captured[round].messages)
      expect(wire.split(content)).toHaveLength(2)
      expect(wire).not.toMatch(/PRIVATE-OTHER|inputRefs|agentSteps|completion/)
    }
    const first = Buffer.byteLength(JSON.stringify(captured[0].messages))
    const fifth = Buffer.byteLength(JSON.stringify(captured[4].messages))
    expect(fifth - first).toBeLessThan(500)
    const regen = prepareChatRegeneration(data, data.messages.length - 1)!
    ctx.shape.props.text = serializeChat(regen)
    ctx.inputs = inputs('替换后的素材')
    expect(await chatExecutor(ctx)).toMatchObject({ status: 'failed', diagnosticPhase: 'input' })
    expect(captured).toHaveLength(5)
  })
})
