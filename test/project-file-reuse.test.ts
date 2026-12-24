import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateDatabase } from '../src/main/store/db-migrations'
import { importMedia, listMedia, readProjectFileAssetForReuse } from '../src/main/store/media.repo'
import { DOCX, DOCX_TEXT } from './helpers/document-fixtures'

const state = vi.hoisted(() => ({ root: '', db: null as unknown }))
vi.mock('../src/main/store/db', () => ({ getDataDir: () => state.root, getDb: () => state.db }))
let db: DatabaseSync
function connect(): void {
  db = new DatabaseSync(join(state.root, 'app.sqlite'))
  state.db = db
}
beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), 'fc-file-reuse-'))
  connect()
  migrateDatabase({
    exec: (sql) => db.exec(sql),
    pragma: (sql, options) =>
      options?.simple
        ? (db.prepare('PRAGMA ' + sql).get() as { user_version: number }).user_version
        : db.exec('PRAGMA ' + sql)
  })
  for (const id of ['source', 'other']) {
    db.prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES(?,?,1,1)').run(id, id)
    mkdirSync(join(state.root, 'projects', id, 'media'), { recursive: true })
  }
})
afterEach(() => {
  db.close()
  rmSync(state.root, { recursive: true, force: true })
})
async function add(name: string, bytes: Buffer, projectId = 'source') {
  const src = join(state.root, name)
  writeFileSync(src, bytes)
  const result = await importMedia(projectId, src)
  if (!result.ok) throw new Error(result.reason)
  return result.asset
}
it.each([
  ['file.txt', Buffer.from('正文：引用'), '正文：引用'],
  ['file.docx', DOCX, DOCX_TEXT]
] as const)(
  'reopens project %s and lazily resolves one asset each time without extra media',
  async (name, bytes, expected) => {
    const asset = await add(name, bytes)
    await add('other.txt', Buffer.from('unrelated'))
    db.close()
    connect()
    const listed = listMedia('source')
    expect(listed).toHaveLength(2)
    expect(listed.every((a) => a.textContent === undefined)).toBe(true)
    for (let n = 0; n < 2; n++) {
      const found = await readProjectFileAssetForReuse('source', asset.id)
      expect(found).toMatchObject({ id: asset.id, path: asset.path, textContent: expected })
      expect(readFileSync(join(state.root, found!.path))).toEqual(bytes)
      expect(listMedia('source')).toHaveLength(2)
    }
  }
)
it('rejects wrong project, forged identifiers, non-file media and deleted project', async () => {
  const asset = await add('reference.txt', Buffer.from('private fixture'))
  const other = await add('other.txt', Buffer.from('other fixture'), 'other')
  const image = await add('fixture.png', Buffer.from('not parsed for file text'))
  expect(await readProjectFileAssetForReuse('source', other.id)).toBeNull()
  expect(await readProjectFileAssetForReuse('other', asset.id)).toBeNull()
  expect(await readProjectFileAssetForReuse('../source', asset.id)).toBeNull()
  expect(await readProjectFileAssetForReuse('source', '../' + asset.id)).toBeNull()
  expect(await readProjectFileAssetForReuse('source', image.id)).toBeNull()
  db.prepare('UPDATE projects SET deleted=1 WHERE id=?').run('source')
  expect(await readProjectFileAssetForReuse('source', asset.id)).toBeNull()
})
it('rejects manipulated database paths and files whose actual size no longer matches', async () => {
  const asset = await add('ref.txt', Buffer.from('fixture'))
  const wrong = await add('foreign.txt', Buffer.from('fixture'), 'other')
  db.prepare('UPDATE media SET path=? WHERE id=?').run(
    'projects/source/media/../../other/media/' + wrong.path.split('/').pop(),
    asset.id
  )
  expect(await readProjectFileAssetForReuse('source', asset.id)).toBeNull()
  db.prepare('UPDATE media SET path=? WHERE id=?').run(asset.path, asset.id)
  writeFileSync(join(state.root, asset.path), 'changed byte length')
  expect(await readProjectFileAssetForReuse('source', asset.id)).toBeNull()
})
it.skipIf(process.platform === 'win32')(
  'rejects a symlink to a same-sized foreign project file before reading',
  async () => {
    const asset = await add('source.txt', Buffer.from('A'))
    const other = await add('other.txt', Buffer.from('B'), 'other')
    rmSync(join(state.root, asset.path))
    symlinkSync(join(state.root, other.path), join(state.root, asset.path), 'file')
    expect(await readProjectFileAssetForReuse('source', asset.id)).toBeNull()
  }
)
it('does not decode over-budget TXT or unsupported document formats', async () => {
  const big = await add('big.txt', Buffer.from('X'))
  const absolute = join(state.root, big.path)
  truncateSync(absolute, 1_048_577)
  db.prepare('UPDATE media SET size_bytes=? WHERE id=?').run(1_048_577, big.id)
  expect(await readProjectFileAssetForReuse('source', big.id)).toMatchObject({
    id: big.id,
    sizeBytes: 1_048_577
  })
  expect((await readProjectFileAssetForReuse('source', big.id))?.textContent).toBeUndefined()
  const unsupported = await add('file.doc', Buffer.from('unparsed legacy'))
  expect(
    (await readProjectFileAssetForReuse('source', unsupported.id))?.textContent
  ).toBeUndefined()
})
