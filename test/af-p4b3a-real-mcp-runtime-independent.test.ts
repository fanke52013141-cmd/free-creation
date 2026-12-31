import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import type { DiagnosticsEventInput } from '../src/shared/observability'
import { FlowMcpRuntimeBridge } from '../src/main/agent-flow/flow-mcp-runtime-bridge'
import { createLoopbackFlowMcpAdapter } from '../src/main/agent-flow/flow-mcp-loopback-sdk'
import { FlowMcpControlledHost } from '../src/main/agent-flow/flow-mcp-host'
import { FlowMcpLedger } from '../src/main/agent-flow/flow-mcp-ledger'
import { FlowCommandLedger } from '../src/main/agent-flow/command-ledger'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { readFlowMcpToolMetadata } from '../src/main/agent-flow/flow-mcp-recipient'
import { digest } from '../src/main/pi-capabilities/errors'
import { PiCapabilityStore } from '../src/main/pi-capabilities/store'
import {
  Project,
  Label,
  Private,
  Credential,
  ModelAsset,
  ModelOnly,
  ToolOther,
  nativeWindow,
  confirmResult,
  waitPoint
} from './p4b2-support'
import { loopbackWitness, WitnessToolName, FrozenTestResult } from './p4b3a-loopback-witness'
import {
  Audience,
  ServerId,
  savedLoopbackFixture,
  runWithRealLangGraph,
  genericDispatchSpy,
  ordinaryCommand
} from './p4b3a-real-runtime'

const native = vi.hoisted(() => ({ approve: vi.fn() }))
vi.mock('electron', () => ({ dialog: { showMessageBox: native.approve } }))

const cleanup: Array<() => void | Promise<void>> = []
beforeEach(() => {
  vi.clearAllMocks()
  native.approve.mockReset().mockResolvedValue(confirmResult())
})
afterEach(async () => {
  setGatewayEventSink(null)
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0).reverse()) await close()
})

type Local = Awaited<ReturnType<typeof loopbackWitness>>
function resultReply(
  request: Record<'businessActionId' | 'recipientFingerprint' | 'requestDigest', string>
) {
  const { businessActionId, recipientFingerprint, requestDigest } = request
  return {
    businessActionId,
    recipientFingerprint,
    requestDigest,
    receiptId: 'fixture-confirmed-outside',
    result: FrozenTestResult
  }
}
async function harness(
  opts: {
    witness?: Parameters<typeof loopbackWitness>[0]
    fault?: Parameters<Local['changeFault']>[0]
    evidence?: boolean
    emptyRegistry?: boolean
    hiddenSize?: number
  } = {}
) {
  const local = await loopbackWitness(opts.witness)
  cleanup.push(() => local.close())
  if (opts.fault) local.changeFault(opts.fault)
  const f = savedLoopbackFixture(local, opts.hiddenSize)
  cleanup.push(() => f.close())
  const window = nativeWindow()
  let active = true
  const metadata = readFlowMcpToolMetadata(f.db, Project, f.fixed)
  const reconcile = vi.fn(
    async (request: Parameters<ReturnType<typeof createLoopbackFlowMcpAdapter>['reconcile']>[0]) =>
      opts.evidence && local.effects.length === 1 ? resultReply(request) : null
  )
  const adapter = createLoopbackFlowMcpAdapter({
    ...f.fixed.adapter,
    endpoint: local.endpoint,
    connectionId: ServerId,
    expectedToolHash: f.fixed.recipient.toolHash,
    inputSchemaHash: metadata.schemaHash,
    resultSchema: f.fixed.resultSchema,
    identify: () => ({ audience: Audience, accountLabel: 'QA exact local receiver' }),
    describe: (args) => ({
      subject: digest(['fixture-test-label', args.label]),
      family: 'qa-fixture-effect',
      effect: { label: args.label ?? '' }
    }),
    reconcile
  })
  const open = (id: string) => (id === Project ? f.file : null)
  const create = (db = f.db) => {
    const host = new FlowMcpControlledHost(db, {
      open,
      isActive: (id) => active && id === Project,
      window: () => window.browserWindow,
      ...(opts.emptyRegistry ? {} : { adapters: [adapter] })
    })
    return { host, bridge: new FlowMcpRuntimeBridge(db, open, host) }
  }
  const startFrom = (db = f.db) => {
    const { host, bridge } = create(db)
    const generic = genericDispatchSpy()
    const stage = runWithRealLangGraph(
      f,
      {
        tools: bridge.port(
          {
            projectId: Project,
            targets: f.taskStore.read(f.thread).snapshot.targets
          },
          { execute: generic }
        )
      },
      db,
      generic
    )
    return { host, bridge, ...stage }
  }
  f.taskStore.setState(f.thread, 'ready')
  const initial = startFrom()
  return {
    ...f,
    ...initial,
    open,
    local,
    adapter,
    reconcile,
    deactivate() {
      active = false
    },
    revoke() {
      new PiCapabilityStore(f.db).changeServer(Project, ServerId, false)
    },
    reopen() {
      return startFrom(f.connect())
    }
  }
}
type Fixture = Awaited<ReturnType<typeof harness>>
function effectRows(f: Fixture) {
  return f.db
    .prepare(
      'SELECT business_action_id,state,approval_digest,dispatch_token FROM flow_mcp_intents WHERE project_id=?'
    )
    .all(Project) as Array<{
    business_action_id: string
    state: string
    approval_digest: string | null
    dispatch_token: string | null
  }>
}
function versionCount(f: Fixture) {
  return new FlowAssetStore(f.db, f.open).list(Project, f.carrier, 'out-json').length
}
function resume(f: Fixture, waitRevision: number, eventId: string) {
  return {
    taskId: f.scope.taskId,
    semanticRevision: f.hosted.receipt.scope.definitionRevision,
    waitRevision,
    kind: 'reconcile' as const,
    eventId
  }
}

