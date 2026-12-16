import { createHash } from 'node:crypto'
import type { FlowAssetValue } from './assets'
import { canonicalFlowJson } from './semantic-revision'
import {
  EffectiveInputScopeSchema,
  EffectiveInputConsumerSchema,
  EffectiveInputFieldPathSchema,
  EffectiveInputProjectionKindSchema,
  EffectiveInputSelectorSchema,
  EffectiveInputSlotSchema,
  EffectiveInputGrantSchema,
  EffectiveInputPlanReceiptSchema,
  type EffectiveInputBudget,
  type EffectiveInputConsumer,
  type EffectiveInputEntryReceipt,
  type EffectiveInputGrant,
  type EffectiveInputIssue,
  type EffectiveInputIssueCode,
  type EffectiveInputPlanReceipt,
  type EffectiveInputScope,
  type EffectiveInputSelector,
  type EffectiveInputSlot
} from './effective-input-contract'

/**
 * Agent Flow scoped input compilation, independent from v1 ContextManifest and the renderer.
 * Callers must supply trusted grants and fixed, accepted delivery facts from the host. A
 * selector, hash, or requested version is not authorization to read an asset.
 */
export * from './effective-input-contract'

export interface EffectiveInputDelivery {
  projectId: string
  runId: string
  sourceStageKey: string
  /** The published graph output port, which can differ from the physical carrier output. */
  sourcePortId: string
  round: number
  deliveryId: string
  ref: EffectiveInputGrant['ref']
  value: FlowAssetValue
}

type Media = Extract<FlowAssetValue, { kind: 'image' | 'audio' | 'video' }>
type ModelMediaReference = Omit<Media, 'mediaPath'>
export type EffectiveInputValue = FlowAssetValue | ModelMediaReference

export interface EffectiveInputEntry extends EffectiveInputEntryReceipt {
  value: EffectiveInputValue
}

export interface EffectiveInputPlan {
  schemaVersion: 2
  scope: EffectiveInputScope
  scopeHash: string
  hash: string
  blocking: boolean
  /** Values are for internal per-consumer delivery, never for general preview, logs or prompts. */
  entries: readonly EffectiveInputEntry[]
  issues: readonly EffectiveInputIssue[]
  budget: EffectiveInputBudget
}

export interface BuildEffectiveInputPlan {
  scope: EffectiveInputScope
  selectors: readonly EffectiveInputSelector[]
  grants: readonly EffectiveInputGrant[]
  deliveries: readonly EffectiveInputDelivery[]
  slots: readonly EffectiveInputSlot[]
  budgetBytes: number
}

const utf8 = new TextEncoder()
const hashJson = (value: unknown): string =>
  `sha256:${createHash('sha256').update(canonicalFlowJson(value)).digest('hex')}`
const consumerKey = (consumer: EffectiveInputConsumer): string => canonicalFlowJson(consumer)
const accessKey = (
  item: Pick<EffectiveInputSelector, 'consumer' | 'sourceStageKey' | 'sourcePortId' | 'path'>
): string => canonicalFlowJson([item.consumer, item.sourceStageKey, item.sourcePortId, item.path])
const selectorKey = (item: EffectiveInputSelector): string =>
  canonicalFlowJson([accessKey(item), item.as ?? 'native'])

export function effectiveInputScopeHash(scope: EffectiveInputScope): string {
  return hashJson([2, EffectiveInputScopeSchema.parse(scope)])
}

function ownValue(value: unknown, key: string): { found: boolean; value?: unknown } {
  if (value === null || typeof value !== 'object') return { found: false }
  const prop = Object.getOwnPropertyDescriptor(value, key)
  return prop?.enumerable && 'value' in prop ? { found: true, value: prop.value } : { found: false }
}

