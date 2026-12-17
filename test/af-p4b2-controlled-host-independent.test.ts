import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import {
  FlowMcpControlledHost,
  type FlowMcpReviewedAdapter
} from '../src/main/agent-flow/flow-mcp-host'
import {
  readFlowMcpToolMetadata,
  flowMcpRecipientFingerprint
} from '../src/main/agent-flow/flow-mcp-recipient'
import { FlowAssetStore } from '../src/main/agent-flow/asset-store'
import { FlowMcpLedger } from '../src/main/agent-flow/flow-mcp-ledger'
import { digest } from '../src/main/pi-capabilities/errors'
import { PiCapabilityStore } from '../src/main/pi-capabilities/store'
import {
  mountedRecords,
  fixedTool,
  nativeWindow,
  waitPoint,
  confirmResult,
  effectRecorder,
  hash,
  Project,
  OtherProject,
  Credential,
  Label,
  ModelOnly,
  ToolOther,
  Private,
  ToolName,
  ModelAsset,
  ToolAsset
} from './p4b2-support'

const staged = vi.hoisted(() => ({ dialog: vi.fn() }))
vi.mock('electron', () => ({ dialog: { showMessageBox: staged.dialog } }))

const ENDPOINT = 'http://127.0.0.1:47757/qa-inert-record-only'
const SERVER = fixedTool.recipient.connectionId
const AUDIENCE = hash('5')
const DESCRIPTION = 'Write one fictional note label to the QA recorder'
const SCHEMA = {
  type: 'object',
  properties: { label: { type: 'string' } },
  required: ['label'],
  additionalProperties: false
} as const
const PIN = digest([
  SERVER,
  ENDPOINT,
  null,
  { name: ToolName, description: DESCRIPTION, inputSchema: SCHEMA }
])
const RESULT = [{ id: 'inert-note-result', title: 'recorded' }]
const close: Array<() => void> = []
function receipt(
  request: {
    businessActionId: string
    requestDigest: string
    recipientFingerprint: string
  },
  result: unknown
) {
  return {
    businessActionId: request.businessActionId,
    requestDigest: request.requestDigest,
    recipientFingerprint: request.recipientFingerprint,
    receiptId: 'qa-inert-receipt',
    result
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  staged.dialog.mockReset().mockResolvedValue(confirmResult())
})
afterEach(() => {
  vi.restoreAllMocks()
  for (const f of close.splice(0)) f()
})

function seed(db: Database.Database) {
  const pi = new PiCapabilityStore(db)
  pi.addServer(Project, {
    serverId: SERVER,
    name: 'QA inert recorder',
    transport: 'http',
    endpoint: ENDPOINT,
    secret: Credential,
    tools: [],
    enabled: false
  })
  pi.changeServer(Project, SERVER, [
    { name: ToolName, description: DESCRIPTION, inputSchema: SCHEMA, contentHash: PIN }
  ])
  pi.changeServer(Project, SERVER, true)
  const candidate = { ...fixedTool, recipient: { ...fixedTool.recipient, toolHash: PIN } }
  const metadata = readFlowMcpToolMetadata(db, Project, candidate)
  return {
    ...candidate,
    recipient: {
      ...candidate.recipient,
      recipientFingerprint: flowMcpRecipientFingerprint(metadata, AUDIENCE)
    }
  }
}

function harness(
  opts: {
    size?: number
    preflight?: FlowMcpReviewedAdapter['preflight']
    loss?: 'missing' | 'invalid'
    readOnly?: 'negative' | 'match' | 'wrong-correlation'
    noAdapter?: boolean
    holdAfterSimulatedSend?: () => Promise<void>
  } = {}
) {
  const data = mountedRecords(opts.size, seed)
  close.push(() => data.close())
  const original = nativeWindow()
  const other = nativeWindow()
  let active: string | undefined = Project
  let current = original.browserWindow
  const receiver = effectRecorder<unknown>()
  const review = vi.fn<FlowMcpReviewedAdapter['reconcile']>(async (request) => {
    if (!opts.readOnly || opts.readOnly === 'negative') return null
    return {
      ...receipt(request, RESULT),
      ...(opts.readOnly === 'wrong-correlation' ? { requestDigest: hash('8') } : {})
    }
  })
  const call = vi.fn<FlowMcpReviewedAdapter['call']>(async (request) => {
    const output = receiver.send(request.toolName, request.arguments, RESULT)
    await opts.holdAfterSimulatedSend?.()
    if (opts.loss === 'missing')
      throw new Error('Synthetic response missing after one inert local operation')
    return receipt(request, opts.loss === 'invalid' ? { notAList: 1 } : output)
  })
  const identify = vi.fn<FlowMcpReviewedAdapter['identify']>(() => ({
    audience: AUDIENCE,
    accountLabel: 'Inert local record account'
  }))
  const adapter: FlowMcpReviewedAdapter = {
    ...data.fixed.adapter,
    transport: 'memory-only',
    inputSchemaHash: digest(['reviewed-tool-input-v1', SCHEMA]),
    resultSchema: data.fixed.resultSchema,
    identify,
    describe(args) {
      return {
        subject: digest(['qa-label-note', args.label]),
        family: 'qa-label-note',
        effect: { label: args.label ?? '' }
      }
    },
    preflight: opts.preflight,
    call,
    reconcile: review
  }
  const create = (db = data.db) =>
    new FlowMcpControlledHost(db, {
      open: (id) => (id === Project ? data.file : null),
      isActive: (id) => id === active,
      window: () => current,
      adapters: opts.noAdapter ? [] : [adapter]
    })
  return {
    ...data,
    call,
    review,
    receiver,
    adapter,
    identify,
    original,
    other,
    host: create(),
    create,
    switchProject() {
      active = OtherProject
    },
    switchWindow() {
      current = other.browserWindow
    },
    disableTool() {
      new PiCapabilityStore(data.db).changeServer(Project, SERVER, false)
    },
    reopen() {
      return create(data.connect())
    }
  }
}

