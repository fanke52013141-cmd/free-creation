import { createHash } from 'node:crypto'
import { z } from 'zod'
import { GENERATED_NODE_CONTRACTS } from '../../shared/agent-access/generated/node-contracts.generated'
import {
  buildCapabilityCatalog,
  findCapability,
  type CapabilityDescriptor
} from '../../shared/agent-flow/capability-catalog'
import {
  FlowGraphSchema,
  flowNodeCapabilityRef,
  validateFlowGraph,
  type FlowGraph,
  type FlowNode
} from '../../shared/agent-flow/flow-graph'
import { professionalSchemaRegistered } from '../../shared/agent-flow/professional-contract'
import type { StageCondition } from '../../shared/agent-flow/stage-contracts'
import { canonicalFlowJson } from '../../shared/agent-flow/semantic-revision'
import { rekeyMethodGraph } from '../../shared/agent-flow/method-reference-map'

const MAX_BYTES = 1024 * 1024
const RESERVED = ['__proto__', 'prototype', 'constructor']
const hash = (value: unknown): string =>
  'sha256:' + createHash('sha256').update(canonicalFlowJson(value)).digest('hex')
function fail(code: string): never {
  throw Error(code)
}
import { CapabilityPin, PackageSchema, type MethodPackage, type Slot } from '../../shared/agent-flow/method-contracts'
export type {MethodPackage} from '../../shared/agent-flow/method-contracts'
type PackageBody = Omit<MethodPackage, 'contentHash'>

/** Only code-owned contracts are portable in this version. Never auto-promote a
 * project-owned composite, private MCP connector, Pi skill or unknown tool. */
const catalog = buildCapabilityCatalog()
const ports = new Set(
  GENERATED_NODE_CONTRACTS.flatMap((r) => [...r.ports.in, ...r.ports.out].map((p) => p.id)).concat(
    catalog.flatMap((d) => [...d.inputs, ...d.outputs].map((p) => p.portId))
  )
)
const port = (id: string): string => (ports.has(id) ? id : fail('METHOD_PORT_NOT_PORTABLE'))
function descriptor(n: FlowNode): CapabilityDescriptor {
  const ref = flowNodeCapabilityRef(n)
  const d = ref?.kind === 'node' ? findCapability(catalog, ref) : undefined
  return d?.agentSchedulable ? d : fail('METHOD_CAPABILITY_NOT_PORTABLE')
}
function capabilityPin(d: CapabilityDescriptor): z.infer<typeof CapabilityPin> {
  const projectPorts = (list: CapabilityDescriptor['inputs']): CapabilityDescriptor['inputs'] =>
    list.map((p) => ({
      portId: p.portId,
      type: p.type,
      required: p.required,
      cardinality: p.cardinality,
      ...(p.schemaRef ? { schemaRef: { id: p.schemaRef.id, version: p.schemaRef.version } } : {})
    }))
  const { id, version } = d.capabilityRef
  return {
    id,
    version,
    contractHash: hash({
      id,
      version,
      inputs: projectPorts(d.inputs),
      outputs: projectPorts(d.outputs),
      participation: d.participation,
      requiresParams: d.requiresParams ?? false,
      schemaParameter: d.schemaParameter ?? null,
      cost: d.cost,
      network: d.network,
      carrier: d.carrier
        ? { type: d.carrier.type, contractVersion: d.carrier.contractVersion }
        : null
    })
  }
}