/** Take a value snapshot without running getters or toJSON methods, or relying on inherited keys. */
function copyJson(value: unknown, budget = { nodes: 100000 }, depth = 0): unknown {
  if (--budget.nodes < 0 || depth > 64) throw new Error('VALUE_NOT_SERIALIZABLE')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return Object.is(value, -0) ? 0 : value
  if (Array.isArray(value)) {
    if (value.length > budget.nodes) throw new Error('VALUE_NOT_SERIALIZABLE')
    const values: unknown[] = []
    for (let i = 0; i < value.length; i++) {
      const part = ownValue(value, String(i))
      if (!part.found) throw new Error('VALUE_NOT_SERIALIZABLE')
      values.push(copyJson(part.value, budget, depth + 1))
    }
    return values
  }
  if (
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  ) {
    return Object.fromEntries(
      Object.keys(value).map((key) => {
        const part = ownValue(value, key)
        if (!part.found) throw new Error('VALUE_NOT_SERIALIZABLE')
        return [key, copyJson(part.value, budget, depth + 1)]
      })
    )
  }
  throw new Error('VALUE_NOT_SERIALIZABLE')
}

function isMedia(value: FlowAssetValue): value is Media {
  return value.kind === 'image' || value.kind === 'audio' || value.kind === 'video'
}

function mediaReference(value: Media): ModelMediaReference {
  return {
    kind: value.kind,
    mediaId: value.mediaId,
    mime: value.mime,
    ...(value.contentSha256 !== undefined ? { contentSha256: value.contentSha256 } : {})
  }
}

type Projection =
  | { value: EffectiveInputValue }
  | { code: 'FIELD_MISSING' | 'PROJECTION_TYPE_MISMATCH' | 'VALUE_NOT_SERIALIZABLE' }

type ProjectionSelector = Pick<EffectiveInputSelector, 'path' | 'as' | 'consumer'>

function project(value: FlowAssetValue, selector: ProjectionSelector): Projection {
  const { path, as = 'native', consumer } = selector
  // Paths never expose a filesystem location. Only a whole media binding issued for a tool
  // may retain the internal path that its executor needs.
  const root =
    value.kind === 'json'
      ? value.data
      : isMedia(value)
        ? mediaReference(value)
        : { text: value.text }
  let selected: unknown = root
  for (const segment of path ? path.split('.') : []) {
    const part = ownValue(selected, segment)
    if (!part.found) return { code: 'FIELD_MISSING' }
    selected = part.value
  }
  if (as === 'text') {
    const text =
      !path && (value.kind === 'text' || value.kind === 'markdown') ? value.text : selected
    return typeof text === 'string'
      ? { value: { kind: 'text', text } }
      : { code: 'PROJECTION_TYPE_MISMATCH' }
  }
  if (as === 'native' && (value.kind === 'text' || value.kind === 'markdown')) {
    if (path === '' || path === 'text') return { value: { kind: value.kind, text: value.text } }
    return { code: 'PROJECTION_TYPE_MISMATCH' }
  }
  if (as === 'native' && !path && isMedia(value)) {
    const ref = mediaReference(value)
    return consumer.kind === 'tool'
      ? { value: { ...ref, mediaPath: value.mediaPath } as Media }
      : { value: ref }
  }
  try {
    return { value: { kind: 'json', data: copyJson(selected) } }
  } catch {
    return { code: 'VALUE_NOT_SERIALIZABLE' }
  }
}

/**
 * Rebuild a grant's typed value from its already-authorized immutable source. The
 * ledger must check the saved scope and exact ref before invoking this pure helper,
 * then verify the returned contentHash/bytes against its trusted plan receipt.
 */
export function projectEffectiveInputValue(
  source: FlowAssetValue,
  selector: ProjectionSelector
):
  | Extract<Projection, { code: string }>
  | {
      value: EffectiveInputValue
      contentHash: string
      bytes: number
    } {
  const selected = project(source, {
    path: EffectiveInputFieldPathSchema.parse(selector.path),
    consumer: EffectiveInputConsumerSchema.parse(selector.consumer),
    as: EffectiveInputProjectionKindSchema.optional().parse(selector.as)
  })
  if ('code' in selected) return selected
  return {
    ...selected,
    contentHash: hashJson(selected.value),
    bytes: utf8.encode(JSON.stringify(selected.value)).byteLength
  }
}

function selectorIssue(
  code: EffectiveInputIssueCode,
  selector: EffectiveInputSelector,
  blocking = selector.required
): EffectiveInputIssue {
  return {
    code,
    blocking,
    consumer: selector.consumer,
    sourceStageKey: selector.sourceStageKey,
    sourcePortId: selector.sourcePortId,
    path: selector.path
  }
}