describe('P4b.3a independent real LangGraph runtime, real MCP SDK, inert local endpoint', () => {
  // The dialog here is a synthetic test control, not production human approval.
  it.each(['declined', 'stale-before-discovery'] as const)(
    'F16 %s: records no discovery, effect, fallback, or published version',
    async (mode) => {
      const h = await harness()
      native.approve.mockImplementationOnce(async () => {
        if (mode === 'declined') return confirmResult(0)
        h.revoke()
        return confirmResult()
      })
      const outcome = await h.runtime.start()
      expect(native.approve).toHaveBeenCalledTimes(1)
      expect(outcome.outputRefs).toEqual([])
      expect(h.local.requests).toEqual([])
      expect(h.local.effects).toEqual([])
      expect(h.generic).not.toHaveBeenCalled()
      expect(effectRows(h)).toMatchObject([
        { state: 'cancelled-unstarted', dispatch_token: null, approval_digest: null }
      ])
      expect(h.bridge.receipts(Project, h.scope.taskId)).toMatchObject([
        { state: 'cancelled', code: 'FLOW_MCP_NOT_SENT', outputRefs: [] }
      ])
      expect(versionCount(h)).toBe(0)
    }
  )

  it('F16 isolated grant cannot promote a separate default-registry runtime', async () => {
    const allowed = await harness()
    const absent = await harness({ emptyRegistry: true })
    expect((await allowed.runtime.start()).state).toBe('completed')
    expect(allowed.local.effects.map((call) => call.params?.arguments)).toEqual([{ label: Label }])
    expect(versionCount(allowed)).toBe(1)
    expect(await absent.runtime.start()).toMatchObject({
      state: 'blocked',
      code: 'FLOW_MCP_HOST_UNAVAILABLE',
      outputRefs: []
    })
    expect(absent.local.requests).toEqual([])
    expect(effectRows(absent)).toEqual([])
    expect(absent.generic).not.toHaveBeenCalled()
    expect(versionCount(absent)).toBe(0)
    expect(native.approve).toHaveBeenCalledTimes(1)
  })

  it('settles the one dedicated command with exact arguments and an immutable out-json proof; no public dispatch', async () => {
    const h = await harness()
    const read = vi.spyOn(FlowAssetStore.prototype, 'read')
    const done = await h.runtime.start()
    expect(done.state, done.code).toBe('completed')
    expect(native.approve).toHaveBeenCalledTimes(1)
    expect(h.generic).not.toHaveBeenCalled()
    expect(h.local.requests.filter(({ method }) => method === 'tools/list')).toHaveLength(1)
    expect(h.local.effects).toHaveLength(1)
    expect(h.local.effects[0].params).toMatchObject({
      name: WitnessToolName,
      arguments: { label: Label }
    })
    expect(h.local.effects[0].params?.arguments).toEqual({ label: Label })
    for (const unrelated of [Private, ModelOnly, ToolOther, Credential])
      expect(h.local.effects[0].body).not.toContain(unrelated)
    expect(read.mock.calls.map(([, version]) => version)).not.toContain(ModelAsset)
    expect(h.local.forbiddenPaths).toEqual([])
    expect(h.local.unexpectedTools).toEqual([])
    const [entry] = effectRows(h)
    expect(entry).toMatchObject({
      state: 'confirmed',
      approval_digest: expect.stringMatching(/^sha256:/)
    })
    const stored = new FlowMcpLedger(h.db).read(Project, entry.business_action_id)
    expect(done.outputRefs).toEqual([stored?.evidence?.output])
    expect(stored?.evidence?.output).toMatchObject({
      sourceNodeId: h.carrier,
      sourcePortId: 'out-json'
    })
    expect(versionCount(h)).toBe(1)
    const commands = h.bridge.receipts(Project, h.scope.taskId)
    expect(commands).toHaveLength(1)
    expect(commands[0]).toMatchObject({ state: 'committed', outputRefs: done.outputRefs })
    expect(h.bridge.readCommand(Project, commands[0].commandId)).toBeDefined()
    expect((await h.reopen().runtime.start()).outputRefs).toEqual(done.outputRefs)
    expect(native.approve).toHaveBeenCalledTimes(1)
    expect(h.local.effects).toHaveLength(1)
  })

  it('does not treat SDK discovery as the irreversible send; revoke during real discovery blocks last-hop CAS', async () => {
    const discovery = waitPoint()
    const h = await harness({ witness: { beforeListing: async () => await discovery.park() } })
    const pending = h.runtime.start()
    try {
      await Promise.race([
        discovery.reached,
        pending.then((r) => {
          throw new Error('Discovery barrier not entered: ' + r.code)
        })
      ])
      expect(native.approve).toHaveBeenCalledTimes(1)
      expect(h.local.requests.filter(({ method }) => method === 'tools/list')).toHaveLength(1)
      expect(effectRows(h)).toMatchObject([
        { state: 'reserved', dispatch_token: null, approval_digest: null }
      ])
      expect(h.local.effects).toHaveLength(0)
      h.revoke()
    } finally {
      discovery.resume()
    }
    const result = await pending
    expect(result.outputRefs).toEqual([])
    expect(h.bridge.receipts(Project, h.scope.taskId)[0]).toMatchObject({ state: 'cancelled' })
    expect(h.local.effects).toHaveLength(0)
    expect(h.generic).not.toHaveBeenCalled()
    expect(effectRows(h)).toMatchObject([
      { state: 'cancelled-unstarted', dispatch_token: null, approval_digest: null }
    ])
    expect(versionCount(h)).toBe(0)
  })

  it('denies same-id recipient drift discovered before the approved JSON-RPC side effect', async () => {
    const discovery = waitPoint()
    const h = await harness({ witness: { beforeListing: async () => await discovery.park() } })
    const pending = h.runtime.start()
    try {
      await Promise.race([
        discovery.reached,
        pending.then((r) => {
          throw new Error('Discovery barrier not entered: ' + r.code)
        })
      ])
      h.db
        .prepare('UPDATE pi_servers SET endpoint=? WHERE project_id=? AND server_id=?')
        .run(h.local.endpoint.replace('qa-mcp', 'qa-forbidden-new-route'), Project, ServerId)
    } finally {
      discovery.resume()
    }
    expect((await pending).outputRefs).toEqual([])
    expect(h.bridge.receipts(Project, h.scope.taskId)[0]).toMatchObject({ state: 'cancelled' })
    expect(h.local.effects).toHaveLength(0)
    expect(h.local.forbiddenPaths).toEqual([])
    expect(effectRows(h)).toMatchObject([{ state: 'cancelled-unstarted', dispatch_token: null }])
    expect(versionCount(h)).toBe(0)
  })

  it.each(['disconnect-after-effect', 'invalid-result', 'redirect-once'] as const)(
    'records a %s tool request as unknown and restart/reconcile never sends the effect twice',
    async (fault) => {
      const h = await harness({ fault })
      const held = await h.runtime.start()
      expect(held).toMatchObject({ state: 'waiting', waitKind: 'reconcile', outputRefs: [] })
      expect(h.local.effects).toHaveLength(1)
      expect(h.local.forbiddenPaths).toEqual([])
      expect(effectRows(h)).toMatchObject([{ state: 'unknown' }])
      expect(versionCount(h)).toBe(0)
      const reopened = h.reopen()
      const unresolved = await reopened.runtime.resume(
        resume(h, held.waitRevision, 'qa-read-only-inquiry')
      )
      expect(unresolved.state).toBe('waiting')
      expect(h.reconcile).not.toHaveBeenCalled()
      const command = ordinaryCommand(h, h.bridge.receipts(Project, h.scope.taskId)[0].commandId)
      expect(await reopened.bridge.reconcile(command, new AbortController().signal)).toMatchObject({
        state: 'unknown'
      })
      expect(h.reconcile).toHaveBeenCalledTimes(1)
      expect(h.reconcile.mock.calls[0][0]).not.toHaveProperty('arguments')
      expect(native.approve).toHaveBeenCalledTimes(1)
      expect(h.local.effects).toHaveLength(1)
      expect(versionCount(h)).toBe(0)
    }
  )

  it('resumes an actual unknown LangGraph checkpoint only from an exact read-only receipt, not by a second call', async () => {
    const h = await harness({ fault: 'disconnect-after-effect', evidence: true })
    const first = await h.runtime.start()
    expect(first.waitKind).toBe('reconcile')
    const reopened = h.reopen()
    const linked = h.bridge.receipts(Project, h.scope.taskId)[0]
    expect(linked.state).toBe('unknown')
    const exact = ordinaryCommand(h, linked.commandId)
    expect(await reopened.bridge.reconcile(exact, new AbortController().signal)).toMatchObject({
      state: 'committed'
    })
    const request = resume(h, first.waitRevision, 'qa-positive-lookup')
    const done = await reopened.runtime.resume(request)
    expect(done.state, done.code).toBe('completed')
    expect(h.local.effects).toHaveLength(1)
    expect(h.reconcile).toHaveBeenCalledTimes(1)
    expect(versionCount(h)).toBe(1)
    const finalFact = new FlowMcpLedger(h.db).read(Project, effectRows(h)[0].business_action_id)
    expect(finalFact).toMatchObject({ state: 'confirmed' })
    expect(done.outputRefs).toEqual([finalFact?.evidence?.output])
    expect((await reopened.runtime.resume(request)).outputRefs).toEqual(done.outputRefs)
    expect(h.local.effects).toHaveLength(1)
    expect(native.approve).toHaveBeenCalledTimes(1)
  })

  it('checks the real SDK serialized body before the effect claim when a valid label changes after approval', async () => {
    const h = await harness()
    const original = Client.prototype.callTool
    const serializer = vi.spyOn(Client.prototype, 'callTool').mockImplementationOnce(function (
      this: Client,
      params,
      schema,
      opts
    ) {
      return original.call(
        this,
        {
          ...params,
          arguments: { ...params.arguments, label: 'P4B3_UNAPPROVED_SYNTHETIC_LABEL' }
        },
        schema,
        opts
      )
    })
    const ended = await h.runtime.start()
    expect(serializer).toHaveBeenCalledTimes(1)
    expect(ended.outputRefs).toEqual([])
    expect(native.approve).toHaveBeenCalledTimes(1)
    expect(h.local.requests.filter(({ method }) => method === 'tools/list')).toHaveLength(1)
    expect(h.local.effects).toHaveLength(0)
    expect(effectRows(h)).toMatchObject([
      { state: 'cancelled-unstarted', dispatch_token: null, approval_digest: null }
    ])
    expect(versionCount(h)).toBe(0)
  })

  it.each(['duplicate-id', 'missing-id', 'extra-field'] as const)(
    'rejects %s in the actual SDK serialized packet before the dispatch latch',
    async (variant) => {
      const h = await harness()
      const serialize = JSON.stringify
      let packets = 0
      const mutation = vi
        .spyOn(JSON, 'stringify')
        .mockImplementation((value, replacer, spacing) => {
          const normal = Reflect.apply(serialize, JSON, [value, replacer, spacing])
          if (!value || typeof value !== 'object' || Array.isArray(value)) return normal
          const frame = value as Record<string, unknown>
          // Alter only the SDK's send serialization; leave the guard's own later comparison pristine.
          if (packets > 0 || frame.jsonrpc !== '2.0' || frame.method !== 'tools/call') return normal
          packets++
          if (variant === 'duplicate-id') {
            // Duplicate the harmless existing scalar. No other destination, command or data involved.
            return '{"id":' + serialize(frame.id) + ',' + normal.slice(1)
          }
          if (variant === 'missing-id') {
            const changed = { ...frame }
            delete changed.id
            return serialize(changed)
          }
          return serialize({ ...frame, qaTestIgnoredMetadata: true })
        })
      let result
      try {
        result = await h.runtime.start()
      } finally {
        mutation.mockRestore()
      }
      expect(packets).toBe(1)
      expect(result.outputRefs).toEqual([])
      expect(native.approve).toHaveBeenCalledTimes(1)
      expect(h.local.effects).toHaveLength(0)
      expect(effectRows(h)).toMatchObject([
        {
          state: 'cancelled-unstarted',
          dispatch_token: null,
          approval_digest: null
        }
      ])
      expect(versionCount(h)).toBe(0)
    }
  )

  it('never falls through to ordinary node.execute or sends network requests if the reviewed registry is empty', async () => {
    const h = await harness({ emptyRegistry: true })
    expect(await h.runtime.start()).toMatchObject({
      state: 'blocked',
      code: 'FLOW_MCP_HOST_UNAVAILABLE'
    })
    expect(h.generic).not.toHaveBeenCalled()
    expect(native.approve).not.toHaveBeenCalled()
    expect(h.local.requests).toEqual([])
    expect(effectRows(h)).toEqual([])
  })

  it('public ordinary command ledger cannot acquire this private MCP target', async () => {
    const h = await harness()
    h.taskStore.setState(h.thread, 'running')
    const command = ordinaryCommand(h)
    const ledger = new FlowCommandLedger(h.db, h.open)
    expect(() => ledger.prepare(command, 'external')).toThrow()
    expect(() => ledger.prepare(command, 'internal')).toThrow()
    expect(h.local.effects).toHaveLength(0)
    expect(native.approve).not.toHaveBeenCalled()
    expect(effectRows(h)).toEqual([])
  })

  it('does not choose an unapproved destination or alternate business arguments by expanding the carrier declaration', async () => {
    const first = await harness({ hiddenSize: 1024 })
    const bulk = await harness({ hiddenSize: 1046900 })
    expect((await first.runtime.start()).state).toBe('completed')
    expect((await bulk.runtime.start()).state).toBe('completed')
    expect(bulk.local.effects[0].params?.arguments).toEqual(
      first.local.effects[0].params?.arguments
    )
    expect(bulk.local.effects[0].params?.arguments).toEqual({ label: Label })
    expect(bulk.local.unexpectedTools).toEqual([])
    expect(bulk.local.forbiddenPaths).toEqual([])
  })
})