interface LedgerRow {
  business_action_id: string
  state: string
  approval_digest: string | null
}
function rows(f: ReturnType<typeof harness>): LedgerRow[] {
  return f.db
    .prepare(
      'SELECT business_action_id,state,approval_digest FROM flow_mcp_intents WHERE project_id=?'
    )
    .all(Project) as LedgerRow[]
}
function outputCount(f: ReturnType<typeof harness>): number {
  return (
    f.db
      .prepare(
        "SELECT count(*) AS n FROM flow_asset_versions WHERE project_id=? AND node_id=? AND port_id='out-json'"
      )
      .get(Project, f.carrier) as { n: number }
  ).n
}
function countReviewOnly(f: ReturnType<typeof harness>) {
  expect(f.receiver.observed).toHaveLength(0)
  expect(f.call).not.toHaveBeenCalled()
  expect(outputCount(f)).toBe(0)
}
async function settles(operation: Promise<unknown>) {
  return await operation.catch((error: unknown) => error)
}
async function waitForBoundary(promise: Promise<unknown>, point: ReturnType<typeof waitPoint>) {
  await Promise.race([
    point.reached,
    promise.then(
      (result) => {
        const code = (result as { code?: string } | null)?.code
        throw new Error(
          'Expected requested native/transport barrier, instead closed at ' + (code ?? 'success')
        )
      },
      (error: unknown) => {
        throw error
      }
    )
  ])
}

