import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FlowCommandReceipt } from '../src/shared/agent-flow/commands'
import {
  buildEffectiveInputPlan,
  effectiveInputScopeHash,
  type EffectiveInputConsumer,
  type EffectiveInputDelivery,
  type EffectiveInputScope
} from '../src/shared/agent-flow/effective-input-plan'
import { AgentSdkModel } from '../src/main/agent-flow/runtime-model'
import { createCatalogScopedAgentChatTransport } from '../src/main/agent-flow/catalog-agent-transport'
import { createGlmCompatibleFetch } from '../src/main/gateway/glm-request'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import type { DiagnosticsEventInput } from '../src/shared/observability'
import {
  createScopedAgentFetchTransport,
  type ScopedAgentModelContext
} from '../src/main/agent-flow/scoped-model-input'

const hidden = 'AUDIT_NOT_FOR_MODEL'
const projects = 'p1'
const sourceScope: EffectiveInputScope = {
  projectId: projects,
  runId: 'run-a',
  taskId: 'task-a',
  stageKey: 'stage-write',
  round: 1,
  definitionRevision: `sha256:${'b'.repeat(64)}`
}

const d = (
  port: string,
  text: string,
  scope: EffectiveInputScope = sourceScope
): EffectiveInputDelivery => ({
  projectId: scope.projectId,
  runId: scope.runId,
  round: scope.round,
  deliveryId: `delivery:${port}`,
  sourceStageKey: 'submit',
  sourcePortId: port,
  ref: {
    sourceNodeId: 'shape:source',
    sourcePortId: port,
    assetId: `asset:${port}`,
    versionId: `v:${port}`
  },
  value: { kind: 'json', data: { excerpt: text, privateMeta: hidden + 'Z'.repeat(5000) } }
})
const a = d('out-json', '需要🎬"\\')
const observed = d('out-observed', '确认结果🐈')
const t = d('out-internal', hidden + ':tool')
const modelSlot: EffectiveInputConsumer = { kind: 'model' }
const toolSlot: EffectiveInputConsumer = {
  kind: 'tool',
  nodeId: 'write-scene',
  targetPortId: 'in-text'
}

function makePlan(
  ds: Array<[EffectiveInputDelivery, EffectiveInputConsumer]>,
  scope = sourceScope
): ReturnType<typeof buildEffectiveInputPlan> {
  const selectors = ds.map(([source, consumer]) => ({
    sourceStageKey: source.sourceStageKey,
    sourcePortId: source.sourcePortId,
    path: 'excerpt',
    required: true,
    consumer
  }))
  return buildEffectiveInputPlan({
    scope,
    selectors,
    slots: [modelSlot, toolSlot].map((consumer) => ({
      consumer,
      kinds: ['json'],
      cardinality: 'many',
      required: false
    })),
    grants: ds.map(([source, consumer]) => ({
      sourceStageKey: source.sourceStageKey,
      sourcePortId: source.sourcePortId,
      consumer,
      path: 'excerpt',
      scopeHash: effectiveInputScopeHash(scope),
      deliveryId: source.deliveryId,
      sourceRound: source.round,
      ref: source.ref
    })),
    deliveries: ds.map(([source]) => source),
    budgetBytes: 16384
  })
}

const hiddenRef = {
  sourceNodeId: 'shape:source',
  sourcePortId: 'out-extra',
  assetId: 'asset:DO_NOT_SEND_RAW_BINDING',
  versionId: 'v:hidden'
}

