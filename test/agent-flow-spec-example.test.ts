import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { describe, expect, it, vi } from 'vitest'
import { FlowBuilderHost } from '../src/main/agent-flow/builder-host'
import { FlowDefinitionStore } from '../src/main/agent-flow/definition-store'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { buildCapabilityCatalog } from '../src/shared/agent-flow/capability-catalog'
import { projectEffectiveInputValue } from '../src/shared/agent-flow/effective-input-plan'
import { FlowGraphSchema, validateFlowGraph } from '../src/shared/agent-flow/flow-graph'
import { canvasNodeId, compileFlowGraph } from '../src/shared/agent-flow/flow-graph-compiler'
import { AgentNodeConfigSchema } from '../src/shared/agent-flow/node-contracts'
import { flowBusinessGraph } from '../src/shared/agent-flow/scoped-graph-contract'
import type { ProjectFile } from '../src/shared/types'

// No published composite is needed; never access the user's global catalog.
vi.mock('../src/main/store/composite.repo', () => ({ listAllCompositeVersions: () => [] }))

function example() {
  const url = new URL(
    '../docs/canvas-agent-flow/examples/scoped-human-handoff.json',
    import.meta.url
  )
  return FlowGraphSchema.parse(JSON.parse(readFileSync(url, 'utf8')))
}

// The public example is a FlowGraph, not a project package or an authorization to start a model.
describe('Agent Flow spec: scoped human handoff example', () => {
  it('imports, publishes and rereads the same definition; the private carrier is not a business step', async () => {
    const graph = example()
    expect(validateFlowGraph(graph)).toEqual({ ok: true })
    const db = new Database(':memory:')
    try {
      migrateDatabase(db)
      const projectId = 'example'
      db.prepare('INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,0,0)').run(
        projectId,
        'spec'
      )
      const project: ProjectFile = {
        version: 1,
        meta: { id: projectId, name: 'spec', graphVersion: 1, createdAt: 0, updatedAt: 0 },
        nodes: [],
        edges: [],
        tldrawSnapshot: { store: {} }
      }
      const open = (id: string) => (id === projectId ? project : null)
      const definitions = new FlowDefinitionStore(db, open, () => buildCapabilityCatalog())
      const input = { projectId, definitionId: graph.graphId, name: graph.name, graph }
      const published = definitions.publishGraph(input)
      const recovered = definitions.getGraph(projectId, input.definitionId, published.version)!
      expect(recovered).toEqual(published)
      expect(recovered.graph).toEqual(graph)
      const compiled = compileFlowGraph(recovered.graph)
      expect(compiled.runtimeErrors).toEqual([])
      expect(compiled.runnable).toBe(true)
      const model = vi.fn(async () => {
        throw new Error('A graph preview must not call a model')
      })
      const host = new FlowBuilderHost(db, open, (id) => id === projectId, model)
      const proposal = { projectId, graph: recovered.graph, requestId: 'spec-preview' }
      const preview = await host.proposeGraph(proposal)
      expect(preview.state).toBe('preview')
      expect(preview.edges).toEqual(compiled.edges)
      expect((await host.proposeGraph(proposal)).buildId).toBe(preview.buildId)
      expect(model).not.toHaveBeenCalled()
      expect(project.nodes).toEqual([])
      const config = compiled.nodes.find((n) => n.id === compiled.coordinatorNodeId)!.config
      const mapped = AgentNodeConfigSchema.parse(JSON.parse(config)).graph!
      expect(mapped.budgets.timePolicy).toBe('active-only-v1')
      expect(flowBusinessGraph(mapped).nodes.map((n) => [n.nodeId, n.humanRole])).toEqual([
        [canvasNodeId('brief'), 'author'],
        [canvasNodeId('editor'), 'editor'],
        [canvasNodeId('handoff'), 'publisher']
      ])
      expect(mapped.nodes.find((n) => n.nodeId === canvasNodeId('pass'))!.toolOf).toBe(
        canvasNodeId('editor')
      )
      expect(
        mapped.nodes.find((n) => n.nodeId === canvasNodeId('editor'))!.professional?.approval
      ).toBe('human')
    } finally {
      db.close()
    }
  })

  it('selects only proposal for both consumers; absent or wrong-typed fields are not whole-card fallbacks', () => {
    const editor = example().nodes.find((node) => node.nodeId === 'editor')!
    const selectors = editor.scopedInputs!.selectors
    expect(selectors.map((s) => s.consumer.kind)).toEqual(['model', 'tool'])
    for (const selector of selectors) {
      expect(selector.required).toBe(true)
      const proposal = '鹈鹕给水豚贴标签'
      const privateNote = 'unselected-field'
      const projection = (data: Record<string, unknown>) =>
        projectEffectiveInputValue({ kind: 'json', data }, selector)
      expect(projection({ proposal, privateNote })).toMatchObject({
        value: { kind: 'text', text: proposal }
      })
      expect(projection({ privateNote })).toEqual({ code: 'FIELD_MISSING' })
      expect(projection({ proposal: { privateNote } })).toEqual({
        code: 'PROJECTION_TYPE_MISMATCH'
      })
    }
  })
})
