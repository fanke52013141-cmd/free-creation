// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { FlowGraphSchema } from '../src/shared/agent-flow/flow-graph'
import { nodeCapabilityDescriptors } from '../src/shared/agent-flow/capability-catalog'
import { flowTargetContract } from '../src/shared/agent-flow/video-adapter'
import type { CanvasNode } from '../src/shared/types'
import {
  allowed,
  hidden,
  legacyGraph,
  mount,
  scopedGraph,
  shapeId,
  sink,
  sourceBody
} from './helpers/agent-flow-minimum-input-fixture'

describe('Independent Agent Flow effective-input acceptance', () => {
  it('compatibility: legacy v1 unchanged with original full value and no scoped hash', async () => {
    const f = await mount(legacyGraph())
    const result = await f.submit()
    expect(result.task.state).toBe('completed')
    expect(result.outputs['out-json']).toEqual(sourceBody)
    const delivered = f.observed.find((item) => item.grant.command.targetNodeId === shapeId(sink))!
    expect(delivered.receipt.state).toBe('committed')
    expect(delivered.grant.inputs[0].versions[0].value).toEqual(sourceBody)
    expect(delivered.grant.command).not.toHaveProperty('effectiveInputPlanHash')
    expect(f.requests).toEqual([])
  })

  it('compatibility: v1 human material replaces an over-limit input without a fake source version', async () => {
    const f = await mount(legacyGraph({ selector: 'private', replacement: true }))
    const pending = await f.submit()
    expect(pending.task).toMatchObject({ state: 'waiting', code: 'FLOW_CONTEXT_OVER_BUDGET' })
    expect(f.observed.some((item) => item.grant.command.targetNodeId === shapeId(sink))).toBe(false)
    const returned = await f.advance(pending.task, { contextMaterial: allowed })
    expect(returned.task.state).toBe('completed')
    expect(returned.outputs['out-text']).toEqual({ kind: 'text', text: allowed })
    const delivered = f.observed.find((item) => item.grant.command.targetNodeId === shapeId(sink))!
    expect(delivered.grant.command.contextMaterial?.text).toBe(allowed)
    expect(delivered.grant.command.inputs).toEqual([])
    expect(JSON.stringify(delivered)).not.toContain(hidden)
    expect(f.requests).toEqual([])
  })

  it('compiles scoped input with explicit renderer tool ownership', () => {
    // Invert on the candidate: this assertion is a real feature-admission check, not
    // the older field-leak diagnosis (which is archived and tested separately).
    expect(FlowGraphSchema.safeParse(scopedGraph()).success).toBe(true)
  })
  it('every capability marked schedulable has a registered real command target', () => {
    const descriptors = nodeCapabilityDescriptors()
    const advertised = descriptors.filter((item) => item.agentSchedulable)
    expect(advertised.map((item) => item.capabilityRef.id)).toContain('text-pass')
    const missing = advertised.filter(
      (item) =>
        !item.carrier ||
        !flowTargetContract({
          type: item.carrier.type,
          contractVersion: item.carrier.contractVersion,
          params: { config: item.carrier.config }
        } as CanvasNode)
    )
    expect(missing.map((item) => item.capabilityRef.id)).toEqual([])
    // A missing adapter is not turned into a false "successful operation" by the catalog.
    expect(descriptors.map((item) => item.capabilityRef.id)).toEqual(
      expect.arrayContaining(['timeline', 'asr-subtitle'])
    )
  })
})
