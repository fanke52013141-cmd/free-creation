// @vitest-environment jsdom
// Real access dispatch, SQLite/media staging, canvas planner/projection and persisted read-back.
// Only desktop IPC and tldraw's shape storage are replaced; no supplier or generation is invoked.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Editor, TLShape } from 'tldraw'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { planGraphPatch } from '@renderer/canvas/graph-patch'
import { deriveGraph } from '@renderer/canvas/graph'
import { closeDb } from '../src/main/store/db'
import { createProject, openProject, saveProject } from '../src/main/store/projects.repo'
import { LocalAccessService } from '../src/main/agent-access/service'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import type { GraphPatchOp } from '../src/shared/agent-access/graph-ops'

let root = '',
  projectId = '',
  active = '',
  hostCalls = 0
let service: LocalAccessService
let events: unknown[]
const previous = process.env.CANVAS_DATA_DIR
const key = () => `${Date.now()}:${randomUUID()}`
const secret = 'PRIVATE_Placement_Test_文案'
const text = { kind: 'text', text: secret, ref: 'brief', x: -10, y: 16 }

function call(operationId: string, input: unknown, idempotencyKey?: string) {
  return service.dispatch({
    operationId,
    input,
    apiVersion: 1,
    operationVersion: 1,
    requestId: randomUUID(),
    expectedDataStoreId: service.dataStoreId,
    ...(idempotencyKey ? { idempotencyKey } : {})
  })
}

async function stage(name: string, target = projectId) {
  const path = join(root, 'agent-exports', name)
  // Synthetic registered bytes; this test covers placement, not container decoding.
  writeFileSync(path, Buffer.from(name))
  const result = await call('media.import', { projectId: target, filePath: path }, key())
  expect(result.status).toBe('completed')
  return (result.data as { mediaId: string }).mediaId
}