function entryReceipt(entry: EffectiveInputEntry): EffectiveInputEntryReceipt {
  return {
    consumer: entry.consumer,
    sourceStageKey: entry.sourceStageKey,
    sourcePortId: entry.sourcePortId,
    path: entry.path,
    required: entry.required,
    ...(entry.as ? { as: entry.as } : {}),
    ...(entry.purpose !== undefined ? { purpose: entry.purpose } : {}),
    ...(entry.requiredBySlot ? { requiredBySlot: true } : {}),
    deliveryId: entry.deliveryId,
    sourceRound: entry.sourceRound,
    ref: entry.ref,
    contentHash: entry.contentHash,
    bytes: entry.bytes
  }
}

function positiveLimit(bytes: number): number {
  if (!Number.isSafeInteger(bytes) || bytes < 0)
    throw new Error('FLOW_EFFECTIVE_INPUT_BUDGET_INVALID')
  return bytes
}

/** Measures a provider body *already serialized*. Does not guess tokens or count HTTP headers. */
export function measureSerializedEffectiveRequest(
  serializedBody: string,
  limitBytes: number
): { limitBytes: number; usedBytes: number; exceeded: boolean } {
  positiveLimit(limitBytes)
  const usedBytes = utf8.encode(serializedBody).byteLength
  return { limitBytes, usedBytes, exceeded: usedBytes > limitBytes }
}

/**
 * The current verified graph contract owns selection order; do not sort many-input values by
 * node name or let completion order control their position. The frozen grant pins the delivery
 * even when a newer version arrives. All required reads reserve their bytes before optional reads.
 */
