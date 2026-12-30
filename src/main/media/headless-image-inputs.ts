// Cross-project input *reads* for the explicitly submitted headless run only.
// This table is private to the main-process SQLite connection; no renderer/API
// operation can insert a grant. Ordinary project reads and all writes stay scoped.
import { realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { CompositeManifest } from '../../shared/composite/manifest'
import { getDataDir, getDb } from '../store/db'
import { getMediaAsset } from '../store/media.repo'

const scopeRe = /^headless-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/
const ownerRe = /^projects\/([A-Za-z0-9_-]{1,80})\/media\/([^/\\]+)$/
const table = 'temp.headless_declared_image_reads'

/** Only the main-process external dispatcher calls this after reservation.
 * Recovery can reinstall grants from an already verified fixed input receipt.
 * Refuse forged media embedded inside JSON/text and ignore unknown/private ports.
 */
export function bindHeadlessImageInputs(
  runId: string,
  contentHash: string,
  manifest: CompositeManifest,
  entries: readonly { portId: string; value: unknown }[]
): void {
  const scope = 'headless-' + runId
  if (!scopeRe.test(scope)) return
  const db = getDb()
  const grants = new Map<string, string>()
  for (const entry of entries) {
    if (
      !manifest.inputs.some(
        (p) => 'in-' + p.id === entry.portId && (p.type === 'image' || p.type === 'any')
      )
    )
      continue
    const v = entry.value
    if (
      !v ||
      typeof v !== 'object' ||
      !('kind' in v) ||
      v.kind !== 'image' ||
      !('mediaId' in v) ||
      typeof v.mediaId !== 'string'
    )
      continue
    const asset = getMediaAsset(v.mediaId),
      match = asset && ownerRe.exec(asset.path)
    if (
      !asset ||
      asset.kind !== 'image' ||
      !asset.mime.startsWith('image/') ||
      !match ||
      match[2] === '.' ||
      match[2] === '..'
    )
      continue
    grants.set(asset.id, match[1]!)
  }
  if (!grants.size) {
    if (
      db
        .prepare(
          "SELECT 1 FROM sqlite_temp_master WHERE type='table' AND name='headless_declared_image_reads'"
        )
        .get()
    )
      db.prepare(`DELETE FROM ${table} WHERE run_id=?`).run(runId)
    return
  }
  db.exec(
    'CREATE TEMP TABLE IF NOT EXISTS headless_declared_image_reads(run_id TEXT NOT NULL, media_id TEXT NOT NULL, owner TEXT NOT NULL, content_hash TEXT NOT NULL, PRIMARY KEY(run_id,media_id)) WITHOUT ROWID'
  )
  db.transaction(() => {
    db.prepare(
      `DELETE FROM ${table} WHERE NOT EXISTS (SELECT 1 FROM composite_runs r WHERE r.id=run_id AND r.status IN ('accepted','running','waiting-input'))`
    ).run()
    // Never add to an older grant set on re-entry; replace it from this dispatch.
    db.prepare(`DELETE FROM ${table} WHERE run_id=?`).run(runId)
    const add = db.prepare(
      `INSERT INTO ${table}(run_id,media_id,owner,content_hash) VALUES(?,?,?,?)`
    )
    for (const [id, owner] of grants) add.run(runId, id, owner, contentHash)
  })()
}

/** No wildcard scope and no fallback to a global media lookup. A grant never authorizes
 * writing back to its owner. It expires on terminal/wait state or database close.
 */
export function declaredHeadlessImageOwner(scope: string, mediaId: string): string | null {
  const id = scopeRe.exec(scope)?.[1]
  if (!id) return null
  const db = getDb()
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_temp_master WHERE type='table' AND name='headless_declared_image_reads'"
      )
      .get()
  )
    return null
  const row = db
    .prepare(
      `SELECT g.owner FROM ${table} g JOIN composite_runs r ON r.id=g.run_id AND r.content_hash=g.content_hash
    WHERE g.run_id=? AND g.media_id=? AND r.project_id=? AND r.status='running' AND r.instance_node_id IS NULL AND r.parent_run_id IS NULL`
    )
    .get(id, mediaId, scope) as { owner: string } | undefined
  return row?.owner ?? null
}

/** The indexed original must still live in its registered project physically,
 * not merely be lexically below it. No caller-supplied paths are resolved.
 */
export async function canonicalDeclaredImage(owner: string, sourceAbs: string): Promise<string> {
  const root = await realpath(getDataDir()),
    expected = join(root, 'projects', owner, 'media'),
    actual = await realpath(sourceAbs)
  if (resolve(dirname(actual)) !== resolve(expected)) throw Error('输入图片不在其登记的原项目目录')
  return actual
}
