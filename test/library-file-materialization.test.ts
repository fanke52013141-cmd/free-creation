import { extractFileAssetText, importMedia } from '../src/main/store/media.repo'
import { materializeResource } from '../src/main/store/library-materialization.repo'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { migrateDatabase } from '../src/main/store/db-migrations'
import type { LibraryCategory } from '../src/shared/library/blueprint'

const state = vi.hoisted(() => ({ root: '', database: null as unknown, transactionId: 0 }))
vi.mock('../src/main/store/db', () => ({
  getDataDir: () => state.root,
  getDb: () => {
    const db = state.database as DatabaseSync
    return {
      prepare: (sql: string) => db.prepare(sql),
      transaction: (fn: () => unknown) => () => {
        const savepoint = `test_${++state.transactionId}`
        db.exec(`SAVEPOINT ${savepoint}`)
        try {
          const result = fn()
          db.exec(`RELEASE ${savepoint}`)
          return result
        } catch (error) {
          db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`)
          throw error
        }
      }
    }
  }
}))
import { saveCategory } from '../src/main/store/library-categories.repo'
import { createResource, captureProjectMedia } from '../src/main/store/library.repo'

let db: DatabaseSync
let category: LibraryCategory
beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), 'canvas-library-blueprints-'))
  db = new DatabaseSync(':memory:')
  state.database = db
  migrateDatabase({
    exec: (sql) => db.exec(sql),
    pragma: (statement, options) =>
      options?.simple
        ? Number((db.prepare(`PRAGMA ${statement}`).get() as { user_version: number }).user_version)
        : db.exec(`PRAGMA ${statement}`)
  })
  db.prepare(
    "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('project', 'Project', 1, 1)"
  ).run()
  category = {
    id: 'custom-style',
    version: 1,
    name: '暖色品牌参考',
    description: '',
    presentation: 'profile',
    coverSlotId: 'reference',
    blueprint: {
      protocolVersion: 1,
      layout: 'grid',
      slots: [
        {
          id: 'reference',
          label: '参考图',
          nodeType: 'image',
          contractVersion: 3,
          required: true,
          multiple: true,
          titleTemplate: '{resource} · {slot} {index}'
        },
        {
          id: 'prompt',
          label: '提示词',
          nodeType: 'text',
          contractVersion: 3,
          required: false,
          multiple: false,
          titleTemplate: '{resource} · {slot}'
        }
      ]
    }
  }
  saveCategory({ category, baseVersion: 0 })
})
afterEach(() => {
  db?.close()
  rmSync(state.root, { recursive: true, force: true })
})

import {
  DOCX,
  DOCX_TEXT,
  XLSX,
  XLSX_TEXT,
  PPTX,
  PPTX_TEXT,
  latinPdf
} from './helpers/document-fixtures'
const documents = [
  { name: 'reference.docx', bytes: DOCX, text: DOCX_TEXT },
  { name: 'reference.xlsx', bytes: XLSX, text: XLSX_TEXT },
  { name: 'reference.pptx', bytes: PPTX, text: PPTX_TEXT },
  { name: 'reference.pdf', bytes: latinPdf(['Rainy night']), text: 'Rainy night' }
]
for (const f of documents)
  it('extracts the actual ' + f.name + ' body from the verified resource bytes', async () => {
    const src = join(state.root, f.name)
    writeFileSync(src, f.bytes)
    const imported = await importMedia('project', src)
    expect(imported.ok).toBe(true)
    if (!imported.ok) throw new Error(imported.reason)
    expect(imported.asset.textContent).toBe(f.text)
    const detail = captureProjectMedia({
      projectId: 'project',
      mediaId: imported.asset.id,
      title: f.name
    })
    rmSync(src)
    rmSync(join(state.root, imported.asset.path))
    db.prepare(
      "INSERT INTO projects(id,name,created_at,updated_at) VALUES ('target','target',1,1)"
    ).run()
    const r = await materializeResource({
      projectId: 'target',
      resourceId: detail.id,
      revisionId: detail.selectedRevisionId,
      componentIds: detail.components.map((c) => c.id)
    })
    expect(r.assets[0].textContent).toBe(f.text)
    expect(r.assets[0].id).not.toBe(imported.asset.id)
    expect(r.assets[0].path).toContain('projects/target/')
    expect(readFileSync(join(state.root, r.assets[0].path))).toEqual(f.bytes)
  })
it('honors the original size and format bounds without reading oversized documents', async () => {
  const read = vi.fn(async () => Buffer.from('fixture'))
  expect(await extractFileAssetText('.txt', 1_048_577, read)).toBeUndefined()
  expect(await extractFileAssetText('.pdf', 52_428_801, read)).toBeUndefined()
  expect(await extractFileAssetText('.zip', 32, read)).toBeUndefined()
  expect(read).not.toHaveBeenCalled()
})
it('uses MIME fallback for a filename-less file and retains unparseable document bytes', async () => {
  const detail = createResource({
    title: 'direct library upload',
    formPreset: 'custom',
    components: [
      {
        role: 'data',
        valueType: 'file',
        data: new Uint8Array(Buffer.from('invalid PDF')),
        mime: 'application/pdf'
      }
    ]
  })
  const result = await materializeResource({
    projectId: 'project',
    resourceId: detail.id,
    revisionId: detail.selectedRevisionId,
    componentIds: detail.components.map((c) => c.id)
  })
  const asset = result.assets[0]
  expect(asset.mime).toBe('application/pdf')
  expect(asset.textContent).toBeUndefined()
  expect(readFileSync(join(state.root, asset.path))).toEqual(Buffer.from('invalid PDF'))
})