export function buildEffectiveInputPlan(input: BuildEffectiveInputPlan): EffectiveInputPlan {
  if (input.selectors.length > 128 || input.slots.length > 128)
    throw new Error('FLOW_EFFECTIVE_INPUT_BINDINGS_EXCEEDED')
  const scope = EffectiveInputScopeSchema.parse(input.scope)
  const scopeHash = effectiveInputScopeHash(scope)
  const limitBytes = positiveLimit(input.budgetBytes)
  const issues: EffectiveInputIssue[] = []
  const candidates: EffectiveInputEntry[] = []
  const slots = new Map<string, EffectiveInputSlot>()
  for (const raw of input.slots) {
    const slot = EffectiveInputSlotSchema.parse(raw)
    const key = consumerKey(slot.consumer)
    if (slots.has(key)) throw new Error('FLOW_EFFECTIVE_INPUT_DUPLICATE_SLOT')
    slots.set(key, slot)
  }
  const grants = new Map<string, Map<string, EffectiveInputGrant>>()
  for (const raw of input.grants) {
    const grant = EffectiveInputGrantSchema.parse(raw)
    if (grant.scopeHash !== scopeHash) continue
    const key = accessKey(grant)
    const matches = grants.get(key) ?? new Map()
    matches.set(canonicalFlowJson(grant), grant)
    grants.set(key, matches)
  }
  const selectors = new Map<string, EffectiveInputSelector>()
  for (const raw of input.selectors) {
    const selector = EffectiveInputSelectorSchema.parse(raw)
    const key = selectorKey(selector)
    const prior = selectors.get(key)
    if (!prior) selectors.set(key, selector)
    else if (selector.required && !prior.required) selectors.set(key, { ...prior, required: true })
  }

  for (const selector of selectors.values()) {
    const slot = slots.get(consumerKey(selector.consumer))
    const authorization = grants.get(accessKey(selector))
    if (!slot) {
      issues.push(selectorIssue('SLOT_UNDECLARED', selector))
      continue
    }
    if (!authorization?.size) {
      issues.push(selectorIssue('SOURCE_NOT_GRANTED', selector))
      continue
    }
    if (authorization.size !== 1) {
      issues.push(selectorIssue('SOURCE_AMBIGUOUS', selector))
      continue
    }
    const grant = authorization.values().next().value!
    const deliveries = input.deliveries.filter(
      (delivery) =>
        delivery.projectId === scope.projectId &&
        delivery.runId === scope.runId &&
        delivery.sourceStageKey === grant.sourceStageKey &&
        delivery.sourcePortId === grant.sourcePortId &&
        delivery.deliveryId === grant.deliveryId &&
        delivery.round === grant.sourceRound &&
        canonicalFlowJson(delivery.ref) === canonicalFlowJson(grant.ref)
    )
    if (deliveries.length !== 1) {
      issues.push(
        selectorIssue(deliveries.length > 1 ? 'SOURCE_AMBIGUOUS' : 'DELIVERY_MISSING', selector)
      )
      continue
    }
    const projected = projectEffectiveInputValue(deliveries[0].value, selector)
    if ('code' in projected) {
      issues.push(selectorIssue(projected.code, selector))
      continue
    }
    if (!slot.kinds.includes(projected.value.kind)) {
      issues.push(selectorIssue('SLOT_TYPE_MISMATCH', selector))
      continue
    }
    candidates.push({
      ...selector,
      deliveryId: grant.deliveryId,
      sourceRound: grant.sourceRound,
      ref: grant.ref,
      ...projected
    })
  }

  // A one-value port with two eligible sources is ambiguous even if one could be dropped
  // under a tighter budget: budget is not allowed to choose the source.
  const bySlot = new Map<string, EffectiveInputEntry[]>()
  for (const entry of candidates) {
    const key = consumerKey(entry.consumer)
    const entries = bySlot.get(key) ?? []
    entries.push(entry)
    bySlot.set(key, entries)
  }
  for (const [key, slot] of slots) {
    const entries = bySlot.get(key) ?? []
    if (slot.cardinality === 'one' && entries.length > 1)
      issues.push({ code: 'SLOT_CARDINALITY', blocking: true, consumer: slot.consumer })
    if (slot.required && entries[0] && !entries.some((entry) => entry.required))
      entries[0].requiredBySlot = true
  }
  const mandatory = (entry: EffectiveInputEntry): boolean =>
    entry.required || !!entry.requiredBySlot
  const requiredBytes = candidates.reduce(
    (sum, entry) => sum + (mandatory(entry) ? entry.bytes : 0),
    0
  )
  const exceeded = requiredBytes > limitBytes
  if (exceeded) issues.push({ code: 'BUDGET_REQUIRED_EXCEEDED', blocking: true })
  let reserved = requiredBytes
  const kept = candidates.filter((entry) => {
    if (mandatory(entry)) return true
    if (reserved + entry.bytes <= limitBytes) {
      reserved += entry.bytes
      return true
    }
    issues.push(selectorIssue('BUDGET_DROPPED', entry, false))
    return false
  })
  for (const [key, slot] of slots) {
    if (slot.required && !kept.some((entry) => consumerKey(entry.consumer) === key))
      issues.push({ code: 'SLOT_REQUIRED', blocking: true, consumer: slot.consumer })
  }
  const blocking = issues.some((issue) => issue.blocking)
  const entries = blocking ? [] : kept
  const budget = { limitBytes, requiredBytes, usedBytes: blocking ? 0 : reserved, exceeded }
  const hash = hashJson({
    schemaVersion: 2,
    scopeHash,
    selectors: [...selectors.values()],
    slots: [...slots.values()],
    entries: entries.map(entryReceipt),
    issues,
    budget
  })
  return { schemaVersion: 2, scope, scopeHash, hash, blocking, entries, issues, budget }
}

/** An executor must not consume a partial plan for a blocked task. */
export function effectiveInputsFor(
  plan: EffectiveInputPlan,
  consumer: EffectiveInputConsumer
): readonly EffectiveInputEntry[] {
  if (plan.blocking) return []
  const key = consumerKey(consumer)
  return plan.entries.filter((entry) => consumerKey(entry.consumer) === key)
}

/** Readback metadata only: no value or model/provider request body. */
export function effectiveInputPlanReceipt(plan: EffectiveInputPlan): EffectiveInputPlanReceipt {
  return EffectiveInputPlanReceiptSchema.parse({
    schemaVersion: plan.schemaVersion,
    scope: plan.scope,
    scopeHash: plan.scopeHash,
    hash: plan.hash,
    blocking: plan.blocking,
    entries: plan.entries.map(entryReceipt),
    issues: plan.issues,
    budget: plan.budget
  })
}