describe('independent P4b.2 controlled carrier native consent and one inert delivery', () => {
  it('only the approved tool gets its exact projection, persists one immutable receipt, and replays without another prompt or tool call', async () => {
    const h = harness()
    const assetRead = vi.spyOn(FlowAssetStore.prototype, 'read')
    const databaseRead = vi.spyOn(h.db, 'prepare')
    const first = await h.host.execute(h.scope)
    const catalogReads = databaseRead.mock.calls
      .map(([sql]) => sql)
      .filter((sql) => /\bFROM pi_servers\b/i.test(sql))
    expect(catalogReads.length).toBeGreaterThan(0)
    expect(catalogReads.every((sql) => !/\bsecret\b|SELECT\s+\*/i.test(sql))).toBe(true)
    expect(Object.isFrozen(h.call.mock.calls[0][0].arguments)).toBe(true)
    expect(rows(h)).toMatchObject([
      { state: 'confirmed', approval_digest: expect.stringMatching(/^sha256:/) }
    ])
    expect(staged.dialog).toHaveBeenCalledTimes(1)
    expect(staged.dialog.mock.calls[0][0]).toBe(h.original.browserWindow)
    const preview = JSON.stringify(staged.dialog.mock.calls[0][1])
    expect(preview).toContain(Label)
    expect(preview).toContain(ToolName)
    expect(preview).toContain(new URL(ENDPOINT).origin)
    for (const value of [ModelOnly, Private, ToolOther, Credential])
      expect(preview).not.toContain(value)
    expect(h.receiver.observed).toEqual([{ tool: ToolName, values: { label: Label } }])
    expect(h.call.mock.calls[0][0]).toMatchObject({
      endpoint: ENDPOINT,
      toolName: ToolName,
      arguments: { label: Label },
      recipientFingerprint: h.fixed.recipient.recipientFingerprint
    })
    expect(assetRead.mock.calls.map(([, version]) => version)).toContain(ToolAsset)
    expect(assetRead.mock.calls.map(([, version]) => version)).not.toContain(ModelAsset)
    const known = new FlowMcpLedger(h.db).read(Project, rows(h)[0].business_action_id)
    expect(known?.evidence?.output.sourceNodeId).toBe(h.carrier)
    expect(outputCount(h)).toBe(1)
    expect(await h.reopen().execute(h.scope)).toEqual(first)
    expect(staged.dialog).toHaveBeenCalledTimes(1)
    expect(h.receiver.observed).toHaveLength(1)
    expect(outputCount(h)).toBe(1)
  })

  it('wire projection is unchanged when unselected material grows by almost 1 MiB', async () => {
    const compact = harness({ size: 1024 })
    const verbose = harness({ size: 1046900 })
    await compact.host.execute(compact.scope)
    await verbose.host.execute(verbose.scope)
    expect(JSON.stringify(compact.receiver.observed)).toBe(
      JSON.stringify(verbose.receiver.observed)
    )
    expect(verbose.receiver.observed).toEqual([{ tool: ToolName, values: { label: Label } }])
  })

  it.each([
    'wrong project',
    'wrong owner',
    'wrong carrier',
    'old wait',
    'old run',
    'caller args',
    'unreviewed target',
    'caller confirmation'
  ] as const)('rejects %s with zero native approval or tool effects', async (variant) => {
    const h = harness()
    const scope = { ...h.scope }
    switch (variant) {
      case 'wrong project':
        scope.projectId = OtherProject
        break
      case 'wrong owner':
        scope.ownerNodeId = h.src
        break
      case 'wrong carrier':
        scope.carrierNodeId = h.otherCarrier
        break
      case 'old wait':
        scope.waitRevision++
        break
      case 'old run':
        scope.runId = 'qa-other-history'
        break
      case 'caller args':
        Object.assign(scope, { arguments: { label: Private } })
        break
      case 'unreviewed target':
        Object.assign(scope, { endpoint: 'http://127.0.0.1:47758/unused' })
        break
      case 'caller confirmation':
        Object.assign(scope, { confirmed: true })
        break
    }
    await expect(h.host.execute(scope)).rejects.toMatchObject({
      code: expect.stringMatching(/^FLOW_/)
    })
    expect(staged.dialog).not.toHaveBeenCalled()
    countReviewOnly(h)
    expect(rows(h)).toHaveLength(0)
  })

  it('does not permit an absent reviewed adapter to become enabled by a declarative tool or a Pi credential', async () => {
    const h = harness({ noAdapter: true })
    await expect(h.host.execute(h.scope)).rejects.toMatchObject({
      code: expect.stringMatching(/^FLOW_/)
    })
    expect(staged.dialog).not.toHaveBeenCalled()
    countReviewOnly(h)
  })

  it('default cancel stops an otherwise valid established intent', async () => {
    const h = harness()
    staged.dialog.mockResolvedValueOnce(confirmResult(0))
    await settles(h.host.execute(h.scope))
    expect(staged.dialog).toHaveBeenCalledTimes(1)
    expect(staged.dialog.mock.calls[0][1]).toMatchObject({ defaultId: 0, cancelId: 0 })
    countReviewOnly(h)
    expect(rows(h).every(({ state }) => state === 'cancelled-unstarted')).toBe(true)
  })

  it.each([
    'window',
    'destroyed window',
    'project',
    'recipient',
    'recipient route',
    'graph'
  ] as const)(
    'does not honor native consent after superseding %s while the modal is visible',
    async (change) => {
      const h = harness()
      const prompt = waitPoint()
      staged.dialog.mockImplementationOnce(async () => {
        await prompt.park()
        return confirmResult()
      })
      const pending = settles(h.host.execute(h.scope))
      try {
        await waitForBoundary(pending, prompt)
        if (change === 'window') h.switchWindow()
        if (change === 'destroyed window') h.original.destroy()
        if (change === 'project') h.switchProject()
        if (change === 'recipient') h.disableTool()
        if (change === 'recipient route') {
          h.db
            .prepare('UPDATE pi_servers SET endpoint=? WHERE project_id=? AND server_id=?')
            .run('http://127.0.0.1:47758/other-inert-receiver', Project, SERVER)
        }
        if (change === 'graph')
          h.cards[h.carrier].props.config = JSON.stringify({ schemaVersion: 1 })
      } finally {
        prompt.resume()
      }
      const outcome = await pending
      expect(outcome).toMatchObject({
        code: {
          window: 'FLOW_MCP_SCOPE_CHANGED',
          'destroyed window': 'FLOW_MCP_SCOPE_CHANGED',
          project: 'FLOW_MCP_PROJECT_INACTIVE',
          recipient: 'FLOW_MCP_RECEIVER_UNAVAILABLE',
          'recipient route': 'FLOW_MCP_RECEIVER_CHANGED',
          graph: 'FLOW_MCP_SCOPE_CHANGED'
        }[change]
      })
      countReviewOnly(h)
      expect(rows(h)).toMatchObject([{ state: 'cancelled-unstarted' }])
    }
  )

  it.each(['revoked tool', 'cancelled signal', 'changed active project'] as const)(
    'revalidates immediately before the outbound boundary on %s',
    async (change) => {
      const preflight = waitPoint()
      const h = harness({
        preflight: async () => {
          await preflight.park()
        }
      })
      const lifecycle = new AbortController()
      const pending = settles(h.host.execute(h.scope, lifecycle.signal))
      try {
        await waitForBoundary(pending, preflight)
        expect(staged.dialog).toHaveBeenCalledTimes(1)
        if (change === 'revoked tool') h.disableTool()
        if (change === 'cancelled signal') lifecycle.abort()
        if (change === 'changed active project') h.switchProject()
      } finally {
        preflight.resume()
      }
      const outcome = await pending
      expect(outcome).toMatchObject({
        code: {
          'revoked tool': 'FLOW_MCP_RECEIVER_UNAVAILABLE',
          'cancelled signal': 'FLOW_MCP_CANCELLED',
          'changed active project': 'FLOW_MCP_PROJECT_INACTIVE'
        }[change]
      })
      countReviewOnly(h)
      expect(rows(h)).toMatchObject([{ state: 'cancelled-unstarted' }])
    }
  )

  it('twenty concurrent starts allow one native-confirmed simulated effect and one formal result', async () => {
    const h = harness()
    const gate = waitPoint()
    staged.dialog.mockImplementation(async () => {
      await gate.park()
      return confirmResult()
    })
    const attempts = Array.from({ length: 20 }, () => settles(h.host.execute(h.scope)))
    try {
      await waitForBoundary(attempts[0], gate)
    } finally {
      gate.resume()
    }
    await Promise.all(attempts)
    expect(staged.dialog).toHaveBeenCalledTimes(1)
    expect(h.receiver.observed).toHaveLength(1)
    expect(outputCount(h)).toBe(1)
    expect(rows(h)).toMatchObject([{ state: 'confirmed' }])
  })
})