function receipt(state: FlowCommandReceipt['state'] = 'committed'): FlowCommandReceipt {
  return {
    commandId: 'ledger-only-command',
    projectId: projects,
    taskId: sourceScope.taskId,
    runId: 'ledger-only-run',
    targetNodeId: 'write-scene',
    outputRefs: [observed.ref],
    handoffNote: hidden + ' receipt note',
    inputFingerprint: hidden + ' fingerprint',
    inputs: [{ targetPortId: 'in-text', assets: [hiddenRef] }],
    state
  }
}
function context(requestBudgetBytes = 32768): ScopedAgentModelContext {
  return {
    goal: '分镜',
    mode: 'autonomous',
    directInputs: [hiddenRef],
    // v1 fields deliberately stay present; their shape is not the outbound contract.
    contextManifest: {
      schemaVersion: 1,
      stageKey: 'unused',
      entries: [
        {
          sourceStageKey: 'raw',
          path: 'text',
          kind: 'text',
          value: hidden,
          bytes: hidden.length,
          required: true,
          contentHash: `sha256:${'c'.repeat(64)}`
        }
      ],
      missing: [],
      dropped: [],
      budget: { limitBytes: 100, usedBytes: hidden.length, exceeded: false },
      manifestHash: `sha256:${'d'.repeat(64)}`
    },
    targets: [
      {
        nodeId: 'write-scene',
        contractVersion: 1,
        inputs: [{ targetPortId: 'in-text', assets: [hiddenRef] }]
      }
    ],
    skills: [
      {
        id: 'story-skill',
        version: '1',
        name: '分镜',
        description: '组织镜头',
        contentHash: `sha256:${'e'.repeat(64)}`,
        resources: ['SKILL.md', 'layout']
      }
    ],
    loaded: {
      'story-skill@1:SKILL.md': 'APPROVED_BOUND_SKILL',
      'some-other-skill@2:private': hidden
    },
    receipts: [receipt()],
    humanAccepted: false,
    humanFeedback: hidden + ' unused human feedback',
    rework: {
      originalTaskId: 'prior',
      reviewId: 'review-a',
      reviewNodeId: 'shape:review',
      rulesVersion: 'rules',
      rejectedOutputs: [hiddenRef],
      criteria: hidden + ' old review criteria',
      feedback: hidden + ' unused review feedback',
      round: 1
    },
    scopedInput: {
      protocol: 'scoped-v2',
      inputPlan: makePlan([
        [a, modelSlot],
        [t, toolSlot]
      ]),
      requestBudgetBytes
    }
  }
}

const servers: Server[] = []
afterEach(async () => {
  setGatewayEventSink(null)
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        })
    )
  )
})

function fixtureResponse(responseName = 'execute_node'): string {
  const fn = { name: responseName, arguments: JSON.stringify({ targetNodeId: 'write-scene' }) }
  const chunk = (delta: unknown, finish_reason: unknown): string =>
    'data: ' +
    JSON.stringify({
      id: 'decision',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture',
      choices: [{ index: 0, delta, finish_reason }]
    }) +
    '\n\n'
  return (
    chunk({ tool_calls: [{ index: 0, id: 'call', type: 'function', function: fn }] }, null) +
    chunk({}, 'tool_calls') +
    'data: [DONE]\n\n'
  )
}