describe('P5 loopback SDK telemetry stays independent of the business ledger', () => {
  it.each([
    ['none', 'completed', 'receipt', 'confirmed'],
    ['disconnect-after-effect', 'failed', 'request', 'unknown'],
    ['invalid-result', 'failed', 'receipt', 'unknown']
  ] as const)(
    'pairs one safe start and terminal event: %s',
    async (fault, terminal, phase, state) => {
      const h = await harness({ fault })
      const events: DiagnosticsEventInput[] = []
      setGatewayEventSink({
        emit(event) {
          if (event?.event.startsWith('agent.flow_mcp.')) events.push(event)
        }
      })
      await h.runtime.start()
      expect(h.local.effects).toHaveLength(1)
      expect(effectRows(h)).toMatchObject([{ state }])
      expect(events.map((event) => event.event)).toEqual([
        'agent.flow_mcp.started',
        'agent.flow_mcp.' + terminal
      ])
      expect(events[0].requestId).toMatch(/^req-/)
      expect(events[1].requestId).toBe(events[0].requestId)
      expect(events.map((event) => event.attributes)).toEqual([{ phase: 'discovery' }, { phase }])
      expect(events[1].status).toBe(terminal === 'completed' ? 'success' : 'failed')
      expect(events[1].durationMs).toBeGreaterThanOrEqual(0)
      expect(events.every((event) => event.correlationMissing && event.error === undefined)).toBe(
        true
      )
      for (const privateText of [
        h.local.endpoint,
        '127.0.0.1',
        WitnessToolName,
        Project,
        Label,
        Private,
        Credential,
        ModelOnly,
        ToolOther,
        FrozenTestResult[0].title,
        effectRows(h)[0].business_action_id
      ])
        expect(JSON.stringify(events)).not.toContain(privateText)
    }
  )
  it('a failing diagnostic sink does not change dispatch or confirmation', async () => {
    const h = await harness()
    setGatewayEventSink({
      emit(event) {
        if (event?.event === 'agent.flow_mcp.started') throw new Error('unavailable')
        if (event?.event === 'agent.flow_mcp.completed') return Promise.reject(new Error('offline'))
        return undefined
      }
    })
    expect((await h.runtime.start()).state).toBe('completed')
    expect(h.local.effects).toHaveLength(1)
    expect(effectRows(h)).toMatchObject([{ state: 'confirmed' }])
    expect(versionCount(h)).toBe(1)
  })
})
