import { describe, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import { mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import type { CanvasEdge, CanvasNode, PortDecl } from '../src/shared/types'
import type { CompositeManifest } from '../src/shared/composite/manifest'
import { planCompositeUnpack } from '../src/shared/composite/unpack'
import { syncGraphSnapshot } from '../src/shared/graph-snapshot-sync'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { createCompositeRun, finishCompositeRun, getCompositeRun, waitCompositeRun } from '../src/main/store/composite-run.repo'
import { runCompositeOperation } from '../src/main/agent-access/composite-ops'
import {
  createProject,
  openProject,
  projectJsonPath,
  saveProject
} from '../src/main/store/projects.repo'
import {
  getCompositeCapability,
  getCompositeVersion,
  listCompositeCapabilities,
  publishCompositeVersion
} from '../src/main/store/composite.repo'

const state = vi.hoisted(() => ({ root: '', db: null as unknown as Database.Database }))
vi.mock('../src/main/store/db', () => ({
  getDb: () => state.db,
  getDataDir: () => state.root,
  getProjectsDir: () => join(state.root, 'projects')
}))

const ports: PortDecl[] = [
  {
    id: 'in-text',
    dir: 'in',
    name: '文本',
    description: '文本',
    type: 'text',
    required: false,
    cardinality: 'many'
  },
  {
    id: 'out-text',
    dir: 'out',
    name: '文本',
    description: '文本',
    type: 'text',
    required: true,
    cardinality: 'one'
  }
]
function node(id: string, type: CanvasNode['type'] = 'text'): CanvasNode {
  return {
    id,
    type,
    contractVersion: 3,
    title: id,
    x: 50,
    y: 60,
    w: 340,
    h: 300,
    ports,
    params: {},
    content: { kind: 'empty' },
    exec: { status: 'idle' },
    meta: { source: 'input', createdAt: 1 }
  }
}
function edge(
  id: string,
  from: string,
  fromPort: string,
  to: string,
  toPort: string,
  connectOrder?: number
): CanvasEdge {
  return {
    id,
    from: { nodeId: from, portId: fromPort },
    to: { nodeId: to, portId: toPort },
    ...(connectOrder === undefined ? {} : { connectOrder })
  }
}
function manifest(version: string): CompositeManifest {
  return {
    schemaVersion: 1,
    runtimeVersion: 2,
    capabilityId: 'example',
    version,
    name: '示例',
    inputs: [
      {
        id: 'prompt',
        label: '提示词',
        required: false,
        type: 'text',
        cardinality: 'many',
        targets: [
          { nodeId: 'a', portId: 'in-text' },
          { nodeId: 'b', portId: 'in-text' }
        ]
      }
    ],
    outputs: [
      {
        id: 'result',
        label: '结果',
        required: true,
        type: 'text',
        cardinality: 'one',
        source: { nodeId: 'b', portId: 'out-text' }
      }
    ],
    graph: {
      nodes: [
        {
          id: 'a',
          nodeType: 'text',
          contractVersion: 3,
          title: `A ${version}`,
          dx: 0,
          dy: 0,
          w: 340,
          h: 300,
          text: '正文'
        },
        {
          id: 'b',
          nodeType: 'text',
          contractVersion: 3,
          title: `B ${version}`,
          dx: 400,
          dy: 24,
          w: 340,
          h: 300,
          config: '{}'
        }
      ],
      edges: [
        {
          from: { nodeId: 'a', portId: 'out-text' },
          to: { nodeId: 'b', portId: 'in-text' },
          order: 2
        }
      ]
    },
    dependencies: [{ kind: 'node', id: 'text', contractVersion: 3 }]
  }
}
function options() {
  let index = 0
  return {
    nextId: () => `shape:new-${++index}`,
    now: 10,
    resolvePorts: (type: string) =>
      type === 'text' ? { type: 'text' as const, version: 3, ports } : null
  }
}

describe('composite instance unpack plan', () => {
  it('expands two fixed versions and reconnects their shared edge in the same plan', () => {
    const upstream = node('upstream')
    const first = node('first', 'composite')
    const second = node('second', 'composite')
    const downstream = node('downstream')
    const graph = {
      nodes: [upstream, first, second, downstream],
      edges: [
        edge('input', upstream.id, 'out-text', first.id, 'in-prompt', 1),
        edge('between', first.id, 'out-result', second.id, 'in-prompt', 1),
        edge('output', second.id, 'out-result', downstream.id, 'in-text')
      ],
      groups: [{ id: 'group', kind: 'plain' as const, name: '', nodeIds: [first.id] }]
    }
    const plan = planCompositeUnpack(
      graph,
      [
        { node: first, manifest: manifest('1.0') },
        { node: second, manifest: manifest('2.0') }
      ],
      options()
    )
    expect(plan.nodes.map((item) => item.title)).toEqual([
      'upstream',
      'A 1.0',
      'B 1.0',
      'A 2.0',
      'B 2.0',
      'downstream'
    ])
    expect(plan.nodes[1]).toMatchObject({ x: 50, y: 60, content: { kind: 'text', text: '正文' } })
    expect(plan.nodes[2]).toMatchObject({ x: 450, y: 84, params: { config: '{}' } })
    expect(plan.edges).toEqual(
      expect.arrayContaining([
        edge('input', 'upstream', 'out-text', 'shape:new-1', 'in-text', 1),
        edge('between', 'shape:new-2', 'out-text', 'shape:new-4', 'in-text', 1),
        edge('output', 'shape:new-5', 'out-text', 'downstream', 'in-text'),
        edge('shape:new-3', 'shape:new-1', 'out-text', 'shape:new-2', 'in-text', 2)
      ])
    )
    expect(plan.edges).toHaveLength(7)
    expect(plan.groups[0].nodeIds).toEqual(['shape:new-1', 'shape:new-2'])
    expect(graph.groups[0].nodeIds).toEqual(['first'])
    expect(graph.edges[1].from.nodeId).toBe('first')
  })

  it('materializes an unconnected public default once and broadcasts it', () => {
    const instance = node('instance', 'composite')
    const fixed = manifest('1.0')
    fixed.inputs[0].defaultValue = '默认文案'
    const plan = planCompositeUnpack(
      { nodes: [instance], edges: [], groups: [] },
      [{ node: instance, manifest: fixed }],
      options()
    )
    expect(plan.nodes.find((item) => item.title === '提示词')?.content).toEqual({
      kind: 'text',
      text: '默认文案'
    })
    expect(
      plan.edges
        .filter((item) => item.from.nodeId === 'shape:new-4')
        .map((item) => [item.to.nodeId, item.connectOrder])
    ).toEqual([
      ['shape:new-1', 0],
      ['shape:new-2', 0]
    ])
  })

  it('rejects missing port mappings without mutating the graph', () => {
    const source = node('source')
    const instance = node('instance', 'composite')
    const graph = {
      nodes: [source, instance],
      edges: [edge('bad', source.id, 'out-text', instance.id, 'in-old')],
      groups: []
    }
    expect(() =>
      planCompositeUnpack(graph, [{ node: instance, manifest: manifest('1.0') }], options())
    ).toThrow('missing-public-port')
    expect(graph.nodes[1]).toBe(instance)
    expect(graph.edges[0].to.portId).toBe('in-old')
  })
})

describe('multi-project composite removal', () => {
  it('saves and reopens two projects, then removes the library entry', async () => {
    state.root = mkdtempSync(join(tmpdir(), 'canvas-composite-unpack-'))
    state.db = new Database(':memory:')
    try {
      migrateDatabase(state.db)
      for (const version of ['1.0', '2.0']) {
        const fixed = manifest(version)
        fixed.graph.nodes.forEach((item) => {
          item.ports = ports.map(({ description: _description, ...port }) => port)
        })
        await publishCompositeVersion(fixed)
      }
      const createFixture = (id: string, version: string, format: 'ref' | 'wrapped' | 'inline'): void => {
        const project = createProject(id, undefined, id)
        const upstream = node('shape:upstream')
        const instance = node('shape:instance', 'composite')
        const record = getCompositeVersion('example', version)!
        const ref = { capabilityId: record.capabilityId, version, contentHash: record.contentHash }
        instance.params.config = JSON.stringify(
          format === 'inline' ? { manifest: record.manifest } : format === 'wrapped' ? { ref } : ref
        )
        const graph = {
          nodes: [upstream, instance],
          edges: [edge('shape:input', upstream.id, 'out-text', instance.id, 'in-prompt', 1)],
          groups: []
        }
        saveProject({
          id,
          graph,
          expectedGraphVersion: project.graphVersion,
          tldrawSnapshot: syncGraphSnapshot(undefined, graph).snapshot
        })
      }
      createFixture('unpack-first', '1.0', 'ref')
      createFixture('unpack-second', '2.0', 'wrapped')
      createFixture('unpack-inline', '1.0', 'inline')
      const before = openProject('unpack-first')!
      await expect(
        runCompositeOperation(
          'composite.delete',
          {
            capabilityId: 'example',
            unpack: true
          },
          { activeCanvas: { id: before.meta.id, graphVersion: before.meta.graphVersion - 1 } }
        )
      ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' })
      expect(openProject('unpack-second')?.nodes.some((item) => item.type === 'composite')).toBe(
        true
      )
      expect(listCompositeCapabilities().map((item) => item.id)).toContain('example')
      const historical = createCompositeRun({
        id: 'waiting-history',
        projectId: 'unpack-first',
        instanceNodeId: 'shape:instance',
        capabilityId: 'example',
        capabilityVersion: '1.0',
        contentHash: getCompositeVersion('example', '1.0')!.contentHash
      })
      expect(waitCompositeRun({ runId: historical.id, stepKey: 'qa-wait' })).toBe(true)
      await expect(
        runCompositeOperation('composite.delete', { capabilityId: 'example', unpack: true }, {})
      ).rejects.toMatchObject({ code: 'COMPOSITE_UNPACK_FAILED', detail: 'active-instance-run' })
      expect(getCompositeCapability('example')?.archived).toBe(false)
      expect(openProject('unpack-first')?.nodes).toEqual(before.nodes)
      expect(finishCompositeRun({ runId: historical.id, status: 'cancelled' })).toBe(true)
      const blockedWrite = projectJsonPath('unpack-second') + '.tmp'
      mkdirSync(blockedWrite)
      try {
        await expect(
          runCompositeOperation('composite.delete', { capabilityId: 'example', unpack: true }, {})
        ).rejects.toMatchObject({ code: 'COMPOSITE_UNPACK_FAILED' })
        expect(openProject('unpack-first')?.nodes).toEqual(before.nodes)
        expect(openProject('unpack-first')?.meta.graphVersion).toBe(before.meta.graphVersion)
        expect(listCompositeCapabilities().map((item) => item.id)).toContain('example')
      } finally {
        rmdirSync(blockedWrite)
      }

      await expect(
        runCompositeOperation(
          'composite.delete',
          {
            capabilityId: 'example',
            unpack: true
          },
          { activeCanvas: { id: before.meta.id, graphVersion: before.meta.graphVersion } }
        )
      ).resolves.toEqual({ capabilityId: 'example', deleted: true })
      for (const [id, version] of [
        ['unpack-first', '1.0'],
        ['unpack-second', '2.0'],
        ['unpack-inline', '1.0']
      ]) {
        const saved = openProject(id)!
        expect(saved.nodes.map((item) => item.title)).toEqual([
          'shape:upstream',
          `A ${version}`,
          `B ${version}`
        ])
        expect(saved.edges).toHaveLength(3)
        const store = (
          saved.tldrawSnapshot as { store: Record<string, { meta?: { connectOrder?: number } }> }
        ).store
        expect(store['shape:instance']).toBeUndefined()
        for (const item of saved.nodes) expect(store[item.id]).toBeDefined()
        for (const item of saved.edges)
          expect(store[item.id]?.meta?.connectOrder).toBe(item.connectOrder)
      }
      expect(listCompositeCapabilities()).toEqual([])
      expect(getCompositeCapability('example')?.archived).toBe(true)
      expect(getCompositeVersion('example', '1.0')).not.toBeNull()
      expect(getCompositeVersion('example', '2.0')).not.toBeNull()
      expect(getCompositeRun(historical.id)?.run.status).toBe('cancelled')
    } finally {
      state.db.close()
      const root = resolve(state.root)
      if (
        resolve(root, '..') === resolve(tmpdir()) &&
        basename(root).startsWith('canvas-composite-unpack-')
      )
        rmSync(root, { recursive: true, force: true })
    }
  })
})
