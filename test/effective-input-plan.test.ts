import { describe, expect, it } from 'vitest'
import {
  buildEffectiveInputPlan,
  effectiveInputPlanReceipt,
  effectiveInputScopeHash,
  effectiveInputsFor,
  EffectiveInputSelectorSchema,
  measureSerializedEffectiveRequest,
  projectEffectiveInputValue,
  type BuildEffectiveInputPlan,
  type EffectiveInputConsumer,
  type EffectiveInputDelivery,
  type EffectiveInputGrant,
  type EffectiveInputScope,
  type EffectiveInputSelector,
  type EffectiveInputSlot
} from '../src/shared/agent-flow/effective-input-plan'

import {
  EffectiveInputPlanReceiptSchema,
  EffectiveInputSelectorSchema as SharedSelectorSchema
} from '../src/shared/agent-flow/effective-input-contract'
import { AgentFlowAssetRefSchema as SharedAssetRefSchema } from '../src/shared/agent-flow/asset-ref'
import { AgentFlowAssetRefSchema } from '../src/shared/agent-flow/node-contracts'

const scope: EffectiveInputScope = {
  projectId: 'demo',
  runId: 'run-1',
  taskId: 'task-1',
  stageKey: 'specialist',
  round: 1,
  definitionRevision: `sha256:${'a'.repeat(64)}`
}
const model: EffectiveInputConsumer = { kind: 'model' }
const tool: EffectiveInputConsumer = {
  kind: 'tool',
  nodeId: 'shape:processor',
  targetPortId: 'in-value'
}
const human: EffectiveInputConsumer = {
  kind: 'human',
  nodeId: 'shape:human',
  targetPortId: 'in-text'
}
const slot = (
  consumer: EffectiveInputConsumer,
  contract: Partial<Omit<EffectiveInputSlot, 'consumer'>> = {}
): EffectiveInputSlot => ({
  consumer,
  cardinality: 'many',
  kinds: ['json', 'text', 'markdown'],
  required: false,
  ...contract
})
const selector = (
  sourcePortId: string,
  path: string,
  consumer: EffectiveInputConsumer = model,
  options: Partial<EffectiveInputSelector> = {}
): EffectiveInputSelector => ({
  sourceStageKey: 'submitted',
  sourcePortId,
  path,
  consumer,
  required: true,
  ...options
})
const delivery = (
  sourcePortId: string,
  value: EffectiveInputDelivery['value'],
  options: Partial<EffectiveInputDelivery> = {}
): EffectiveInputDelivery => ({
  deliveryId: `delivered:${sourcePortId}`,
  projectId: scope.projectId,
  runId: scope.runId,
  sourceStageKey: 'submitted',
  sourcePortId,
  round: 1,
  // The published carrier's port can be backed by another physical node's asset.
  ref: {
    sourceNodeId: 'shape:physical-output',
    sourcePortId: 'out-value',
    assetId: `asset:${sourcePortId}`,
    versionId: `version:${sourcePortId}`
  },
  value,
  ...options
})
const grant = (s: EffectiveInputSelector, d: EffectiveInputDelivery): EffectiveInputGrant => ({
  scopeHash: effectiveInputScopeHash(scope),
  consumer: s.consumer,
  sourceStageKey: s.sourceStageKey,
  sourcePortId: s.sourcePortId,
  path: s.path,
  deliveryId: d.deliveryId,
  sourceRound: d.round,
  ref: d.ref
})
const build = (params: Partial<BuildEffectiveInputPlan>) =>
  buildEffectiveInputPlan({
    scope,
    selectors: [],
    grants: [],
    deliveries: [],
    slots: [slot(model), slot(tool), slot(human)],
    budgetBytes: 32768,
    ...params
  })

const publicText = delivery('out-text', { kind: 'text', text: 'AUDIT_OK' })
const extra = 'AUDIT_EXCLUDED_SENTINEL ' + 'z'.repeat(5000)
const privateJson = delivery('out-json', {
  kind: 'json',
  data: { text: extra, evidence: 'AUDIT_OK', nested: { keep: [1, 2], skip: extra } }
})
const values = (plan: ReturnType<typeof build>, consumer: EffectiveInputConsumer = model) =>
  effectiveInputsFor(plan, consumer).map((entry) => entry.value)

