import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readCanvasSelection,
  MAX_CANVAS_SELECTION
} from '../src/shared/agent-access/canvas-selection'
import { buildMcpToolsList, parseOpsCallArgs, runOpsSchema } from '../src/local-agent/mcp-profile'
import { operationDirectory, operationSpec } from '../src/shared/agent-access/registry'
import { LocalAccessService } from '../src/main/agent-access/service'
import { closeDb } from '../src/main/store/db'
import { setGatewayEventSink } from '../src/main/diagnostics/gateway-events'
import { createProject, openProject } from '../src/main/store/projects.repo'
import type { AccessDesktop } from '../src/main/agent-access/desktop'
import { DesktopAccessError } from '../src/main/agent-access/desktop'

const op = 'canvas.selection.get'
const original = process.env.CANVAS_DATA_DIR
let dir: string
let active: string | null
let events: unknown[]
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fc-selection-'))
  process.env.CANVAS_DATA_DIR = dir
  active = null
  events = []
  setGatewayEventSink({
    emit: (event) => {
      events.push(event)
    }
  })
})
afterEach(() => {
  closeDb()
  setGatewayEventSink(null)
  if (original === undefined) delete process.env.CANVAS_DATA_DIR
  else process.env.CANVAS_DATA_DIR = original
  rmSync(dir, { recursive: true, force: true })
})
function read(projectId: string, run?: AccessDesktop['run']) {
  const service = new LocalAccessService({
    instanceId: randomUUID(),
    appVersion: 'test',
    exportDirectory: join(dir, 'agent-exports'),
    activeProjectId: () => active,
    desktop: run
      ? {
          run,
          ask: async () => {
            throw Error('read cannot authorize')
          }
        }
      : undefined
  })
  return service.dispatch({
    apiVersion: 1,
    operationVersion: 1,
    operationId: op,
    input: { projectId },
    requestId: randomUUID(),
    expectedDataStoreId: service.dataStoreId
  })
}
describe('direct, bounded selection on the active canvas', () => {
  it('uses only directly selected IDs; does not traverse groups, read props, or leak other shapes', async () => {
    const types: Record<string, string> = {
      'shape:secret1': 'node-card',
      'shape:g': 'group',
      'shape:b': 'backdrop',
      'shape:a': 'arrow',
      'shape:i': 'image',
      invalid: 'node-card'
    }
    const ids = [...Object.keys(types), 'shape:gone']
    const lookup = vi.fn((id: string) =>
      types[id]
        ? {
            type: types[id],
            get props(): never {
              throw Error('no shape data or member expansion')
            }
          }
        : undefined
    )
    const receipt = readCanvasSelection(ids, lookup)
    expect(lookup.mock.calls.flat()).toEqual(ids)
    const project = createProject('direct selection')
    active = project.id
    const run = vi.fn(async () => ({ graphVersion: 12, result: receipt }))
    const data = await read(project.id, run)
    expect(data.error).toBeUndefined()
    expect(data.data).toEqual({
      projectId: project.id,
      graphVersion: 12,
      items: [
        { kind: 'node', id: 'shape:secret1' },
        { kind: 'group', id: 'shape:g' },
        { kind: 'backdrop', id: 'shape:b' }
      ],
      ignoredCount: 4
    })
    expect(run).toHaveBeenCalledWith({ action: 'read-canvas-selection', projectId: project.id })
    expect(openProject(project.id)?.meta.graphVersion).toBe(0)
    expect(JSON.stringify(events)).not.toContain('shape:secret1')
  })
  it('distinguishes empty selection, no desktop, and a different active project', async () => {
    const project = createProject('empty')
    active = project.id
    const run = vi.fn(async () => ({
      graphVersion: 0,
      result: readCanvasSelection([], () => undefined)
    }))
    expect((await read(project.id, run)).data).toMatchObject({ items: [], ignoredCount: 0 })
    expect((await read(project.id)).error?.code).toBe('DESKTOP_UNAVAILABLE')
    active = createProject('other').id
    expect((await read(project.id, run)).error?.code).toBe('ACTIVE_PROJECT_REQUIRED')
    expect(run).toHaveBeenCalledTimes(1)
  })
  it('never uses a partial oversized selection or stale results after switching projects', async () => {
    const ids = Array.from({ length: MAX_CANVAS_SELECTION }, (_, i) => 'shape:n' + i)
    const lookup = vi.fn(() => ({ type: 'node-card' }))
    expect(readCanvasSelection(ids, lookup)?.items).toHaveLength(MAX_CANVAS_SELECTION)
    lookup.mockClear()
    expect(readCanvasSelection([...ids, 'shape:extra'], lookup)).toBeNull()
    expect(lookup).not.toHaveBeenCalled()
    const project = createProject('too many')
    active = project.id
    const tooMany = await read(project.id, async () => {
      throw new DesktopAccessError('SELECTION_LIMIT_EXCEEDED')
    })
    expect(tooMany.error?.code).toBe('SELECTION_LIMIT_EXCEEDED')
    expect(tooMany.data).toBeUndefined()
    const switched = await read(project.id, async () => {
      active = null
      return { graphVersion: 0, result: { items: [{ kind: 'node', id: ids[0] }], ignoredCount: 0 } }
    })
    expect(switched.error?.code).toBe('DESKTOP_CHANGED')
    expect(switched.data).toBeUndefined()
  })
  it.each([
    undefined,
    { items: [{ kind: 'node', id: 'shape:one', props: { body: 'PRIVATE' } }], ignoredCount: 0 },
    {
      items: [
        { kind: 'node', id: 'shape:one' },
        { kind: 'group', id: 'shape:one' }
      ],
      ignoredCount: 0
    },
    { items: [{ kind: 'node', id: 'shape:one' }], ignoredCount: 256 }
  ])(
    'rejects incomplete or malformed host receipts rather than returning a fake empty selection',
    async (result) => {
      const project = createProject('bad')
      active = project.id
      const res = await read(project.id, async () => ({ graphVersion: 1, result }))
      expect(res.error?.code).toBe('HOST_NOT_READY')
      expect(res.data).toBeUndefined()
      expect(JSON.stringify(res)).not.toContain('PRIVATE')
    }
  )
  it('advertises the same read-only contract for CLI and MCP; rejects extra input', () => {
    expect(operationDirectory()).toContainEqual(
      expect.objectContaining({ operationId: op, effect: 'read' })
    )
    expect(buildMcpToolsList('full')).toContainEqual(
      expect.objectContaining({
        name: 'canvas_selection_get',
        annotations: expect.objectContaining({ readOnlyHint: true, destructiveHint: false })
      })
    )
    expect(runOpsSchema({ operationId: op })).toMatchObject({ ok: true })
    expect(
      operationSpec(op).input.safeParse({ projectId: 'valid', includeContents: true }).success
    ).toBe(false)
    expect(parseOpsCallArgs({ operationId: op, input: { projectId: 'valid' } })).toMatchObject({
      ok: true,
      operationId: op
    })
  })
})