/** Limit input before Zod recursion; plain JSON only, no prototype keys. */
export function assertBoundedMethodJson(value: unknown): void {
  let size = 0,
    count = 0
  const walk = (v: unknown, depth: number): void => {
    if (depth > 32 || ++count > 160000) fail('METHOD_PACKAGE_LIMIT')
    if (typeof v === 'string') size += Buffer.byteLength(v) + 2
    else if (v === null || typeof v === 'boolean') size += 5
    else if (typeof v === 'number' && Number.isFinite(v)) size += 24
    else if (Array.isArray(v)) {
      size += v.length + 2
      for (const x of v) walk(x, depth + 1)
    } else if (
      v &&
      typeof v === 'object' &&
      (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
    ) {
      for (const k of Object.keys(v)) {
        const d = Object.getOwnPropertyDescriptor(v, k)
        if (!d || !('value' in d) || RESERVED.includes(k)) fail('METHOD_PACKAGE_INVALID')
        size += Buffer.byteLength(k) + 4
        if (d.value !== undefined) walk(d.value, depth + 1)
      }
    } else fail('METHOD_PACKAGE_INVALID')
    if (size > MAX_BYTES) fail('METHOD_PACKAGE_LIMIT')
  }
  walk(value, 0)
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_BYTES) fail('METHOD_PACKAGE_LIMIT')
}

/** Positive field allowlist. Source identities and free text are not serialized.
 * The portable template contains deterministic slot markers, not runtime grants. */
