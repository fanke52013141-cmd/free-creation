// @vitest-environment jsdom
// Real local files, SQLite, library blob materialization and renderer projection.
// Only the Electron IPC transport is replaced; no model or external service.
import { afterEach, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Editor, createShapeId, createTLStore, defaultBindingUtils, defaultTools } from 'tldraw'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { importMedia, listMedia } from '../src/main/store/media.repo'
import { captureProjectMedia } from '../src/main/store/library.repo'
import {
  materializeResource,
  discardMaterialization
} from '../src/main/store/library-materialization.repo'
import { insertResource } from '../src/renderer/src/library/insertResource'
import { NodeCardUtil, type NodeCardShape } from '../src/renderer/src/canvas/NodeCardShape'
import { CarrierArrowUtil } from '../src/renderer/src/canvas/CarrierArrowUtil'
import { createEdge, readConnectedNodeInputs } from '../src/renderer/src/canvas/graph'
import { registerAllNodeTypes } from './helpers/registerNodes'
import { projectFileOutputs } from '../src/renderer/src/nodes/specs/outputProjections'

const state = vi.hoisted(() => ({ root: '', database: null as unknown }))
vi.mock('../src/main/store/db', () => ({
  getDataDir: () => state.root,
  getDb: () => state.database,
  getProjectsDir: () => join(state.root, 'projects')
}))
registerAllNodeTypes()
let db: DatabaseSync | undefined
const editors: Editor[] = []
function setup(): void {
  state.root = mkdtempSync(join(tmpdir(), 'fc-library-real-files-'))
  const database = new DatabaseSync(join(state.root, 'app.sqlite'))
  db = database
  let seq = 0
  state.database = {
    prepare: (sql: string) => database.prepare(sql),
    transaction: (fn: () => unknown) => () => {
      const name = 'fixture_' + ++seq
      database.exec('SAVEPOINT ' + name)
      try {
        const result = fn()
        database.exec('RELEASE ' + name)
        return result
      } catch (error) {
        database.exec('ROLLBACK TO ' + name + '; RELEASE ' + name)
        throw error
      }
    }
  }
  migrateDatabase({
    exec: (sql) => database.exec(sql),
    pragma: (sql, options) =>
      options?.simple
        ? (database.prepare('PRAGMA ' + sql).get() as { user_version: number }).user_version
        : database.exec('PRAGMA ' + sql)
  })
  for (const id of ['source', 'target']) {
    database
      .prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES(?,?,1,1)')
      .run(id, id)
    mkdirSync(join(state.root, 'projects', id, 'media'), { recursive: true })
  }
  Object.assign(window, {
    api: {
      materializeLibraryResource: async (input: Parameters<typeof materializeResource>[0]) => ({
        ok: true,
        data: await materializeResource(input)
      }),
      discardLibraryMaterialization: async (
        input: Parameters<typeof discardMaterialization>[0]
      ) => ({ ok: true, data: await discardMaterialization(input) }),
      listMedia: async (id: string) => ({ ok: true, data: listMedia(id) })
    }
  })
}
afterEach(() => {
  for (const editor of editors.splice(0)) editor.dispose()
  db?.close()
  db = undefined
  if (state.root) rmSync(state.root, { recursive: true, force: true })
})

const marker = '参考正文：浅绛工笔'
const cases = [
  { name: 'reference.txt', bytes: Buffer.from(marker, 'utf8') },
  {
    name: 'reference.md',
    bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(marker, 'utf16le')])
  }
]
for (const fixture of cases)
  it(
    'round-trips ' + fixture.name + ' through actual media, resource reuse and file→AI graph',
    async () => {
      setup()
      const input = join(state.root, fixture.name)
      writeFileSync(input, fixture.bytes)
      const imported = await importMedia('source', input)
      expect(imported.ok).toBe(true)
      if (!imported.ok) throw new Error(imported.reason)
      expect(imported.asset.textContent).toBe(marker)
      const detail = captureProjectMedia({
        projectId: 'source',
        mediaId: imported.asset.id,
        title: fixture.name
      })
      // The independently copied library blob, not the original project file.
      rmSync(input)
      rmSync(join(state.root, imported.asset.path))
      expect(existsSync(join(state.root, detail.components[0].blobPath!))).toBe(true)
      const shapeUtils = [NodeCardUtil, CarrierArrowUtil]
      const editor = new Editor({
        store: createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils }),
        shapeUtils,
        bindingUtils: defaultBindingUtils,
        tools: defaultTools,
        initialState: 'select',
        getContainer: () => document.createElement('div')
      })
      editors.push(editor)
      await insertResource(
        editor,
        'target',
        detail,
        detail.components.map((c) => c.id)
      )
      const stored = editor
        .getCurrentPageShapes()
        .filter((s) => s.type === 'node-card') as NodeCardShape[]
      expect(stored).toHaveLength(1)
      const file = stored[0]
      expect(file.props.nodeType).toBe('file')
      expect(file.props.mediaId).not.toBe(imported.asset.id)
      expect(readFileSync(join(state.root, file.props.mediaPath))).toEqual(fixture.bytes)
      expect(projectFileOutputs(file)['out-text']).toEqual({ kind: 'text', text: marker })
      expect(projectFileOutputs(file)['out-file']).toBeTruthy()
      const ai = createShapeId('target-ai')
      editor.createShape({
        id: ai,
        type: 'node-card',
        x: 480,
        y: 100,
        props: { nodeType: 'ai-process', title: 'AI处理' }
      })
      expect(
        createEdge(
          editor,
          { shapeId: file.id, portId: 'out-text' },
          { shapeId: ai, portId: 'in-text' },
          false
        )
      ).toBe(true)
      expect(readConnectedNodeInputs(editor, ai)).toMatchObject([
        { sourcePortId: 'out-text', targetPortId: 'in-text', value: { kind: 'text', text: marker } }
      ])
    }
  )
