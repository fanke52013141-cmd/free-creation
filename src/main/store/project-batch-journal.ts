import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import type { ProjectFile } from '../../shared/types'
import { getDb } from './db'

interface BatchJournal {
  token: string
  original: ProjectFile
  backup: ProjectFile
}

export function validSnapshot(file: ProjectFile | null, id: string): file is ProjectFile {
  return (
    !!file &&
    file.meta?.id === id &&
    Number.isSafeInteger(file.meta.graphVersion) &&
    file.meta.graphVersion >= 0 &&
    Array.isArray(file.nodes) &&
    Array.isArray(file.edges) &&
    Array.isArray(file.groups)
  )
}

/** No normal .bak rotation: a rejected revision must never become a fallback. */
function replace(path: string, data: unknown): void {
  const temporary = path + '.restore-tmp'
  const body = JSON.stringify(data)
  const fd = openSync(temporary, 'w')
  try {
    writeFileSync(fd, body, 'utf-8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, path)
  if (readFileSync(path, 'utf-8') !== body) throw new Error('PROJECT_BATCH_VERIFY_FAILED')
}

export function stageBatchSnapshot(path: string, token: string, original: ProjectFile): void {
  let backup = original
  if (existsSync(path + '.bak')) {
    try {
      const candidate = JSON.parse(readFileSync(path + '.bak', 'utf-8')) as ProjectFile
      if (validSnapshot(candidate, original.meta.id)) backup = candidate
    } catch {
      // Never preserve a corrupt backup in preference to a verified snapshot.
    }
  }
  replace(path + '.batch-rollback', { token, original, backup })
}

/** Readers in a different process may observe a promoted file while SQLite
 * still exposes the previous transaction. In that interval return the original;
 * malformed journals fail closed rather than exposing a rejected revision.
 */
export function pendingBatch(id: string, path: string): BatchJournal | null {
  const journal = path + '.batch-rollback'
  if (!existsSync(journal)) return null
  let entry: BatchJournal
  try {
    entry = JSON.parse(readFileSync(journal, 'utf-8')) as BatchJournal
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (
    !entry?.token ||
    typeof entry.token !== 'string' ||
    !validSnapshot(entry.original, id) ||
    !validSnapshot(entry.backup, id)
  )
    throw new Error('PROJECT_BATCH_JOURNAL_INVALID')
  const committed = getDb()
    .prepare('SELECT 1 FROM project_batch_commits WHERE project_id=? AND token=?')
    .get(id, entry.token)
  return committed ? null : entry
}

/** Idempotent across failure of either copy. Only the holder of the project's
 * write lock may change these files. Markers are removed last.
 */
export function resolveBatch(id: string, path: string): void {
  const journal = path + '.batch-rollback'
  if (!existsSync(journal)) return
  const entry = pendingBatch(id, path)
  if (entry) {
    replace(path + '.bak', entry.backup)
    replace(path, entry.original)
  }
  unlinkSync(journal)
}