function project(source: FlowGraph): PackageBody {
  const slots: Slot[] = []
  const bind = (field: string, kind: Slot['kind']): string => {
    const id = 's' + slots.length
    slots.push({ id, field, kind })
    return 'binding_' + id
  }
  const ids = new Map(source.nodes.map((n, i) => [n.nodeId, 'n' + i]))
  const roleIds = new Map((source.roles ?? []).map((r, i) => [r.roleId, 'r' + i]))
  const id = (v: string): string => ids.get(v) ?? fail('METHOD_REFERENCE_UNBOUND')
  const role = (v: string): string => roleIds.get(v) ?? fail('METHOD_ROLE_UNBOUND')
  const endpoint = (v: { nodeId: string; portId: string }): { nodeId: string; portId: string } => ({
    nodeId: id(v.nodeId),
    portId: port(v.portId)
  })
  const path = (v: string, f: string): string => (v === '' ? '' : bind(f, 'field'))
  const conditions = (items: readonly StageCondition[], field: string): StageCondition[] =>
    items.map((c, i) => {
      const f = field + '.' + i
      if (c.kind === 'review-passed') return { kind: c.kind, reviewNodeId: id(c.reviewNodeId) }
      if (c.kind === 'human-decision') return { kind: c.kind, stageKey: id(c.stageKey) }
      if (c.kind === 'output-count')
        return { kind: c.kind, stageKey: id(c.stageKey), op: c.op, count: c.count }
      return {
        kind: c.kind,
        stageKey: id(c.stageKey),
        op: c.op,
        path: path(c.path, f + '.path'),
        ...(c.valueType ? { valueType: c.valueType } : {}),
        ...(c.value !== undefined ? { value: bind(f + '.value', 'condition') } : {})
      }
    })
  const pins = new Map<string, z.infer<typeof CapabilityPin>>()
  const name = bind('name', 'text'),
    goal = bind('goal', 'text')
  const roles = source.roles?.map((r, i) => ({
    roleId: role(r.roleId),
    name: bind('roles.' + i + '.name', 'text'),
    ...(r.description !== undefined
      ? { description: bind('roles.' + i + '.description', 'text') }
      : {})
  }))
  const nodes = source.nodes.map((n, i): FlowNode => {
    const f = 'nodes.' + i
    if (n.carrierNodeId || n.piSkillMethod || n.flowMcpTool)
      fail('METHOD_PRIVATE_CARRIER_REQUIRES_NEW_CONTRACT')
    const dest: FlowNode = {
      nodeId: id(n.nodeId),
      kind: n.kind,
      participation: n.participation,
      title: bind(f + '.title', 'text'),
      goal: bind(f + '.goal', 'text'),
      completion: bind(f + '.completion', 'text')
    }
    if (n.executor) dest.executor = n.executor
    if (n.decider) dest.decider = n.decider
    if (n.humanRole) dest.humanRole = role(n.humanRole)
    if (n.humanOutputType) dest.humanOutputType = n.humanOutputType
    if (n.kind === 'capability') {
      const d = descriptor(n),
        p = capabilityPin(d)
      dest.capabilityRef = { kind: 'node', id: p.id, version: p.version }
      pins.set(p.id + '@' + p.version, p)
      if (n.params !== undefined) {
        const src = n.params,
          config: Record<string, unknown> = {}
        // The supported text recipes pin output schema, numeric budget and operation.
        // Only model/feature selection and private content/field values can be rebound.
        if (d.carrier?.type === 'ai-process') {
          const allowed = [
            'mode',
            'jsonSchema',
            'requestBudgetBytes',
            'maxTokens',
            'temperature',
            'featureKey',
            'expectedModelKey'
          ]
          if (Object.keys(src).some((k) => !allowed.includes(k))) fail('METHOD_PARAMS_NOT_PORTABLE')
          const schema = src.jsonSchema as { id: string; version: number }
          if (src.mode !== 'json' || !schema || !professionalSchemaRegistered(schema))
            fail('METHOD_SCHEMA_NOT_PORTABLE')
          config.mode = 'json'
          config.jsonSchema = { id: schema.id, version: schema.version }
          for (const k of ['requestBudgetBytes', 'maxTokens', 'temperature'])
            if (src[k] !== undefined) {
              if (typeof src[k] !== 'number') fail('METHOD_PARAMS_NOT_PORTABLE')
              config[k] = src[k]
            }
          config.featureKey = bind(f + '.params.featureKey', 'feature')
          config.expectedModelKey = bind(f + '.params.expectedModelKey', 'model')
        } else if (d.carrier?.type === 'processor') {
          if (Object.keys(src).some((k) => !['operation', 'field', 'template'].includes(k)))
            fail('METHOD_PARAMS_NOT_PORTABLE')
          if (src.operation !== undefined) {
            if (!['pass', 'template', 'field'].includes(String(src.operation)))
              fail('METHOD_PARAMS_NOT_PORTABLE')
            config.operation = src.operation
          }
          if (src.field !== undefined) config.field = bind(f + '.params.field', 'field')
          if (src.template !== undefined) config.template = bind(f + '.params.template', 'text')
        } else fail('METHOD_PARAMS_NOT_PORTABLE')
        dest.params = config
      }
    }
    if (n.modelDefinitionId !== undefined)
      dest.modelDefinitionId = bind(f + '.modelDefinitionId', 'model')
    if (n.toolOf) dest.toolOf = id(n.toolOf)
    if (n.allowedNodeIds) dest.allowedNodeIds = n.allowedNodeIds.map(id)
    if (n.tools)
      dest.tools = n.tools.map((t) => {
        if (t.id !== 'node.execute' || t.version !== '1') return fail('METHOD_TOOL_NOT_PORTABLE')
        return { id: 'node.execute', version: '1' }
      })
    if (n.responsibleNodeId) dest.responsibleNodeId = id(n.responsibleNodeId)
    if (n.subjectSources) dest.subjectSources = n.subjectSources.map(endpoint)
    if (n.gatedNodeIds) dest.gatedNodeIds = n.gatedNodeIds.map(id)
    if (n.joinPolicy) dest.joinPolicy = n.joinPolicy
    if (n.decisions)
      dest.decisions = {
        allowed: [...n.decisions.allowed],
        ...(n.decisions.when ? { when: conditions(n.decisions.when, f + '.decisions.when') } : {})
      }
    if (n.loop)
      dest.loop = {
        maxIterations: n.loop.maxIterations,
        ...(n.loop.body ? { body: n.loop.body.map(id) } : {}),
        exitCondition: conditions(n.loop.exitCondition, f + '.loop.exitCondition')
      }
    if (n.review)
      dest.review = {
        criteria: bind(f + '.review.criteria', 'text'),
        rejectPolicy: n.review.rejectPolicy,
        maxReworks: n.review.maxReworks
      }
    if (n.inputs) {
      const selector = (
        s: NonNullable<FlowNode['inputs']>['selectors'][number],
        sf: string
      ): NonNullable<FlowNode['inputs']>['selectors'][number] => ({
        sourceStageKey: id(s.sourceStageKey),
        required: s.required,
        path: path(s.path, sf + '.path'),
        ...(s.purpose !== undefined ? { purpose: bind(sf + '.purpose', 'text') } : {})
      })
      dest.inputs = {
        budgetBytes: n.inputs.budgetBytes,
        ...(n.inputs.overflow ? { overflow: n.inputs.overflow } : {}),
        selectors: n.inputs.selectors.map((s, j) => selector(s, f + '.inputs.selectors.' + j)),
        ...(n.inputs.summarySelector
          ? { summarySelector: selector(n.inputs.summarySelector, f + '.inputs.summarySelector') }
          : {})
      }
    }
    if (n.scopedInputs)
      dest.scopedInputs = {
        budgetBytes: n.scopedInputs.budgetBytes,
        ...(n.scopedInputs.requestBudgetBytes !== undefined
          ? { requestBudgetBytes: n.scopedInputs.requestBudgetBytes }
          : {}),
        selectors: n.scopedInputs.selectors.map((s, j) => {
          const sf = f + '.scopedInputs.selectors.' + j
          return {
            sourceStageKey: id(s.sourceStageKey),
            sourcePortId: port(s.sourcePortId),
            required: s.required,
            path: path(s.path, sf + '.path'),
            ...(s.as ? { as: s.as } : {}),
            ...(s.purpose !== undefined ? { purpose: bind(sf + '.purpose', 'text') } : {}),
            consumer:
              s.consumer.kind === 'model'
                ? { kind: 'model' }
                : {
                    kind: s.consumer.kind,
                    nodeId: id(s.consumer.nodeId),
                    targetPortId: port(s.consumer.targetPortId)
                  }
          }
        }),
        ...(n.scopedInputs.observations
          ? {
              observations: n.scopedInputs.observations.map((s, j) => {
                const sf = f + '.scopedInputs.observations.' + j
                return {
                  toolNodeId: id(s.toolNodeId),
                  sourcePortId: port(s.sourcePortId),
                  path: path(s.path, sf + '.path'),
                  required: s.required,
                  ...(s.as ? { as: s.as } : {}),
                  ...(s.purpose !== undefined ? { purpose: bind(sf + '.purpose', 'text') } : {})
                }
              })
            }
          : {})
      }
    if (n.professional) {
      const p = n.professional
      dest.professional = {
        profile: 'professional-v1',
        ...(p.approval ? { approval: p.approval } : {}),
        outputs: p.outputs.map((o) => {
          if (o.schemaRef && !professionalSchemaRegistered(o.schemaRef))
            fail('METHOD_SCHEMA_NOT_PORTABLE')
          return {
            portId: port(o.portId),
            kind: o.kind,
            minCount: o.minCount,
            maxCount: o.maxCount,
            ...(o.schemaRef
              ? { schemaRef: { id: o.schemaRef.id, version: o.schemaRef.version } }
              : {}),
            ...(o.ruleRefs
              ? { ruleRefs: o.ruleRefs.map((r) => ({ id: r.id, version: r.version })) }
              : {})
          }
        }),
        ...(p.method
          ? {
              method: {
                ...(p.method.instructions !== undefined
                  ? { instructions: bind(f + '.professional.method.instructions', 'text') }
                  : {}),
                // Required private methods become explicit new target pins. Zero is a
                // syntactic marker, never a source or admitted installed digest.
                ...(p.method.skills
                  ? {
                      skills: p.method.skills.map((_s, j) => ({
                        id: bind(f + '.professional.method.skills.' + j, 'method'),
                        version: 'rebind',
                        contentHash: 'sha256:' + '0'.repeat(64),
                        load: 'required-core' as const
                      }))
                    }
                  : {})
              }
            }
          : {})
      }
    }
    return dest
  })
  const template = FlowGraphSchema.parse({
    schemaVersion: 1,
    ...(source.inputProtocol ? { inputProtocol: source.inputProtocol } : {}),
    graphId: 'method-template',
    name,
    goal,
    ...(roles ? { roles } : {}),
    nodes,
    edges: source.edges.map((e, i) => ({
      from: endpoint(e.from),
      to: endpoint(e.to),
      kind: 'data',
      ...(e.condition ? { condition: conditions(e.condition, 'edges.' + i + '.condition') } : {}),
      ...(e.otherwise ? { otherwise: true } : {})
    })),
    entry: id(source.entry),
    exits: source.exits.map(id),
    budgets: source.budgets
  })
  return {
    format: 'method-package-v1',
    schemaVersion: 1,
    template,
    slots,
    capabilities: [...pins.values()]
  }
}

