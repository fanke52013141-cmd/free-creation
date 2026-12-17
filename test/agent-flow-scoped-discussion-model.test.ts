import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ScopedAgentDiscussionInput } from '../src/shared/agent-flow/scoped-discussion'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createCatalogScopedAgentChatTransport } from '../src/main/agent-flow/catalog-agent-transport'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import type { DiagnosticsEventInput } from '../src/shared/observability'

const digest = 'sha256:' + 'a'.repeat(64)
const request: ScopedAgentDiscussionInput = {
  protocol: 'scoped-v2',
  projectId: 'private-project',
  runId: 'private-run',
  taskId: 'private-task',
  stageKey: 'private-stage-receiver',
  round: 2,
  definitionRevision: digest,
  inputPlanHash: digest,
  requestBudgetBytes: 16384,
  goal: '明确叙事节奏',
  message: '只修改已选内容🎬',
  inputs: [
    {
      sourceStageKey: 'submitted-brief',
      sourcePortId: 'out-text',
      path: 'brief.setting',
      value: { kind: 'text', text: '批准的一个字段' }
    },
    {
      sourceStageKey: 'reference',
      sourcePortId: 'out-image',
      path: '',
      value: { kind: 'image', mediaId: 'private-media-id', mime: 'image/png' }
    }
  ],
  selectedDraft: {
    ref: {
      assetId: 'private-asset',
      versionId: 'private-version',
      sourceNodeId: 'shape:draft',
      sourcePortId: 'out-text'
    },
    digest,
    text: '指定稿件片段'
  },
  selectedEvents: [{ eventId: 'private-event-id', kind: 'note', text: '这一条意见' }]
}

function fixture() {
  const bodies: string[] = []
  const emit = (delta: unknown, finish_reason: string | null) =>
    'data: ' +
    JSON.stringify({
      id: 'discussion-fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture',
      choices: [{ index: 0, delta, finish_reason }]
    }) +
    '\n\n'
  const response = (content: string) =>
    new Response(
      emit({ role: 'assistant', content }, null) + emit({}, 'stop') + 'data: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } }
    )
  const fetchMock = vi.fn(async (_resource: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(String(init?.body))
    return response('仅给建议')
  })
  const transport = createCatalogScopedAgentChatTransport(
    { connectionId: 'fixture', baseURL: 'http://127.0.0.1:3210/v1', modelId: 'fixture' },
    fetchMock
  )
  const resolveInputs = vi.fn(() => { throw new Error('raw asset reads must stay in host') })
  const diagnostics = { projectId: request.projectId, taskId: request.taskId }
  const sdk = new AgentSdkModel(
    transport.model, request.projectId, { resolveInputs }, diagnostics, undefined, transport
  )
  return { bodies, fetchMock, transport, resolveInputs, diagnostics, sdk, response }
}

afterEach(() => setGatewayEventSink(null))

describe('scoped Agent discussion transport', () => {
  it('projects only selected material and declares no tools', async () => {
    const f = fixture()
    await expect(f.sdk.discussScoped(request, AbortSignal.timeout(5000))).resolves.toBe('仅给建议')
    const raw = JSON.parse(f.bodies[0])
    expect(f.fetchMock).toHaveBeenCalledTimes(1)
    expect(raw.tools ?? []).toEqual([])
    expect(raw.tool_choice).toBeUndefined()
    expect(JSON.parse(raw.messages.find((message: { role: string }) => message.role === 'user').content))
      .toEqual({
        goal: request.goal,
        message: request.message,
        inputs: [
          request.inputs[0],
          {
            sourceStageKey: 'reference',
            sourcePortId: 'out-image',
            path: '',
            value: { kind: 'image', mime: 'image/png' }
          }
        ],
        workingDraft: '指定稿件片段',
        selectedDiscussion: [{ kind: 'note', text: '这一条意见' }]
      })
    expect(f.bodies[0]).not.toContain('private-')
    expect(f.bodies[0]).not.toContain(digest)
    expect(f.resolveInputs).not.toHaveBeenCalled()
  })

  it('admits exact final UTF-8 size and does not send even one request below that cap', async () => {
    const f = fixture()
    const events: DiagnosticsEventInput[] = []
    setGatewayEventSink({ emit: (event) => { if (event) events.push(event) } })
    await f.sdk.discussScoped(request, AbortSignal.timeout(5000))
    const bytes = Buffer.byteLength(f.bodies[0], 'utf8')
    await expect(f.sdk.discussScoped(
      { ...request, requestBudgetBytes: bytes },
      AbortSignal.timeout(5000)
    )).resolves.toBe('仅给建议')
    await expect(f.sdk.discussScoped(
      { ...request, requestBudgetBytes: bytes - 1 },
      AbortSignal.timeout(5000)
    )).rejects.toMatchObject({ code: 'AGENT_CONTEXT_TOO_LARGE', phase: 'model-request-bytes' })
    expect(f.fetchMock).toHaveBeenCalledTimes(2)
    expect(events.filter((event) => event.event === 'model.request.failed')).toEqual([
      expect.objectContaining({
        attributes: expect.objectContaining({
          requestBytes: bytes,
          requestLimitBytes: bytes - 1,
          requestBoundaryCode: 'AGENT_CONTEXT_TOO_LARGE'
        })
      })
    ])
    expect(JSON.stringify(events)).not.toContain('指定稿件片段')
  })

  it('refuses an unpaired model, another task or implicit history without a send', async () => {
    const f = fixture()
    const unpaired = new AgentSdkModel(
      f.transport.model, request.projectId, { resolveInputs: f.resolveInputs }, f.diagnostics
    )
    const signal = AbortSignal.timeout(5000)
    await expect(unpaired.discussScoped(request, signal))
      .rejects.toMatchObject({ code: 'AGENT_SCOPED_TRANSPORT_REQUIRED' })
    for (const stale of [
      { ...request, taskId: 'another-task' },
      { ...request, projectId: 'another-project' },
      { ...request, history: [{ text: 'unselected discussion' }] }
    ]) {
      await expect(f.sdk.discussScoped(stale, signal))
        .rejects.toMatchObject({ code: 'AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH' })
    }
    expect(f.fetchMock).not.toHaveBeenCalled()
  })

  it('does not retry an unsuccessful provider submission', async () => {
    const f = fixture()
    f.fetchMock.mockResolvedValueOnce(
      new Response('{"error":{"message":"synthetic upstream response"}}', {
        status: 503,
        headers: { 'Content-Type': 'application/json' }
      })
    )
    await expect(f.sdk.discussScoped(request, AbortSignal.timeout(5000)))
      .rejects.toMatchObject({ code: 'AGENT_MODEL_FAILED' })
    expect(f.fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects a scoped reply too large for the existing collaboration transport', async () => {
    const f = fixture()
    f.fetchMock.mockResolvedValueOnce(f.response('建议'.repeat(2049)))
    await expect(f.sdk.discussScoped(request, AbortSignal.timeout(5000)))
      .rejects.toMatchObject({ code: 'COLLABORATION_LIMIT', phase: 'discussion' })
    expect(f.fetchMock).toHaveBeenCalledTimes(1)
  })
})
