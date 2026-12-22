// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from 'vitest'
import type { Editor } from 'tldraw'
import { listOfficialFlowTemplates } from '@shared/official-flows'
import { planGraphPatch, parseGraphPatchOps } from '@renderer/canvas/graph-patch'
import { buildInsertOps } from '../src/main/agent-access/node-library-ops'
import { registerAllNodeTypes } from './helpers/registerNodes'

beforeAll(registerAllNodeTypes)

describe('all shipped official entries pass actual Agent wire decoding and renderer graph preflight', () => {
  it.each(listOfficialFlowTemplates().map(template => [template.id, template] as const))('%s', (_, entry) => {
    const { ops, skippedEdges } = buildInsertOps(entry, {x:510,y:300}, new Map(), true)
    expect(skippedEdges).toBe(0)
    const wire = parseGraphPatchOps(JSON.parse(JSON.stringify(ops)))
    expect(wire).toMatchObject({ok:true})
    if (!wire.ok) throw new Error(wire.detail)
    const editor = {getCurrentPageShapes:()=>[]} as unknown as Editor
    const plan = planGraphPatch(editor, wire.ops, [])
    if (!plan.ok) throw new Error(JSON.stringify(plan.issue))
    expect(plan.plan.counts).toMatchObject({nodeCreated:entry.nodes.length,edgeCreated:entry.edges.length})
  })
})
