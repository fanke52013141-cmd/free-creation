import { it, expect, afterEach, beforeEach } from 'vitest'
import { readFileSync, mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { closeDb, getDb } from '../src/main/store/db'
import { createProject, saveProject } from '../src/main/store/projects.repo'
import { saveBufferAsset } from '../src/main/store/media.repo'
import { createExternalRun, reportExternalRun } from '../src/main/agent-access/runs'
import { sealRun } from '../src/main/agent-access/run-evidence'
import { verifyRun } from '../src/main/agent-access/run-verify'
import { verifyOutput, validTargets, type VerifyInput } from '../src/shared/agent-access/verify'
import type { CanvasNode } from '../src/shared/types'
import { LocalAccessService } from '../src/main/agent-access/service'
import { randomUUID } from 'node:crypto'
const prev = process.env.CANVAS_DATA_DIR
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cs-run-check-'))
  process.env.CANVAS_DATA_DIR = root
})
afterEach(() => {
  closeDb()
  if (prev === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = prev
  rmSync(root, { recursive: true, force: true })
})
const nodeId = 'shape:a'
function setup() {
  const projectId = createProject('核验').id
  const taskId = createExternalRun({ projectId, mode: 'single', nodeIds: [nodeId] }).id
  const input: VerifyInput = {
    projectId,
    taskId,
    targets: [{ nodeId, portId: 'out-image', kind: 'image', expected: 1 }]
  }
  return input
}
it('never infers evidence from a current node, another project or an interrupted run', async () => {
  const a = setup()
  expect((await verifyRun(a)).verdict).toBe('pending')
  expect(validTargets({ ...a, targets: [...a.targets, ...a.targets] })).toBe(false)
  await expect(
    verifyRun({ ...a, targets: [{ ...a.targets[0], nodeId: 'shape:b' }] })
  ).rejects.toThrow()
  await expect(verifyRun({ ...a, targets: [{ ...a.targets[0], expected: 2 }] })).rejects.toThrow()
  await expect(verifyRun({ ...a, projectId: 'other' })).rejects.toThrow()
  reportExternalRun(a.taskId, 'completed')
  expect((await verifyRun(a)).verdict).toBe('unknown')
})
it('preserves cancellation, failure and handoff without claiming delivery', async () => {
  const input = setup()
  for (const status of ['failed', 'cancelled', 'handed-off'] as const) {
    const task = createExternalRun({
      projectId: input.projectId,
      mode: 'canvas',
      scope: { graphVersion: 1, scopeHash: 'a'.repeat(64), nodeCount: 1, edgeCount: 0 }
    })
    reportExternalRun(
      task.id,
      status,
      status === 'handed-off' ? { handoffNodeId: nodeId } : undefined
    )
    const result = await verifyRun({ ...input, taskId: task.id })
    expect(result.complete).toBe(false)
    expect(result.verdict).toBe(status === 'handed-off' ? 'handed_off' : status)
    if (status === 'handed-off') expect(result.handoffNodeId).toBe(nodeId)
  }
})
it('binds an actual saved image to the task and detects replacement and deletion', async () => {
  const input = setup()
  const { projectId, taskId } = input
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  )
  const asset = await saveBufferAsset(projectId, png, '.png', 'test')
  const node: CanvasNode = {
    id: nodeId,
    type: 'image-gen',
    contractVersion: 1,
    title: 'test',
    x: 0,
    y: 0,
    w: 340,
    h: 260,
    ports: [],
    params: {},
    content: { kind: 'text', text: '' },
    exec: { status: 'idle' },
    meta: { source: 'input', createdAt: 1 }
  }
  const run = {
    runId: 'run-a',
    status: 'success',
    startedAt: Date.now(),
    outputValues: { 'out-image': [{ kind: 'image', mediaId: asset.id }] }
  }
  const graph = { nodes: [node], edges: [], groups: [] }
  saveProject({
    id: projectId,
    graph,
    tldrawSnapshot: { store: { [nodeId]: { type: 'node-card', meta: { nodeRun: run } } } }
  })
  await sealRun(taskId, projectId, [{ nodeId, runId: 'run-a' }])
  expect(await sealRun(taskId, projectId, [])).toBeNull()
  saveProject({ id: projectId, graph, tldrawSnapshot: { store: {} } })
  const service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(root, 'agent-exports'),
    activeProjectId: () => projectId
  })
  const result = await service.dispatch({
    apiVersion: 1,
    operationVersion: 1,
    operationId: 'run.verify',
    input,
    requestId: randomUUID(),
    expectedDataStoreId: service.dataStoreId
  })
  expect(result.data).toMatchObject({ complete: true, verifiedCount: 1 })
  expect(verifyOutput.parse(result.data).results[0].items[0].mediaId).toBe(asset.id)
  writeFileSync(join(root, asset.path), Buffer.alloc(png.length))
  expect((await verifyRun(input)).results[0].items[0].status).toBe('changed')
  unlinkSync(join(root, asset.path))
  expect((await verifyRun(input)).shortfallCount).toBe(1)
  getDb().prepare('DELETE FROM external_runs WHERE id=?').run(taskId)
  expect(getDb().prepare('SELECT count(*) AS n FROM external_run_artifacts').get()).toEqual({
    n: 0
  })
})
it.each([
  ['video', 'video-clip', 'V-SILENT.mp4', '.mp4'],
  ['audio', 'sound-adjust', 'A-MIX.wav', '.wav']
] as const)(
  'probes the first %s stream packet with local FFmpeg',
  async (kind, type, name, ext) => {
    const input = setup()
    const { projectId, taskId } = input
    const asset = await saveBufferAsset(
      projectId,
      readFileSync(join('qa-fixtures', 'media', kind, name)),
      ext,
      name
    )
    const node: CanvasNode = {
      id: nodeId,
      type,
      contractVersion: 1,
      title: kind,
      x: 0,
      y: 0,
      w: 340,
      h: 260,
      ports: [],
      params: {},
      content: { kind: 'text', text: '' },
      exec: { status: 'idle' },
      meta: { source: 'input', createdAt: 1 }
    }
    const portId = 'out-' + kind
    const nodeRun = {
      runId: 'r',
      startedAt: Date.now(),
      status: 'success',
      outputValues: { [portId]: [{ kind, mediaId: asset.id }] }
    }
    saveProject({
      id: projectId,
      graph: { nodes: [node], edges: [], groups: [] },
      tldrawSnapshot: { store: { [nodeId]: { type: 'node-card', meta: { nodeRun } } } }
    })
    await sealRun(taskId, projectId, [{ nodeId, runId: 'r' }])
    input.targets[0] = { nodeId, portId, kind, expected: 1 }
    expect(await verifyRun(input)).toMatchObject({ complete: true, verifiedCount: 1 })
  }
)
it('does not offset deficits with extra outputs, duplicates or unknown items', async () => {
  const input = setup()
  const { taskId, projectId } = input
  reportExternalRun(taskId, 'completed')
  const db = getDb()
  db.prepare('INSERT INTO external_run_evidence VALUES(?,?,1,1)').run(taskId, projectId)
  const insert = db.prepare('INSERT INTO external_run_artifacts VALUES(?,?,?,?,?,?,?,?)')
  for (let i = 0; i < 12; i++)
    insert.run(taskId, nodeId, 'out-images', i, 'r', 'image', String(i), 'test')
  input.targets[0] = { nodeId, portId: 'out-images', kind: 'image', expected: 12 }
  const r = await verifyRun(input, async (_, a) =>
    a.mediaId === '10' ? 'file_missing' : a.mediaId === '11' ? 'decode_failed' : 'verified'
  )
  expect(r).toMatchObject({
    complete: false,
    shortfallCount: 2,
    verifiedCount: 10,
    committedCount: 12
  })
  expect((await verifyRun(input, async () => 'probe_timeout')).verifiedCount).toBeNull()
  insert.run(taskId, nodeId, 'out-image', 0, 'r', 'image', '0', 'test')
  input.targets[0].expected = 11
  input.targets.push({ nodeId, portId: 'out-image', kind: 'image', expected: 1 })
  expect(await verifyRun(input, async () => 'verified')).toMatchObject({
    complete: false,
    shortfallCount: 1,
    extraCount: 1
  })
})