beforeAll(registerAllNodeTypes)
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fc-media-placement-'))
  process.env.CANVAS_DATA_DIR = root
  events = []
  setGatewayEventSink({
    emit: (e) => {
      if (e) events.push(e)
    }
  })
  projectId = createProject('placement').id
  active = projectId
  hostCalls = 0
  const shapes: TLShape[] = []
  const editor = {
    getCurrentPageShapes: () => [...shapes],
    createShape: (s: TLShape) => shapes.push({ ...s, index: 'a1', meta: {} } as TLShape)
  } as unknown as Editor
  service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(root, 'agent-exports'),
    activeProjectId: () => active,
    desktop: {
      run: async (r, admit) => {
        expect(r.action).toBe('graph-patch')
        hostCalls++
        const before = openProject(projectId)!
        expect(before.meta.graphVersion).toBe(r.expectedGraphVersion)
        const plan = planGraphPatch(editor, r.ops, [], r.mediaResolutions)
        if (!plan.ok) throw new Error(plan.issue.code)
        admit?.(before.meta.graphVersion)
        plan.plan.apply(editor)
        const saved = saveProject({
          id: projectId,
          expectedGraphVersion: before.meta.graphVersion,
          graph: deriveGraph(editor)
        })!
        return {
          graphVersion: saved.graphVersion,
          result: { created: plan.plan.created, counts: plan.plan.counts }
        }
      }
    }
  })
})
afterEach(() => {
  closeDb()
  setGatewayEventSink(null)
  if (previous === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = previous
  if (!root.startsWith(join(tmpdir(), 'fc-media-placement-'))) throw new Error('test-dir')
  rmSync(root, { recursive: true, force: true })
})

type Plan = { patch: { projectId: string; expectedGraphVersion: number; ops: GraphPatchOp[] } }
describe('external material placement', () => {
  it('plans without writing, then commits one mixed batch; reopened nodes stay ordered by ref, coordinate and content; retry never duplicates', async () => {
    const img = await stage('photo.png'),
      vid = await stage('clip.mp4')
    const before = openProject(projectId)!
    active = ''
    const result = await call('media.planPlacement', {
      projectId,
      items: [
        text,
        { kind: 'media', mediaId: img, ref: 'photo', x: 380, y: 16 },
        { kind: 'media', mediaId: vid, ref: 'clip', x: 760, y: 16 }
      ]
    })
    expect(result.status).toBe('completed')
    const { patch } = result.data as Plan
    expect(patch.expectedGraphVersion).toBe(before.meta.graphVersion)
    expect(JSON.stringify(patch)).not.toMatch(/agent-exports|projects\//)
    expect(openProject(projectId)!.nodes).toHaveLength(0)
    expect((await call('graph.patch', patch, key())).error?.code).toBe('ACTIVE_PROJECT_REQUIRED')
    expect(hostCalls).toBe(0)
    active = projectId
    const idempotencyKey = key()
    const written = await call('graph.patch', patch, idempotencyKey)
    expect(written).toMatchObject({
      status: 'completed',
      data: { saved: true, applied: { nodeCreated: 3 } }
    })
    await call('graph.patch', patch, idempotencyKey)
    expect(hostCalls).toBe(1)
    const saved = openProject(projectId)!
    expect(saved.nodes.map((n) => [n.type, n.x, n.y, n.content])).toMatchObject([
      ['text', -10, 16, { kind: 'text', text: secret }],
      ['image', 380, 16, { kind: 'media', mediaId: img }],
      ['video-asset', 760, 16, { kind: 'media', mediaId: vid }]
    ])
    expect(
      (written.data as { created: { ref: string; nodeId: string }[] }).created.map((r) => [
        r.ref,
        r.nodeId
      ])
    ).toEqual(saved.nodes.map((n, i) => [['brief', 'photo', 'clip'][i], n.id]))
    expect(JSON.stringify(events)).not.toContain(secret)
    expect(JSON.stringify(events)).not.toContain(root)
  })

  it('rejects foreign/missing IDs, duplicate refs, non-video/image, paths and oversized batches without mutation', async () => {
    const foreign = await stage('foreign.png', createProject('other').id)
    const audio = await stage('sound.wav')
    const item = { kind: 'media', mediaId: foreign, ref: 'bad', x: 30, y: 16 }
    for (const [items, code] of [
      [[text, item], 'MEDIA_NOT_FOUND'],
      [[text, { ...item, mediaId: 'ghost' }], 'MEDIA_NOT_FOUND'],
      [[text, { ...item, ref: text.ref }], 'PATCH_REFERENCE_INVALID'],
      [[text, { ...item, mediaId: audio }], 'INVALID_INPUT'],
      [[text, { ...item, filePath: '/tmp/raw' }], 'INVALID_INPUT'],
      [[text, { ...item, mediaId: 'https://bad.example/file.png' }], 'INVALID_INPUT'],
      [Array(33).fill(text), 'INVALID_INPUT']
    ] as const) {
      expect((await call('media.planPlacement', { projectId, items })).error?.code).toBe(code)
    }
    expect(openProject(projectId)!.nodes).toHaveLength(0)
    expect(hostCalls).toBe(0)
  })

  it('propose and direct write both reject a trailing media kind mismatch with no earlier node written', async () => {
    const img = await stage('photo.png')
    const rev = openProject(projectId)!.meta.graphVersion
    const input = {
      projectId,
      expectedGraphVersion: rev,
      ops: [
        { action: 'node.create', nodeType: 'text', x: 0, y: 0, text: 'valid earlier node' },
        { action: 'node.create', nodeType: 'video-asset', x: 80, y: 0, ref: 'clip' },
        { action: 'node.update', nodeId: 'clip', media: { mediaId: img } }
      ]
    }
    for (const op of ['graph.patch.propose', 'graph.patch']) {
      expect((await call(op, input, key())).error?.code).toBe('INVALID_INPUT')
    }
    expect(hostCalls).toBe(0)
    expect(openProject(projectId)!.nodes).toHaveLength(0)
    expect(openProject(projectId)!.meta.graphVersion).toBe(rev)
  })
})
