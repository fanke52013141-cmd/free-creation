import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import AdmZip from 'adm-zip'
import { migrateDatabase } from '../src/main/store/db-migrations'

const state = vi.hoisted(() => ({ root: '', adapter: null as unknown }))
vi.mock('../src/main/store/db', () => ({
  getDataDir: () => state.root,
  getProjectsDir: () => join(state.root, 'projects'),
  getDb: () => state.adapter
}))
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGPgUbI48ewfAAb7AxNTUVZ7AAAAAElFTkSuQmCC',
  'base64'
)
const graph = (type: string, mediaId?: string) => ({
  nodes: [
    {
      type,
      id: 'shape:source',
      params: {},
      content: mediaId ? { kind: 'media', mediaId } : { kind: 'empty' },
      meta: { source: 'input', createdAt: 0 },
      exec: { status: 'idle' }
    }
  ],
  edges: [],
  groups: []
})
const snapshot = (type: string) => ({
  store: {
    'document:document': { id: 'document:document', typeName: 'document' },
    'page:one': { id: 'page:one', typeName: 'page' },
    'shape:source': {
      id: 'shape:source',
      typeName: 'shape',
      type: 'node-card',
      props: { nodeType: type }
    }
  }
})
let db: DatabaseSync
beforeEach(() => {
  vi.resetModules()
  state.root = mkdtempSync(join(tmpdir(), 'fc-lite-store-'))
  db = new DatabaseSync(join(state.root, 'test.sqlite'))
  let seq = 0
  state.adapter = {
    prepare: (sql: string) => db.prepare(sql),
    get inTransaction() {
      return db.isTransaction
    },
    transaction: (fn: () => unknown) => {
      const run = () => {
        const point = 't' + ++seq
        db.exec('SAVEPOINT ' + point)
        try {
          const val = fn()
          db.exec('RELEASE ' + point)
          return val
        } catch (e) {
          db.exec('ROLLBACK TO ' + point + '; RELEASE ' + point)
          throw e
        }
      }
      return Object.assign(run, { immediate: run })
    }
  }
  migrateDatabase({
    exec: (sql) => db.exec(sql),
    pragma: (sql, opts) =>
      opts?.simple
        ? (db.prepare('PRAGMA ' + sql).get() as { user_version: number }).user_version
        : db.exec('PRAGMA ' + sql)
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  db.close()
  rmSync(state.root, { recursive: true, force: true })
})
const count = (table: 'media' | 'library_usages' | 'history_snapshots' | 'projects') =>
  Number((db.prepare('SELECT count(*) AS n FROM ' + table).get() as { n: number }).n)
const BLOCK = /LITE_UNSUPPORTED_NODE_TYPE/
describe.each(['lite-image', 'lite-media'] as const)('%s persisted boundaries', (profile) => {
  beforeEach(() => vi.stubGlobal('__CANVAS_LITE_EDITION__', profile))
  const forbidden = profile === 'lite-image' ? 'audio' : 'iterate'
  it('saves and clones a real PNG; independent project still opens after deleting source', async () => {
    const p = await import('../src/main/store/projects.repo')
    const m = await import('../src/main/store/media.repo')
    const src = p.createProject('源项目')
    const original = await m.saveBufferAsset(src.id, png, '.png', '鹿.png')
    expect(
      p.saveProject({
        id: src.id,
        graph: graph('image', original.id),
        tldrawSnapshot: snapshot('image')
      })
    ).toEqual({ graphVersion: 1 })
    const copy = p.cloneProject(src.id, '複製 副本')
    expect(p.deleteProject(src.id)).toBe(true)
    const rows = await m.listMedia(copy.id)
    expect(rows).toHaveLength(1)
    expect(rows[0].id).not.toBe(original.id)
    expect(rows[0].path.startsWith('projects/' + copy.id + '/media/')).toBe(true)
    expect(readFileSync(join(state.root, rows[0].path))).toEqual(png)
    expect(existsSync(join(state.root, original.path))).toBe(false)
    const reopened = p.openProject(copy.id)!
    expect(reopened.nodes[0].content).toMatchObject({ mediaId: rows[0].id })
    expect(reopened.nodes[0].id).not.toBe('shape:source')
    expect(Object.keys((reopened.tldrawSnapshot as ReturnType<typeof snapshot>).store)).toContain(
      reopened.nodes[0].id
    )
  })
  it('round trips a supported project bundle, rebinding the image to its own file', async () => {
    const p = await import('../src/main/store/projects.repo')
    const m = await import('../src/main/store/media.repo')
    const { exportProject, importProject } = await import('../src/main/store/transfer')
    const src = p.createProject('导出源')
    const a = await m.saveBufferAsset(src.id, png, '.png', '小图.png')
    p.saveProject({ id: src.id, graph: graph('image', a.id), tldrawSnapshot: snapshot('image') })
    const artifact = exportProject(src.id, join(state.root, '支持节点.canvasbundle'))
    expect(artifact.missingMediaCount).toBe(0)
    const imported = importProject(artifact.path)
    expect(p.deleteProject(src.id)).toBe(true)
    const media = await m.listMedia(imported.id)
    expect(media).toHaveLength(1)
    expect(media[0].id).not.toBe(a.id)
    expect(readFileSync(join(state.root, media[0].path))).toEqual(png)
    expect(p.openProject(imported.id)?.nodes[0].content).toMatchObject({ mediaId: media[0].id })
  })
  it('rejects graph, visual-only and recovery writes before revision, backup or history changes', async () => {
    const p = await import('../src/main/store/projects.repo')
    const h = await import('../src/main/store/workspace-state.repo')
    const src = p.createProject('画布')
    const path = p.projectJsonPath(src.id),
      old = readFileSync(path)
    expect(() => p.saveProject({ id: src.id, graph: graph(forbidden) })).toThrow(BLOCK)
    await expect(
      p.saveProjectAsync({ id: src.id, graph: graph('text'), tldrawSnapshot: snapshot(forbidden) })
    ).rejects.toThrow(BLOCK)
    expect(() =>
      h.saveHistorySnapshot({
        projectId: src.id,
        label: 'blocked',
        nodeCount: 1,
        snapshot: snapshot(forbidden)
      })
    ).toThrow(BLOCK)
    const checkpoint = vi.fn()
    expect(() =>
      p.saveProjectRestore(
        {
          id: src.id,
          expectedGraphVersion: 0,
          graph: graph(forbidden),
          tldrawSnapshot: snapshot('text')
        },
        checkpoint,
        () => {}
      )
    ).toThrow(BLOCK)
    expect(checkpoint).not.toHaveBeenCalled()
    expect(p.saveRecoveryCopySync({ id: src.id, graph: graph(forbidden) })).toBe(false)
    for (const suffix of ['.bak', '.tmp', '.local-recovery'])
      expect(existsSync(path + suffix)).toBe(false)
    expect(readFileSync(path)).toEqual(old)
    expect(p.getProject(src.id)?.graphVersion).toBe(0)
    expect(count('history_snapshots')).toBe(0)
  })
  it('refuses an unsupported primary even with a valid backup, does not mutate disk or clone it', async () => {
    const p = await import('../src/main/store/projects.repo')
    const src = p.createProject('外来项目'),
      path = p.projectJsonPath(src.id)
    const old = readFileSync(path),
      invalid = JSON.stringify({ ...JSON.parse(old.toString()), ...graph(forbidden) })
    writeFileSync(path + '.bak', old)
    writeFileSync(path, invalid)
    expect(() => p.openProject(src.id)).toThrow(BLOCK)
    expect(() => p.cloneProject(src.id, '不应出现')).toThrow(BLOCK)
    expect(count('projects')).toBe(1)
    expect(readdirSync(join(state.root, 'projects'))).toEqual([src.id])
    expect(readFileSync(path).toString()).toBe(invalid)
    expect(readFileSync(path + '.bak')).toEqual(old)
  })
  it('refuses unsupported .canvasbundle and .canvasflow before creating a project', async () => {
    const p = await import('../src/main/store/projects.repo')
    const transfer = await import('../src/main/store/transfer')
    const structure = await import('../src/main/store/canvas-structure-transfer')
    const src = p.createProject('导入源')
    const doc = { ...p.openProject(src.id), ...graph('text'), tldrawSnapshot: snapshot(forbidden) }
    const zip = new AdmZip()
    zip.addFile('project.json', Buffer.from(JSON.stringify(doc)))
    const bundle = join(state.root, 'bad.canvasbundle')
    zip.writeZip(bundle)
    expect(() => transfer.importProject(bundle)).toThrow(BLOCK)
    const flow = join(state.root, 'bad.canvasflow')
    writeFileSync(
      flow,
      JSON.stringify({
        format: 'canvas-studio-canvas-structure',
        version: 1,
        projectName: '坏',
        graph: graph(forbidden),
        tldrawSnapshot: snapshot('text')
      })
    )
    expect(() => structure.importCanvasStructure(flow)).toThrow(BLOCK)
    expect(count('projects')).toBe(1)
    expect(readdirSync(join(state.root, 'projects'))).toEqual([src.id])
  })
  it('refuses to promote an unsupported recovery created in a wider edition; source stays intact', async () => {
    const p = await import('../src/main/store/projects.repo')
    const src = p.createProject('恢复'),
      path = p.projectJsonPath(src.id),
      old = readFileSync(path)
    const invalid = JSON.stringify({
      ...JSON.parse(old.toString()),
      ...graph(forbidden),
      tldrawSnapshot: snapshot(forbidden)
    })
    writeFileSync(path + '.local-recovery', invalid)
    expect(() => p.restoreRecoveryCopy(src.id)).toThrow(BLOCK)
    expect(readFileSync(path + '.local-recovery', 'utf8')).toBe(invalid)
    expect(readFileSync(path)).toEqual(old)
  })
  it('checks selected blueprint nodes atomically before copying library files', async () => {
    const p = await import('../src/main/store/projects.repo')
    const { createResource } = await import('../src/main/store/library.repo')
    const { materializeResource } = await import('../src/main/store/library-materialization.repo')
    const src = p.createProject('素材库')
    const r = createResource({
      title: '混合素材',
      formPreset: 'custom',
      components: [
        { role: '帧', valueType: 'image', data: png, mime: 'image/png', fileName: '帧.png' },
        {
          role: '声',
          valueType: 'audio',
          data: Buffer.from('RIFF'),
          mime: 'audio/wav',
          fileName: '声.wav'
        }
      ]
    })
    const input = {
      projectId: src.id,
      resourceId: r.id,
      revisionId: r.selectedRevisionId,
      componentIds: r.components.map((c) => c.id)
    }
    if (profile === 'lite-image') {
      await expect(materializeResource(input)).rejects.toThrow(BLOCK)
      expect(count('media')).toBe(0)
      expect(count('library_usages')).toBe(0)
      expect(readdirSync(join(state.root, 'projects', src.id, 'media'))).toEqual([])
      const selected = await materializeResource({
        ...input,
        componentIds: [r.components.find((c) => c.valueType === 'image')!.id]
      })
      expect(selected.assets).toHaveLength(1)
      expect(readFileSync(join(state.root, selected.assets[0].path))).toEqual(png)
    } else {
      expect((await materializeResource(input)).assets.map((a) => a.kind).sort()).toEqual([
        'audio',
        'image'
      ])
      expect(count('library_usages')).toBe(1)
      expect(p.saveProject({ id: src.id, graph: graph('video-asset') })).toEqual({
        graphVersion: 1
      })
    }
  })
})
it('non-Lite project still saves, reopens, and clones a node excluded by both Lite editions', async () => {
  vi.stubGlobal('__CANVAS_LITE_EDITION__', null)
  const p = await import('../src/main/store/projects.repo')
  const src = p.createProject('完整版')
  expect(
    p.saveProject({ id: src.id, graph: graph('iterate'), tldrawSnapshot: snapshot('iterate') })
  ).toEqual({ graphVersion: 1 })
  expect(p.openProject(p.cloneProject(src.id, '副本').id)?.nodes[0].type).toBe('iterate')
})