describe('Scoped effective input plan', () => {
  it('has an explicit port and path; empty path is an explicit whole-value read', () => {
    expect(EffectiveInputSelectorSchema.safeParse(selector('out-text', '')).success).toBe(true)
    const { sourcePortId: _port, path: _path, ...ambiguous } = selector('out-text', '')
    expect(EffectiveInputSelectorSchema.safeParse(ambiguous).success).toBe(false)
    expect(
      EffectiveInputSelectorSchema.safeParse(selector('out-json', 'nested..keep')).success
    ).toBe(false)
  })

  it('selects by exact logical output port even when another port has the same field name', () => {
    const s = selector('out-text', 'text')
    const plan = build({
      selectors: [s],
      grants: [grant(s, publicText)],
      deliveries: [privateJson, publicText]
    })
    expect(plan.blocking).toBe(false)
    expect(values(plan)).toEqual([{ kind: 'text', text: 'AUDIT_OK' }])
    expect(plan.entries.at(0)?.sourcePortId).toBe('out-text')
    expect(plan.entries.at(0)?.ref.sourcePortId).toBe('out-value')
    expect(JSON.stringify(plan)).not.toContain('AUDIT_EXCLUDED_SENTINEL')
  })

  it('applies distinct exact projections to model, tool, and human recipients', () => {
    const s = selector('out-json', 'evidence')
    const t = selector('out-json', 'nested.keep', tool)
    const h = selector('out-json', 'evidence', human, { as: 'text' })
    const selections = [s, t, h]
    const plan = build({
      selectors: selections,
      grants: selections.map((x) => grant(x, privateJson)),
      deliveries: [privateJson]
    })
    expect(values(plan)).toEqual([{ kind: 'json', data: 'AUDIT_OK' }])
    expect(values(plan, tool)).toEqual([{ kind: 'json', data: [1, 2] }])
    expect(values(plan, human)).toEqual([{ kind: 'text', text: 'AUDIT_OK' }])
    expect(
      values(plan, { ...tool, targetPortId: 'another-port' } as EffectiveInputConsumer)
    ).toEqual([])
    expect(JSON.stringify(plan)).not.toContain('AUDIT_EXCLUDED_SENTINEL')
    expect(JSON.stringify(effectiveInputPlanReceipt(plan))).not.toContain('AUDIT_OK')
  })

  it('does not let a selector expand a field grant to whole input, another slot, or another port', () => {
    const approved = selector('out-json', 'evidence')
    for (const wrong of [
      selector('out-json', ''),
      selector('out-json', 'text'),
      selector('out-json', 'evidence', tool),
      selector('out-text', 'evidence')
    ]) {
      const plan = build({
        selectors: [wrong],
        grants: [grant(approved, privateJson)],
        deliveries: [privateJson, publicText]
      })
      expect(plan.blocking).toBe(true)
      expect(plan.issues.map((i) => i.code)).toEqual(['SOURCE_NOT_GRANTED'])
      expect(values(plan, wrong.consumer)).toEqual([])
    }
  })

  it('does not filter material explicitly and independently approved in full', () => {
    const s = selector('out-json', '', tool)
    const plan = build({
      selectors: [s],
      grants: [grant(s, privateJson)],
      deliveries: [privateJson]
    })
    expect(plan.blocking).toBe(false)
    expect(values(plan, tool)).toEqual([privateJson.value])
    expect(values(plan, model)).toEqual([])
  })

  it('requires the fixed run/project/delivery/round and version; does not fall back to the latest', () => {
    const s = selector('out-json', 'evidence')
    const pinned = grant(s, privateJson)
    for (const wrong of [
      { ...privateJson, projectId: 'other-project' },
      { ...privateJson, runId: 'previous-run' },
      { ...privateJson, round: 2 },
      { ...privateJson, deliveryId: 'new-delivery' },
      { ...privateJson, ref: { ...privateJson.ref, versionId: 'latest' } }
    ]) {
      const plan = build({ selectors: [s], grants: [pinned], deliveries: [wrong] })
      expect(plan.blocking).toBe(true)
      expect(plan.issues.map((i) => i.code)).toEqual(['DELIVERY_MISSING'])
    }
    const reusedGrant = build({
      scope: { ...scope, taskId: 'other-task' },
      selectors: [s],
      grants: [pinned],
      deliveries: [privateJson]
    })
    expect(reusedGrant.issues.map((i) => i.code)).toEqual(['SOURCE_NOT_GRANTED'])
    const newer = {
      ...privateJson,
      round: 2,
      deliveryId: 'new',
      value: { kind: 'text' as const, text: 'new' }
    }
    expect(
      values(build({ selectors: [s], grants: [pinned], deliveries: [newer, privateJson] }))
    ).toEqual([{ kind: 'json', data: 'AUDIT_OK' }])
  })

  it('rejects two different version grants matching the same selector', () => {
    const s = selector('out-text', 'text')
    const next = {
      ...publicText,
      round: 2,
      ref: { ...publicText.ref, versionId: 'v2' }
    }
    const plan = build({
      selectors: [s],
      grants: [grant(s, publicText), grant(s, publicText), grant(s, next)],
      deliveries: [publicText, next]
    })
    expect(plan.blocking).toBe(true)
    expect(plan.issues.map((i) => i.code)).toEqual(['SOURCE_AMBIGUOUS'])
    expect(plan.entries).toEqual([])
  })

  it('preserves declaration order and distinct sources even for equal contents', () => {
    const mirror = delivery('out-mirror', publicText.value)
    const a = selector('out-text', 'text', tool)
    const b = selector('out-mirror', 'text', tool)
    const plan = build({
      selectors: [b, a],
      grants: [grant(a, publicText), grant(b, mirror)],
      deliveries: [publicText, mirror]
    })
    expect(plan.entries.map((x) => x.sourcePortId)).toEqual(['out-mirror', 'out-text'])
    expect(values(plan, tool)).toEqual([publicText.value, mirror.value])
    const reordered = build({
      selectors: [a, b],
      grants: [grant(a, publicText), grant(b, mirror)],
      deliveries: [publicText, mirror]
    })
    expect(plan.hash).not.toBe(reordered.hash)
    const narrowerSlot = build({
      selectors: [a, b],
      grants: [grant(a, publicText), grant(b, mirror)],
      deliveries: [publicText, mirror],
      slots: [slot(tool, { cardinality: 'one' })]
    })
    expect(narrowerSlot.issues.map((i) => i.code)).toEqual(['SLOT_CARDINALITY'])
    expect(narrowerSlot.entries).toEqual([])
  })

  it('merges exact duplicates, never downgrading a required read to optional', () => {
    const s = selector('out-text', 'text')
    const shadow = { ...s, required: false }
    const plan = build({
      selectors: [shadow, s, shadow],
      grants: [grant(s, publicText), grant(shadow, publicText)],
      deliveries: [publicText]
    })
    expect(plan.entries).toHaveLength(1)
    expect(plan.entries.at(0)?.required).toBe(true)
    expect(build({ selectors: [shadow, s], grants: [], deliveries: [publicText] }).blocking).toBe(
      true
    )
  })

  it('blocks the whole plan for missing required data, treats optional missing data as absent', () => {
    const a = selector('out-json', 'evidence', tool)
    const b = selector('out-json', 'absent', model)
    const options = {
      grants: [grant(a, privateJson), grant(b, privateJson)],
      deliveries: [privateJson]
    }
    const blocked = build({ ...options, selectors: [a, b] })
    expect(blocked.issues.map((i) => i.code)).toEqual(['FIELD_MISSING'])
    expect(blocked.entries).toEqual([])
    expect(values(blocked, tool)).toEqual([])
    const allowed = build({ ...options, selectors: [a, { ...b, required: false }] })
    expect(allowed.blocking).toBe(false)
    expect(values(allowed, tool)).toEqual([{ kind: 'json', data: 'AUDIT_OK' }])
    expect(allowed.issues.map((i) => i.code)).toEqual(['FIELD_MISSING'])
  })

  it('does not consider no selectors a valid task when a consumer requires material', () => {
    const explicitNoInput = build({ budgetBytes: 0, selectors: [] })
    expect(explicitNoInput.blocking).toBe(false)
    const required = build({ selectors: [], slots: [slot(tool, { required: true })] })
    expect(required.issues.map((i) => i.code)).toEqual(['SLOT_REQUIRED'])
    expect(required.blocking).toBe(true)
  })

  it('preserves JSON type or performs only the explicit checked text projection', () => {
    const a = selector('out-json', 'evidence', tool)
    const allowed = [slot(tool, { kinds: ['text'], cardinality: 'one' })]
    expect(
      build({
        slots: allowed,
        selectors: [a],
        grants: [grant(a, privateJson)],
        deliveries: [privateJson]
      }).issues.map((i) => i.code)
    ).toEqual(['SLOT_TYPE_MISMATCH'])
    expect(
      values(
        build({
          slots: allowed,
          selectors: [{ ...a, as: 'text' }],
          grants: [grant(a, privateJson)],
          deliveries: [privateJson]
        }),
        tool
      )
    ).toEqual([{ kind: 'text', text: 'AUDIT_OK' }])
    const structured = selector('out-json', 'nested.keep', tool, { as: 'text' })
    expect(
      build({
        slots: allowed,
        selectors: [structured],
        grants: [grant(structured, privateJson)],
        deliveries: [privateJson]
      }).issues.map((i) => i.code)
    ).toEqual(['PROJECTION_TYPE_MISMATCH'])
  })

  it('does not expose filesystem media paths in model or human input', () => {
    const video = delivery('out-video', {
      kind: 'video',
      mediaId: 'video-1',
      mediaPath: '/synthetic/private.mp4',
      mime: 'video/mp4'
    })
    const s = selector('out-video', '')
    const t = selector('out-video', '', tool)
    const h = selector('out-video', '', human)
    const selectors = [s, t, h]
    const plan = build({
      selectors,
      grants: selectors.map((x) => grant(x, video)),
      deliveries: [video],
      slots: [
        slot(model, { kinds: ['video'] }),
        slot(tool, { kinds: ['video'] }),
        slot(human, { kinds: ['video'] })
      ]
    })
    const metadata = { kind: 'video', mediaId: 'video-1', mime: 'video/mp4' }
    expect(values(plan, model)).toEqual([metadata])
    expect(values(plan, human)).toEqual([metadata])
    expect(values(plan, tool)).toEqual([video.value])
    const localPath = selector('out-video', 'mediaPath')
    const attempted = build({
      selectors: [localPath],
      grants: [grant(localPath, video)],
      deliveries: [video]
    })
    expect(attempted.issues.map((i) => i.code)).toEqual(['FIELD_MISSING'])
  })

  it('reserves required bytes before optional items, distinguishes material from request body', () => {
    const d = delivery('out-text', { kind: 'text', text: '中文🌱 " \\ newline\n' })
    const n = selector('out-text', 'text')
    const optional = selector('out-json', 'text', model, { required: false })
    const exact = Buffer.byteLength(JSON.stringify(d.value), 'utf8')
    const params = {
      selectors: [optional, n],
      grants: [grant(n, d), grant(optional, privateJson)],
      deliveries: [d, privateJson]
    }
    const plan = build({ ...params, budgetBytes: exact })
    expect(plan.budget).toMatchObject({
      limitBytes: exact,
      usedBytes: exact,
      requiredBytes: exact,
      exceeded: false
    })
    expect(plan.issues.map((i) => i.code)).toEqual(['BUDGET_DROPPED'])
    expect(JSON.stringify(plan)).not.toContain('AUDIT_EXCLUDED_SENTINEL')
    expect(build({ ...params, budgetBytes: exact - 1 })).toMatchObject({
      blocking: true,
      entries: [],
      budget: { exceeded: true, requiredBytes: exact, usedBytes: 0 }
    })
    const wire = JSON.stringify({
      system: '场景',
      tools: [{ name: 'long_schema' }],
      user: JSON.stringify(values(plan))
    })
    const bodyBytes = Buffer.byteLength(wire, 'utf8')
    expect(bodyBytes).toBeGreaterThan(exact)
    expect(measureSerializedEffectiveRequest(wire, bodyBytes)).toEqual({
      limitBytes: bodyBytes,
      usedBytes: bodyBytes,
      exceeded: false
    })
    expect(measureSerializedEffectiveRequest(wire, bodyBytes - 1).exceeded).toBe(true)
  })

  it('reserves the declared required slot even when all its eligible selectors were optional', () => {
    const selected = selector('out-text', 'text', tool, { required: false })
    const irrelevant = selector('out-text', 'text', model, { required: false })
    const plan = build({
      selectors: [irrelevant, selected],
      grants: [grant(irrelevant, publicText), grant(selected, publicText)],
      deliveries: [publicText],
      slots: [slot(model), slot(tool, { required: true })],
      budgetBytes: Buffer.byteLength(JSON.stringify(publicText.value), 'utf8')
    })
    expect(plan.blocking).toBe(false)
    expect(values(plan, model)).toEqual([])
    expect(values(plan, tool)).toEqual([publicText.value])
    expect(plan.issues.map((i) => i.code)).toEqual(['BUDGET_DROPPED'])
  })

  it('can explicitly project an approved whole text output into a text-only slot', () => {
    const s = selector('out-text', '', tool, { as: 'text' })
    const plan = build({
      selectors: [s],
      grants: [grant(s, publicText)],
      deliveries: [publicText],
      slots: [slot(tool, { kinds: ['text'] })]
    })
    expect(plan.blocking).toBe(false)
    expect(values(plan, tool)).toEqual([publicText.value])
  })

  it('rejects accidental non-JSON objects without evaluating getter properties', () => {
    let readCount = 0
    const d = delivery('out-json', {
      kind: 'json',
      data: {
        get evidence() {
          readCount++
          return 'must not be read'
        }
      }
    })
    const s = selector('out-json', 'evidence')
    const plan = build({ selectors: [s], grants: [grant(s, d)], deliveries: [d] })
    expect(plan.blocking).toBe(true)
    expect(readCount).toBe(0)
    const nonJSON = delivery('out-json', { kind: 'json', data: { evidence: Infinity } })
    expect(
      build({
        selectors: [s],
        grants: [grant(s, nonJSON)],
        deliveries: [nonJSON]
      }).issues.map((i) => i.code)
    ).toEqual(['VALUE_NOT_SERIALIZABLE'])
  })

  it('reconstructs the typed value and exact digest from the frozen receipt only after admission', () => {
    const s = selector('out-json', 'nested.keep', tool)
    const plan = build({
      selectors: [s],
      grants: [grant(s, privateJson)],
      deliveries: [privateJson]
    })
    const [entry] = effectiveInputPlanReceipt(plan).entries
    expect(projectEffectiveInputValue(privateJson.value, entry)).toEqual({
      value: values(plan, tool)[0],
      bytes: entry.bytes,
      contentHash: entry.contentHash
    })
    expect(projectEffectiveInputValue({ kind: 'json', data: {} }, entry)).toEqual({
      code: 'FIELD_MISSING'
    })
  })

  it('shares renderer-safe contracts and rejects unexpected material on stored receipts', () => {
    expect(SharedSelectorSchema).toBe(EffectiveInputSelectorSchema)
    expect(SharedAssetRefSchema).toBe(AgentFlowAssetRefSchema)
    const s = selector('out-json', 'evidence')
    const plan = build({
      selectors: [s],
      grants: [grant(s, privateJson)],
      deliveries: [privateJson]
    })
    const receipt = effectiveInputPlanReceipt(plan)
    expect(EffectiveInputPlanReceiptSchema.safeParse(receipt).success).toBe(true)
    expect(
      EffectiveInputPlanReceiptSchema.safeParse({
        ...receipt,
        entries: [{ ...receipt.entries[0], value: 'private material must not be persisted' }]
      }).success
    ).toBe(false)
    expect(
      EffectiveInputPlanReceiptSchema.safeParse({
        ...receipt,
        budget: { ...receipt.budget, usedBytes: 0 }
      }).success
    ).toBe(false)
    const blocked = build({ selectors: [s], grants: [grant(s, privateJson)], budgetBytes: 0 })
    expect(
      EffectiveInputPlanReceiptSchema.safeParse(effectiveInputPlanReceipt(blocked)).success
    ).toBe(true)
  })

  it('keeps plan hashes scoped and versioned without exposing material in historical receipts', () => {
    const s = selector('out-json', 'evidence')
    const d = privateJson
    const plan = build({ selectors: [s], grants: [grant(s, d)], deliveries: [d] })
    const variant = build({
      selectors: [s],
      grants: [grant(s, d)],
      deliveries: [
        delivery('out-json', {
          kind: 'json',
          data: { evidence: 'AUDIT_OK', privateDifferent: 'else' }
        })
      ]
    })
    expect(plan.hash).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(plan.hash).toBe(variant.hash)
    expect(plan.hash).not.toBe(build({ scope: { ...scope, taskId: 'new-task' } }).hash)
    const receipt = effectiveInputPlanReceipt(plan)
    expect(receipt.hash).toBe(plan.hash)
    expect(JSON.stringify(receipt)).not.toContain('AUDIT_OK')
    expect(JSON.stringify(receipt)).not.toContain('AUDIT_EXCLUDED_SENTINEL')
  })
})