describe('independent P4b.2 unknown effects and formal result reconciliation', () => {
  it('does not clear an effect after the admitted fake receiver accepted the request but cancel arrived before receipt', async () => {
    const reply = waitPoint()
    const h = harness({ holdAfterSimulatedSend: () => reply.park() })
    const lifecycle = new AbortController()
    const pending = settles(h.host.execute(h.scope, lifecycle.signal))
    try {
      await waitForBoundary(pending, reply)
      expect(h.receiver.observed).toHaveLength(1)
      expect(rows(h)).toMatchObject([{ state: 'possibly-sent' }])
      lifecycle.abort()
    } finally {
      reply.resume()
    }
    expect(await pending).toMatchObject({ state: 'unknown' })
    expect(rows(h)).toMatchObject([{ state: 'unknown' }])
    expect(outputCount(h)).toBe(0)
    expect(await h.reopen().execute(h.scope)).toMatchObject({ state: 'unknown' })
    expect(h.receiver.observed).toHaveLength(1)
    expect(outputCount(h)).toBe(0)
  })
  it.each(['missing', 'invalid'] as const)(
    'keeps a %s receipt unknown on reopen without a new simulated call',
    async (loss) => {
      const h = harness({ loss })
      await settles(h.host.execute(h.scope))
      expect(h.receiver.observed).toHaveLength(1)
      expect(rows(h)).toMatchObject([{ state: 'unknown' }])
      expect(outputCount(h)).toBe(0)
      await settles(h.reopen().execute(h.scope))
      expect(h.receiver.observed).toHaveLength(1)
      expect(staged.dialog).toHaveBeenCalledTimes(1)
      expect(outputCount(h)).toBe(0)
    }
  )

  it.each(['negative', 'wrong-correlation', 'match'] as const)(
    'only positive same-receipt evidence can settle unknown: %s',
    async (readOnly) => {
      const h = harness({ loss: 'missing', readOnly })
      await settles(h.host.execute(h.scope))
      expect(rows(h)).toMatchObject([{ state: 'unknown' }])
      expect(h.receiver.observed).toHaveLength(1)
      expect(outputCount(h)).toBe(0)
      await settles(h.reopen().reconcile(h.scope))
      expect(h.review).toHaveBeenCalledTimes(1)
      expect(h.review.mock.calls[0][0]).not.toHaveProperty('arguments')
      expect(h.receiver.observed).toHaveLength(1)
      expect(rows(h)).toMatchObject([{ state: readOnly === 'match' ? 'confirmed' : 'unknown' }])
      expect(outputCount(h)).toBe(readOnly === 'match' ? 1 : 0)
      await settles(h.reopen().execute(h.scope))
      expect(h.receiver.observed).toHaveLength(1)
      expect(outputCount(h)).toBe(readOnly === 'match' ? 1 : 0)
    }
  )
})
