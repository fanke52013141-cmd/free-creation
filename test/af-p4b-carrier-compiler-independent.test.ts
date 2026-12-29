import { describe, expect, it } from 'vitest'
import {
  FLOW_MCP_TOOL_REF,
  FlowMcpCarrierConfigSchema,
  FlowMcpToolSchema
} from '../src/shared/agent-flow/flow-mcp-tool'
import { FlowGraphSchema, validateFlowGraph } from '../src/shared/agent-flow/flow-graph'
import { compileFlowGraph } from '../src/shared/agent-flow/flow-graph-compiler'
import { flowBusinessGraph } from '../src/shared/agent-flow/scoped-graph-contract'
import { FlowDefinitionStore } from '../src/main/agent-flow/definition-store'
import { mountedRecords, Project } from './p4b2-support'
import { buildCapabilityCatalog } from '../src/shared/agent-flow/capability-catalog'

const SOURCE = 'p4b-source'
const EXPERT = 'p4b-expert'
const CARRIER = 'p4b-carrier'
const NOT_A_RECIPIENT = 'no-configured-destination'
const hash = (ch: string) => 'sha256:' + ch.repeat(64)

function declaration() {
  return {
    protocol: 'flow-mcp-tool-v1',
    adapter: { id: 'p4b-inert-adapter', version: '1', contractHash: hash('a') },
    recipient: {
      connectionId: 'p4b-registered-connection',
      toolName: 'p4b_store_note',
      toolHash: hash('b'),
      recipientFingerprint: hash('c')
    },
    inputs: [{ key: 'label', kind: 'string' }],
    resultSchema: { id: 'list.items', version: 1 }
  }
}
const edge = (target: string, port: string) => ({
  kind: 'data',
  from: { nodeId: SOURCE, portId: 'out-json' },
  to: { nodeId: target, portId: port }
})
function fixture() {
  return {
    schemaVersion: 1,
    inputProtocol: 'scoped-v2',
    graphId: 'p4b-independent',
    name: 'Synthetic fixed carrier',
    goal: 'Test declarations without executing a tool',
    entry: SOURCE,
    exits: [EXPERT],
    nodes: [
      {
        nodeId: SOURCE,
        title: 'Received original',
        kind: 'human-task',
        participation: 'human',
        goal: 'Provide a test record',
        completion: 'Record supplied locally',
        humanOutputType: 'json',
        scopedInputs: { selectors: [], budgetBytes: 0 }
      },
      {
        nodeId: EXPERT,
        title: 'Professional reviewer',
        kind: 'agent',
        participation: 'autonomous',
        goal: 'Only use declared values',
        completion: 'Deliver one text version',
        modelDefinitionId: 'p4b-synthetic-local-model',
        allowedNodeIds: [CARRIER],
        professional: {
          profile: 'professional-v1',
          method: { instructions: 'Do not fill in unapproved fields.' },
          outputs: [{ portId: 'out-text', kind: 'text', minCount: 1, maxCount: 1 }]
        },
        scopedInputs: {
          selectors: [
            {
              sourceStageKey: SOURCE,
              sourcePortId: 'out-json',
              path: 'modelBrief',
              consumer: { kind: 'model' },
              required: true,
              as: 'text'
            },
            {
              sourceStageKey: SOURCE,
              sourcePortId: 'out-json',
              path: 'label',
              consumer: { kind: 'tool', nodeId: CARRIER, targetPortId: 'in-label' },
              required: true,
              as: 'json'
            }
          ],
          budgetBytes: 1024,
          requestBudgetBytes: 32768
        }
      },
      {
        nodeId: CARRIER,
        title: 'Inert private carrier',
        kind: 'capability',
        participation: 'autonomous',
        goal: 'Use one fixed field, currently no dispatcher',
        completion: 'Preview only',
        capabilityRef: FLOW_MCP_TOOL_REF,
        toolOf: EXPERT,
        flowMcpTool: declaration()
      }
    ],
    edges: [edge(EXPERT, 'in-json'), edge(CARRIER, 'in-label')]
  }
}
function invalid(raw: unknown) {
  const parsed = FlowGraphSchema.safeParse(raw)
  return !parsed.success || !validateFlowGraph(parsed.data, { requireRuntime: false }).ok
}