async function fixture(options: { rewrite?: boolean } = {}): Promise<{
  sdk: AgentSdkModel
  bodies: string[]
  resolveInputs: ReturnType<typeof vi.fn>
}> {
  const bodies: string[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    bodies.push(Buffer.concat(chunks).toString('utf8'))
    res.setHeader('Content-Type', 'text/event-stream')
    res.end(fixtureResponse())
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  const transport = !options.rewrite
    ? createCatalogScopedAgentChatTransport({
        connectionId: 'fixture',
        baseURL,
        modelId: 'fixture'
      })
    : createScopedAgentFetchTransport(
        (guarded) =>
          createOpenAICompatible({
            name: 'fixture',
            baseURL,
            fetch: options.rewrite
              ? (request, init) =>
                  guarded(request, {
                    ...init,
                    body: JSON.stringify({
                      ...JSON.parse(String(init?.body)),
                      vendorReasoning: 'X'.repeat(256)
                    })
                  })
              : guarded
          }).chatModel('fixture'),
        fetch
      )
  const resolveInputs = vi.fn(() => [
    {
      projectId: projects,
      graphVersion: 1,
      digest: 'synthetic',
      ordinal: 1,
      createdAt: 1,
      value: { kind: 'text' as const, text: hidden + ':legacy' },
      ref: hiddenRef
    }
  ])
  const sdk = new AgentSdkModel(
    transport.model,
    projects,
    { resolveInputs },
    {
      traceId: 'trace',
      taskId: sourceScope.taskId
    },
    undefined,
    transport
  )
  return { sdk, bodies, resolveInputs }
}

function dto(wire: string): Record<string, unknown> {
  const raw = JSON.parse(wire)
  return JSON.parse(
    raw.messages.find((message: { role: string }) => message.role === 'user').content
  )
}

describe('real SDK scoped Agent decision transport', () => {
  it('reads only model-slot material on both real HTTP rounds, not each tool’s assets or unused receipts', async () => {
    const f = await fixture()
    const input = context()
    await expect(
      f.sdk.decide({ ...input, receipts: [] }, AbortSignal.timeout(5000))
    ).resolves.toMatchObject({
      kind: 'execute',
      targetNodeId: 'write-scene'
    })
    await expect(f.sdk.decide(input, AbortSignal.timeout(5000))).resolves.toMatchObject({
      kind: 'execute'
    })
    expect(f.bodies).toHaveLength(2)
    expect(f.resolveInputs).not.toHaveBeenCalled()
    for (const wire of f.bodies) {
      const body = dto(wire)
      expect(body).not.toHaveProperty('contextManifest')
      expect(body).not.toHaveProperty('directInputs')
      expect(body).not.toHaveProperty('rejectedOutputs')
      expect(body).not.toHaveProperty('humanFeedback')
      expect(body).toMatchObject({
        fixedInputs: [
          { sourcePortId: 'out-json', path: 'excerpt', value: { kind: 'json', data: '需要🎬"\\' } }
        ],
        targets: [{ nodeId: 'write-scene', contractVersion: 1 }],
        rework: { round: 1 },
        loaded: { 'story-skill@1:SKILL.md': 'APPROVED_BOUND_SKILL' },
        observedOutputs: []
      })
      expect(wire.split('需要🎬')).toHaveLength(2)
      expect(wire).not.toContain(hidden)
      expect(wire).not.toContain('ledger-only')
      expect(wire).not.toContain('DO_NOT_SEND_RAW_BINDING')
    }
    expect(dto(f.bodies[1])).toMatchObject({
      receipts: [{ state: 'committed', outputRefs: [observed.ref] }],
      progress: { committedExecutions: 1 }
    })
  })

  it('shows only an independently granted committed observation and explicitly approved feedback', async () => {
    const f = await fixture()
    const input = context()
    input.humanFeedback = '人工确认的局部改动'
    input.rework = { ...input.rework!, feedback: '审核已确认的返工意见' }
    input.scopedInput = {
      ...input.scopedInput!,
      observationPlan: makePlan([[observed, modelSlot]]),
      includeHumanFeedback: true,
      includeReworkFeedback: true
    }
    await f.sdk.decide(input, AbortSignal.timeout(5000))
    expect(f.bodies).toHaveLength(1)
    expect(dto(f.bodies[0])).toMatchObject({
      observedOutputs: [
        {
          sourceStageKey: 'submit',
          sourcePortId: 'out-observed',
          value: { kind: 'json', data: '确认结果🐈' }
        }
      ],
      humanFeedback: '人工确认的局部改动',
      rework: { round: 1, feedback: '审核已确认的返工意见' }
    })
    expect(f.bodies[0]).not.toContain(hidden)
    expect(f.resolveInputs).not.toHaveBeenCalled()
  })

  it('rejects observation refs from failed receipts, and earlier scopes, before HTTP', async () => {
    const f = await fixture()
    const input = context()
    await expect(
      f.sdk.decide(
        {
          ...input,
          receipts: [receipt('failed')],
          scopedInput: { ...input.scopedInput!, observationPlan: makePlan([[observed, modelSlot]]) }
        },
        AbortSignal.timeout(5000)
      )
    ).rejects.toMatchObject({ code: 'AGENT_OBSERVATION_UNVERIFIED' })
    const old = { ...sourceScope, runId: 'earlier-run' }
    await expect(
      f.sdk.decide(
        {
          ...input,
          scopedInput: {
            ...input.scopedInput!,
            observationPlan: makePlan([[d('out-observed', 'earlier', old), modelSlot]], old)
          }
        },
        AbortSignal.timeout(5000)
      )
    ).rejects.toMatchObject({ code: 'AGENT_EFFECTIVE_INPUT_SCOPE_MISMATCH' })
    expect(f.bodies).toHaveLength(0)
    expect(f.resolveInputs).not.toHaveBeenCalled()
  })

  it('uses actual final JSON bytes including tools, escaping and a provider rewrite at the last boundary', async () => {
    const f = await fixture({ rewrite: true })
    await f.sdk.decide(context(), AbortSignal.timeout(5000))
    const wire = f.bodies[0]
    const bytes = Buffer.byteLength(wire, 'utf8')
    expect(wire.length).toBeLessThan(bytes)
    expect(JSON.parse(wire)).toMatchObject({
      vendorReasoning: 'X'.repeat(256),
      tools: expect.arrayContaining([expect.objectContaining({ type: 'function' })])
    })
    await expect(f.sdk.decide(context(bytes - 1), AbortSignal.timeout(5000))).rejects.toMatchObject(
      {
        code: 'AGENT_CONTEXT_TOO_LARGE',
        phase: 'model-request-bytes'
      }
    )
    expect(f.bodies).toHaveLength(1)
    await expect(f.sdk.decide(context(bytes), AbortSignal.timeout(5000))).resolves.toMatchObject({
      kind: 'execute'
    })
    expect(f.bodies).toEqual([wire, wire])
  })

  it('counts the actual official GLM rewrite in the production factory, not a pre-rewrite approximation', async () => {
    const diagnostics: DiagnosticsEventInput[] = []
    setGatewayEventSink({
      emit: (event) => {
        if (event) diagnostics.push(event)
      }
    })
    const vendor = 'https://open.bigmodel.cn/api/paas/v4'
    const seen: Array<{ url: string; bytes: string; redirect?: RequestRedirect }> = []
    const syntheticNetwork: typeof fetch = async (request, init) => {
      seen.push({ url: String(request), bytes: String(init?.body), redirect: init?.redirect })
      return new Response(fixtureResponse(), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    const catalogModel = {
      connectionId: 'glm-catalog-fixture',
      baseURL: vendor,
      modelId: 'glm-5.3',
      apiKey: 'synthetic-key-not-used-on-network'
    }
    const actual = createCatalogScopedAgentChatTransport(catalogModel, syntheticNetwork)
    const instantiate = (
      transport: ReturnType<typeof createScopedAgentFetchTransport>
    ): AgentSdkModel =>
      new AgentSdkModel(
        transport.model,
        projects,
        { resolveInputs: () => [] },
        {
          traceId: 'trace',
          taskId: sourceScope.taskId
        },
        undefined,
        transport
      )
    const sdk = instantiate(actual)
    await sdk.decide(context(), AbortSignal.timeout(5000))
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ url: vendor + '/chat/completions', redirect: 'manual' })
    expect(JSON.parse(seen[0].bytes)).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'low'
    })
    const boundary = Buffer.byteLength(seen[0].bytes, 'utf8')
    await expect(
      sdk.decide(context(boundary - 1), AbortSignal.timeout(5000))
    ).rejects.toMatchObject({
      code: 'AGENT_CONTEXT_TOO_LARGE',
      phase: 'model-request-bytes'
    })
    expect(seen).toHaveLength(1)
    expect(diagnostics.filter((event) => event.event === 'model.request.failed')).toEqual([
      expect.objectContaining({
        attributes: expect.objectContaining({
          requestBytes: boundary,
          requestLimitBytes: boundary - 1,
          requestBoundaryCode: 'AGENT_CONTEXT_TOO_LARGE'
        }),
        phase: 'model-request-bytes'
      })
    ])
    expect(JSON.stringify(diagnostics)).not.toContain(catalogModel.apiKey)
    expect(JSON.stringify(diagnostics)).not.toContain('需要🎬')
    expect(JSON.stringify(diagnostics)).not.toContain(hidden)
    // Counterfactual: enforcing the same limit before the official rewrite would send
    // the oversized request. This path is test-only and uses the same in-process stub.
    const tooEarly = createScopedAgentFetchTransport(
      (guarded) =>
        createOpenAICompatible({
          name: catalogModel.connectionId,
          baseURL: vendor,
          apiKey: catalogModel.apiKey,
          fetch: guarded
        }).chatModel(catalogModel.modelId),
      createGlmCompatibleFetch(syntheticNetwork)
    )
    await expect(
      instantiate(tooEarly).decide(context(boundary - 1), AbortSignal.timeout(5000))
    ).resolves.toMatchObject({ kind: 'execute' })
    expect(seen).toHaveLength(2)
    expect(seen[1].bytes).toEqual(seen[0].bytes)
    await expect(sdk.decide(context(boundary), AbortSignal.timeout(5000))).resolves.toMatchObject({
      kind: 'execute'
    })
    expect(seen).toHaveLength(3)
    expect(seen[2].bytes).toEqual(seen[0].bytes)
  })

  it('preserves manual no-follow redirect in the catalog transport for old and scoped decisions', async () => {
    const redirected: string[] = []
    const redirectSource: string[] = []
    function listen(server: Server): Promise<number> {
      servers.push(server)
      return new Promise<number>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
      })
    }
    const dest = await listen(
      createServer((req, res) => {
        redirected.push(req.url ?? '')
        res.setHeader('Content-Type', 'text/event-stream')
        res.end(fixtureResponse())
      })
    )
    const origin = await listen(
      createServer((req, res) => {
        redirectSource.push(req.url ?? '')
        res.statusCode = 307
        res.setHeader('Location', 'http://127.0.0.1:' + dest + '/not-authorized')
        res.end('redirect')
      })
    )
    const transport = createCatalogScopedAgentChatTransport({
      connectionId: 'fixture',
      baseURL: 'http://127.0.0.1:' + origin + '/v1',
      modelId: 'fixture'
    })
    const sdk = new AgentSdkModel(
      transport.model,
      projects,
      { resolveInputs: () => [] },
      {
        traceId: 'trace',
        taskId: sourceScope.taskId
      },
      undefined,
      transport
    )
    const legacy = context()
    delete legacy.scopedInput
    await expect(sdk.decide(legacy, AbortSignal.timeout(5000))).rejects.toMatchObject({
      code: 'AGENT_MODEL_FAILED'
    })
    await expect(sdk.decide(context(), AbortSignal.timeout(5000))).rejects.toMatchObject({
      code: 'AGENT_MODEL_FAILED'
    })
    expect(redirectSource).toEqual(['/v1/chat/completions', '/v1/chat/completions'])
    expect(redirected).toEqual([])
  })

  it('isolates request budgets for concurrent model turns', async () => {
    const f = await fixture()
    const answers = await Promise.allSettled([
      f.sdk.decide(context(16), AbortSignal.timeout(5000)),
      f.sdk.decide(context(32768), AbortSignal.timeout(5000))
    ])
    expect(answers[0]).toMatchObject({
      status: 'rejected',
      reason: { code: 'AGENT_CONTEXT_TOO_LARGE', phase: 'model-request-bytes' }
    })
    expect(answers[1]).toMatchObject({ status: 'fulfilled', value: { kind: 'execute' } })
    expect(f.bodies).toHaveLength(1)
  })

  it('never calls an unpaired model in strict mode, preserving legacy behavior when not opted in', async () => {
    const stub = vi.fn(
      async () =>
        new Response(fixtureResponse(), { headers: { 'Content-Type': 'text/event-stream' } })
    )
    const model = createOpenAICompatible({
      name: 'fixture',
      baseURL: 'http://127.0.0.1:1/v1',
      fetch: stub
    }).chatModel('fixture')
    const assets = { resolveInputs: vi.fn(() => []) }
    const sdk = new AgentSdkModel(model, projects, assets, {
      traceId: 'trace',
      taskId: sourceScope.taskId
    })
    await expect(sdk.decide(context(), AbortSignal.timeout(5000))).rejects.toMatchObject({
      code: 'AGENT_SCOPED_TRANSPORT_REQUIRED',
      phase: 'model-request-bytes'
    })
    expect(stub).not.toHaveBeenCalled()
    expect(assets.resolveInputs).not.toHaveBeenCalled()
    const input = context(16)
    delete input.scopedInput
    await expect(sdk.decide(input, AbortSignal.timeout(5000))).resolves.toMatchObject({
      kind: 'execute'
    })
    expect(stub).toHaveBeenCalledTimes(1)
    expect(assets.resolveInputs).toHaveBeenCalledTimes(2)
  })

  it('refuses unsupported body formats and a second send in one scoped decision', async () => {
    let guarded: typeof fetch | undefined
    const finalFetch = vi.fn(async () => new Response('ok'))
    const boundary = createScopedAgentFetchTransport((adapter) => {
      guarded = adapter
      return createOpenAICompatible({
        name: 'fixture',
        baseURL: 'http://127.0.0.1:1/v1',
        fetch: adapter
      }).chatModel('fixture')
    }, finalFetch)
    await expect(
      boundary.withBudget(100, () =>
        guarded!('http://127.0.0.1:1', { body: new Uint8Array([1]), method: 'POST' })
      )
    ).rejects.toMatchObject({ code: 'AGENT_MODEL_BODY_UNMEASURABLE' })
    expect(finalFetch).not.toHaveBeenCalled()
    await expect(
      boundary.withBudget(100, async () => {
        const options = { body: '{}', method: 'POST' }
        await guarded!('http://127.0.0.1:1', options)
        await guarded!('http://127.0.0.1:1', options)
      })
    ).rejects.toMatchObject({ code: 'AGENT_MODEL_REQUEST_REPEATED' })
    expect(finalFetch).toHaveBeenCalledTimes(1)
  })
})