export function exportMethodPackage(raw: unknown): MethodPackage {
  assertBoundedMethodJson(raw)
  const graph = FlowGraphSchema.parse(raw)
  if (!validateFlowGraph(graph, { catalog, requireRuntime: true }).ok)
    fail('METHOD_SOURCE_NOT_RUNNABLE')
  const body = project(graph),
    pkg = PackageSchema.parse({ ...body, contentHash: hash(body) })
  assertBoundedMethodJson(pkg)
  return pkg
}

/** A recomputed arbitrary hash cannot sanitize arbitrary data. Normalize again
 * from explicit field allowlists and compare exact structure, slots and pins. */
export function parseMethodPackage(raw: unknown): MethodPackage {
  assertBoundedMethodJson(raw)
  const parsed = PackageSchema.parse(raw),
    body = project(parsed.template)
  if (canonicalFlowJson(parsed) !== canonicalFlowJson({ ...body, contentHash: hash(body) }))
    fail('METHOD_PACKAGE_INVALID')
  return parsed
}

export type MethodBindingAdmission = (slot: Readonly<Slot>, value: unknown) => boolean
export function bindMethodPackage(
  raw: unknown,
  values: unknown,
  graphId: string,
  admit: MethodBindingAdmission
): FlowGraph {
  const pkg = parseMethodPackage(raw)
  assertBoundedMethodJson(values)
  if (!values || typeof values !== 'object' || Array.isArray(values))
    return fail('METHOD_BINDINGS_REQUIRED')
  const supplied = values as Record<string, unknown>,
    ids = new Set(pkg.slots.map((s) => s.id))
  if (Object.keys(supplied).some((k) => !ids.has(k))) fail('METHOD_UNKNOWN_BINDING')
  const graph = structuredClone(pkg.template)
  for (const s of pkg.slots) {
    if (!Object.hasOwn(supplied, s.id)) fail('METHOD_BINDING_REQUIRED:' + s.id + ':' + s.field)
    const value = supplied[s.id]
    if (!admit(s, value)) fail('METHOD_BINDING_FORBIDDEN:' + s.id)
    if (
      s.kind === 'method' &&
      value &&
      typeof value === 'object' &&
      String((value as { contentHash?: unknown }).contentHash) === 'sha256:' + '0'.repeat(64)
    )
      fail('METHOD_BINDING_INVALID:' + s.id)
    const parts = s.field.split('.')
    let target = graph as unknown as Record<string, unknown>
    for (const key of parts.slice(0, -1)) {
      if (RESERVED.includes(key) || !Object.hasOwn(target, key)) fail('METHOD_SLOT_INVALID')
      target = target[key] as Record<string, unknown>
    }
    const key = parts.at(-1)!
    if (RESERVED.includes(key) || !Object.hasOwn(target, key)) fail('METHOD_SLOT_INVALID')
    target[key] = structuredClone(value)
  }
  const rebound = rekeyMethodGraph(
    FlowGraphSchema.parse(graph),
    graphId,
    graph.nodes.map((_, i) => graphId + '_n' + i)
  )
  const roleMap = new Map((rebound.roles ?? []).map((r, i) => [r.roleId, graphId + '_r' + i]))
  for (const r of rebound.roles ?? []) r.roleId = roleMap.get(r.roleId)!
  for (const n of rebound.nodes)
    if (n.humanRole) n.humanRole = roleMap.get(n.humanRole) ?? fail('METHOD_ROLE_UNBOUND')
  const validated = validateFlowGraph(FlowGraphSchema.parse(rebound), {
    catalog,
    requireRuntime: true
  })
  if (!validated.ok) fail('METHOD_BINDING_GRAPH_INVALID:' + validated.errors[0]?.code)
  return rebound
}