describe('P4b independent static tool carrier declaration', () => {
  it('compiles an inert preview with the exact owner and pins, not an executable or public tool', () => {
    const parsed = FlowGraphSchema.parse(fixture())
    const previewAdmission = validateFlowGraph(parsed, { requireRuntime: false })
    expect(
      previewAdmission.ok,
      previewAdmission.ok ? undefined : JSON.stringify(previewAdmission.errors)
    ).toBe(true)
    expect(flowBusinessGraph(parsed).nodes.map(({ nodeId }) => nodeId)).toEqual([SOURCE, EXPERT])
    expect(flowBusinessGraph(parsed).edges).toHaveLength(1)
    const graph = compileFlowGraph(parsed)
    expect(graph.runnable).toBe(false)
    expect(graph.runtimeErrors).toContainEqual(
      expect.objectContaining({
        code: 'FLOW_MCP_HOST_UNAVAILABLE',
        nodeId: CARRIER
      })
    )
    const preview = graph.nodes.find(({ id }) => id === 'shape:' + CARRIER)!
    expect(preview.type).toBe('flow-mcp-tool')
    expect(FlowMcpCarrierConfigSchema.parse(JSON.parse(preview.config))).toEqual({
      schemaVersion: 1,
      ownerNodeId: 'shape:' + EXPERT,
      tool: declaration()
    })
    expect(
      buildCapabilityCatalog().some(({ capabilityRef }) => capabilityRef.id === 'flow-mcp-tool')
    ).toBe(false)
  })
  it('F16 the production definition store refuses to publish the preview-only tool and writes no revision', () => {
    const f = mountedRecords()
    try {
      const definitions = new FlowDefinitionStore(
        f.db,
        (id) => (id === Project ? f.file : null),
        () => buildCapabilityCatalog()
      )
      const id = 'qa-f16-guarded-definition'
      const graph = FlowGraphSchema.parse(fixture())
      expect(compileFlowGraph(graph).runnable).toBe(false)
      expect(() =>
        definitions.publishGraph({ projectId: Project, definitionId: id, name: 'QA', graph })
      ).toThrowError(expect.objectContaining({ code: 'FLOW_MCP_HOST_UNAVAILABLE' }))
      expect(definitions.getGraph(Project, id)).toBeNull()
      expect(f.db.prepare('SELECT COUNT(*) AS n FROM flow_mcp_intents').get()).toEqual({ n: 0 })
    } finally {
      f.close()
    }
  })
  it.each([
    [{ endpoint: NOT_A_RECIPIENT }],
    [{ headers: { Token: 'INERT' } }],
    [{ args: { label: 'not-host-supplied' } }],
    [{ approved: true }],
    [{ intentId: 'new-id-not-from-host' }]
  ])('does not accept model-supplied control data on the declaration: %j', (extra) => {
    expect(FlowMcpToolSchema.safeParse({ ...declaration(), ...extra }).success).toBe(false)
  })
  it('rejects free-form input values, raw recipient fields, duplicate fields and unknown result schemas', () => {
    const method = declaration()
    expect(
      FlowMcpToolSchema.safeParse({
        ...method,
        recipient: { ...method.recipient, endpoint: NOT_A_RECIPIENT }
      }).success
    ).toBe(false)
    expect(
      FlowMcpToolSchema.safeParse({
        ...method,
        inputs: [{ key: 'label', kind: 'string', value: 'bogus' }]
      }).success
    ).toBe(false)
    expect(
      FlowMcpToolSchema.safeParse({
        ...method,
        inputs: [...method.inputs, { key: 'label', kind: 'boolean' }]
      }).success
    ).toBe(false)
    for (const resultSchema of [
      { id: 'json.any', version: 1 },
      { id: 'not-registered', version: 1 },
      { id: 'list.items', version: 2 }
    ])
      expect(FlowMcpToolSchema.safeParse({ ...method, resultSchema }).success).toBe(false)
  })
  it.each([
    'legacy',
    'no-owner',
    'wrong-owner',
    'nonprofessional',
    'business-exit',
    'optional-input',
    'root-input',
    'wrong-input-kind',
    'missing-edge',
    'foreign-field',
    'duplicate-map',
    'raw-params',
    'no-pin',
    'version-change',
    'public-output',
    'whole-tool-observation'
  ] as const)('rejects an out-of-contract graph: %s', (variant) => {
    const raw = fixture()
    const owner = raw.nodes[1]
    const carrier = raw.nodes[2]
    const input = owner.scopedInputs!.selectors[1]
    switch (variant) {
      case 'legacy':
        delete (raw as Partial<typeof raw>).inputProtocol
        break
      case 'no-owner':
        delete carrier.toolOf
        break
      case 'wrong-owner':
        carrier.toolOf = SOURCE
        break
      case 'nonprofessional':
        delete owner.professional
        break
      case 'business-exit':
        raw.exits = [CARRIER]
        break
      case 'optional-input':
        input.required = false
        break
      case 'root-input':
        input.path = ''
        break
      case 'wrong-input-kind':
        input.as = 'text'
        break
      case 'missing-edge':
        raw.edges.pop()
        break
      case 'foreign-field':
        owner.scopedInputs!.selectors.push({
          ...input,
          path: 'private',
          consumer: { ...input.consumer, targetPortId: 'in-private' }
        })
        raw.edges.push(edge(CARRIER, 'in-private'))
        break
      case 'duplicate-map':
        owner.scopedInputs!.selectors.push({ ...input, path: 'other.label' })
        break
      case 'raw-params':
        Object.assign(carrier, { params: { args: { label: 'bad' }, endpoint: NOT_A_RECIPIENT } })
        break
      case 'no-pin':
        delete carrier.flowMcpTool
        break
      case 'version-change':
        Object.assign(carrier, {
          capabilityRef: { kind: 'node', id: 'flow-mcp-tool', version: '2' }
        })
        break
      case 'public-output':
        raw.edges.push({
          kind: 'data',
          from: { nodeId: CARRIER, portId: 'out-json' },
          to: { nodeId: EXPERT, portId: 'in-json' }
        })
        break
      case 'whole-tool-observation':
        Object.assign(owner.scopedInputs!, {
          observations: [
            { toolNodeId: CARRIER, sourcePortId: 'out-json', path: '', required: true, as: 'json' }
          ]
        })
        break
    }
    expect(invalid(raw)).toBe(true)
  })
  it('leaves a legacy scoped local carrier runnable', () => {
    const raw = fixture()
    delete raw.nodes[2].flowMcpTool
    Object.assign(raw.nodes[2], { capabilityRef: { kind: 'node', id: 'text-pass', version: '1' } })
    raw.nodes[1].scopedInputs!.selectors[1].consumer.targetPortId = 'in-value'
    raw.nodes[1].scopedInputs!.selectors[1].as = 'text'
    raw.edges[1].to.portId = 'in-value'
    expect(compileFlowGraph(FlowGraphSchema.parse(raw)).runnable).toBe(true)
  })
})
