import { compositeInstanceHasActiveRun } from './composite.repo'
import { readCompositeCanvasBinding } from '../../shared/composite/instance-config'
import { canonicalCompositeJson } from '../../shared/composite/manifest'
import { listArtifactRecipes, saveArtifactRecipe } from './artifact-recipes.repo'
import { copyArtifactRecipe } from '../../shared/artifact-recipe'
// 项目仓库：SQLite 索引 + project.json 图数据（见《技术框架与规范》§9）
import { nanoid } from 'nanoid'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  renameSync,
  linkSync,
  existsSync,
  openSync,
  closeSync,
  fsyncSync,
  unlinkSync,
  statSync,
  lstatSync,
  copyFileSync,
  type Stats
} from 'fs'
import { copyFile, open as openAsync, rename as renameAsync, rm as rmAsync } from 'fs/promises'
import { basename, join } from 'path'
import type { ProjectFile, ProjectMeta } from '../../shared/types'
import type { WorkspaceProfile } from '../../shared/workspace-profile'
import {
  allWorkspaceProfile,
  defaultWorkspaceProfile,
  normalizeWorkspaceProfile
} from '../../shared/workspace-profile'
import { remapMediaReferences } from '../../shared/media-reference-remap'
import {
  GraphVersionConflictError,
  GraphWriteInProgressError
} from '../../shared/graph-snapshot-sync'
import { getDataDir, getDb, getProjectsDir } from './db'
import { acquireProcessLock } from './process-lock'
import { deleteLockedProject } from './project-deletion'
import { validSnapshot, pendingBatch, stageBatchSnapshot, resolveBatch } from './project-batch-journal'
import { ProjectSaveStorageError, type ProjectSavePhase } from './project-save-error'

interface ProjectRow {
  id: string
  name: string
  created_at: number
  updated_at: number
  last_operated_at: number | null
  cover_media_id: string | null
  graph_version: number
}

function rowToMeta(row: ProjectRow): ProjectMeta {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastOperatedAt: row.last_operated_at ?? row.created_at,
    coverMediaId: row.cover_media_id ?? undefined,
    graphVersion: row.graph_version
  }
}

function projectDir(id: string): string {
  return join(getProjectsDir(), id)
}

export function projectJsonPath(id: string): string {
  return join(projectDir(id), 'project.json')
}

const PROJECT_WRITE_LOCK_STALE_MS = 30_000

function acquireProjectFileLock(lockPath: string): number {
  // Age alone cannot prove that a paused writer has exited. New locks record their
  // owner; legacy empty locks retain the conservative 30-second grace period.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx')
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid }), 'utf-8')
        return fd
      } catch (error) {
        closeSync(fd)
        unlinkSync(lockPath)
        throw error
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      try {
        const ageMs = Date.now() - statSync(lockPath).mtimeMs
        if (ageMs >= PROJECT_WRITE_LOCK_STALE_MS && attempt === 0) {
          const contents = readFileSync(lockPath, 'utf-8')
          if (contents.trim()) {
            const owner = JSON.parse(contents) as { pid?: unknown }
            if (!Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0)
              throw new GraphWriteInProgressError()
            try {
              process.kill(owner.pid as number, 0)
              throw new GraphWriteInProgressError()
            } catch (error) {
              // EPERM and all indeterminate probes keep the lock. PID reuse may
              // delay recovery, but must never cause a live writer to be evicted.
              if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
            }
          }
          unlinkSync(lockPath)
          continue
        }
      } catch (lockError) {
        // 若锁刚被持有者删除，下一次循环重新尝试获取；其余错误仍按“写入中”返回。
        if ((lockError as NodeJS.ErrnoException).code === 'ENOENT' && attempt === 0) continue
      }
      throw new GraphWriteInProgressError()
    }
  }
  throw new GraphWriteInProgressError()
}

function acquireProjectWriteLock(id: string, movingDirectory = false, reconcileJournal = true): () => void {
  const lockPath = projectJsonPath(id) + '.write-lock'
  const ownership = acquireProcessLock(`project:${lockPath}`)
  let fd: number
  try {
    fd = acquireProjectFileLock(lockPath)
  } catch (error) {
    ownership.release()
    throw error
  }
  // The exclusive file itself (not an open descriptor) is the compatibility
  // lock. Close it before moving the directory on Windows.
  if (movingDirectory) closeSync(fd)
  const release = (): void => {
    if (!movingDirectory) closeSync(fd)
    ownership.release(() => {
      try {
        if (existsSync(lockPath)) unlinkSync(lockPath)
      } catch {
        // Preserve the legacy file and report occupancy on the next attempt.
      }
    })
  }
  try {
    if (reconcileJournal) resolveBatch(id, projectJsonPath(id))
    return release
  } catch (error) {
    release()
    throw error
  }
}

// 主文件损坏时回退 .bak（保存时每次轮转一份）

// Hot paths (semantic-revision asserts, publication polls, asset reads) re-read
// the same snapshot many times per second. File metadata is only a cache hint,
// not a version proof: IDs and timestamps may repeat. Never use this cache
// to authorize a write. Each reader parses a separate object.
const snapshotTextCache = new Map<string, string>()
const SNAPSHOT_TEXT_CACHE_MAX = 4

function readProjectText(p: string, stat: { ino: number; size: number; mtimeMs: number }): string {
  const key = `${p}|${stat.ino}|${stat.size}|${stat.mtimeMs}`
  const hit = snapshotTextCache.get(key)
  if (hit !== undefined) return hit
  const text = readFileSync(p, 'utf-8')
  if (snapshotTextCache.size >= SNAPSHOT_TEXT_CACHE_MAX) {
    const oldest = snapshotTextCache.keys().next().value
    if (oldest !== undefined) snapshotTextCache.delete(oldest)
  }
  snapshotTextCache.set(key, text)
  return text
}

function invalidateSnapshotText(path: string): void {
  for (const key of snapshotTextCache.keys()) {
    if (key.startsWith(path + '|')) snapshotTextCache.delete(key)
  }
}

type SnapshotReadMode = 'view' | 'mutation'

function snapshotCandidateText(p: string, mode: SnapshotReadMode): string | null {
  // A conflict is normally followed by openProject(): do not redisplay the
  // stale metadata-cache entry that the fresh CAS just contradicted.
  if (mode === 'mutation') invalidateSnapshotText(p)
  let missingOnce = false
  for (let attempt = 0; ; attempt++) {
    let statFound = false
    try {
      const stat = statSync(p)
      statFound = true
      if (!stat.isFile()) {
        if (mode === 'mutation')
          throw new ProjectSaveStorageError('read-snapshot', false, false, null)
        return null
      }
      return mode === 'view' ? readProjectText(p, stat) : readFileSync(p, 'utf-8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (mode === 'view') return null
      if (code === 'ENOENT' && !statFound) {
        if (missingOnce) {
          // Two identical stat errors are not independent evidence of absence.
          let independent: Stats
          try {
            independent = lstatSync(p)
          } catch (check) {
            if ((check as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null
            throw new ProjectSaveStorageError('read-snapshot', false, false, check)
          }
          if (!independent.isFile())
            throw new ProjectSaveStorageError('read-snapshot', false, false, null)
          try {
            return readFileSync(p, 'utf-8')
          } catch (readError) {
            throw new ProjectSaveStorageError('read-snapshot', false, false, readError)
          }
        }
        missingOnce = true
      }
      if (
        attempt === 0 &&
        (code === 'ENOENT' ||
          code === 'EBUSY' ||
          code === 'EINTR' ||
          code === 'EAGAIN' ||
          code === 'EPERM')
      )
        continue
      if (error instanceof ProjectSaveStorageError) throw error
      // Unreadable is not corrupt: a stale .bak cannot authorize writing
      // over a potentially newer primary. Keep the original sanitized cause.
      throw new ProjectSaveStorageError('read-snapshot', false, false, error)
    }
  }
}

function readProjectSnapshot(
  id: string,
  mode: SnapshotReadMode = 'view'
): { file: ProjectFile; fromBackup: boolean; primaryMissing?: boolean } | null {
  const path = projectJsonPath(id)
  try {
    const prior = pendingBatch(id, path)
    if (prior) return { file: prior.original, fromBackup: false }
  } catch {
    return null
  }
  let primaryMissing = false
  for (const p of [path, path + '.bak']) {
    const text = snapshotCandidateText(p, mode)
    if (text === null) {
      if (mode === 'mutation' && p === path) primaryMissing = true
      continue
    }
    try {
      const file = JSON.parse(text) as ProjectFile
      if (!validSnapshot(file, id)) continue
      return { file, fromBackup: p !== path, primaryMissing }
    } catch {
      continue
    }
  }
  return null
}

function readProjectFile(id: string): ProjectFile | null {
  return readProjectSnapshot(id)?.file ?? null
}

// Missing-primary recovery uses a unique staging name. Even if the process
// exits between publication and unlink, no future save opens that inode to truncate it.
function snapshotTempPath(path: string, missing: boolean): string {
  return missing ? path + '.restore-' + nanoid() + '.pending' : path + '.tmp'
}

function failedMissingPrimarySave(
  path: string,
  tmp: string,
  linked: boolean,
  phase: ProjectSavePhase,
  cause: unknown,
  intended: ProjectFile
): ProjectSaveStorageError {
  let rollbackFailed = false
  try {
    if (linked) {
      // A failing index hook or external writer may have replaced/edited the new
      // primary. If ownership/content cannot be proved, preserve all candidates.
      const staged = lstatSync(tmp, { bigint: true }),
        current = lstatSync(path, { bigint: true })
      if (
        !staged.isFile() ||
        !current.isFile() ||
        !staged.ino ||
        staged.dev !== current.dev ||
        staged.ino !== current.ino ||
        readFileSync(path, 'utf-8') !== JSON.stringify(intended)
      )
        throw new Error('RECOVERY_OWNERSHIP_UNPROVEN')
      unlinkSync(path)
    }
    if (phase !== 'write-tmp' || (cause as NodeJS.ErrnoException | null)?.code !== 'EEXIST')
      rmSync(tmp, { force: true })
  } catch {
    rollbackFailed = true
  }
  return new ProjectSaveStorageError(phase, true, rollbackFailed, cause)
}

function cleanupCommittedRecoveryStaging(tmp: string): void {
  // The index already committed. A busy orphan has a unique name and must
  // never convert success to a retry or alias a future writer's project.json.tmp.
  try {
    unlinkSync(tmp)
  } catch {
    /* a recoverable private staging name remains */
  }
}

/** Preserve the verified backup when the main file could not be read. */
function writeProjectSnapshot(
  id: string,
  file: ProjectFile,
  fromBackup: boolean,
  primaryMissing: boolean,
  updateIndex: () => void
): void {
  const path = projectJsonPath(id),
    tmp = snapshotTempPath(path, primaryMissing),
    bak = path + '.bak'
  let exclusiveLinked = false
  let phase: ProjectSavePhase = 'write-tmp'
  try {
    // project.json 是机器读写文件：不带缩进可显著减小体积，
    // 等比降低每次自动保存的 stringify/写盘/回读 parse 成本。
    writeFileSync(
      tmp,
      JSON.stringify(file),
      primaryMissing ? { encoding: 'utf-8', flag: 'wx' } : 'utf-8'
    )
    // Ask the OS to flush the complete pending file before touching either
    // verified snapshot. This is a file barrier, not a power-loss guarantee
    // for the later directory renames or the separate SQLite commit.
    phase = 'flush-tmp'
    const pendingFd = openSync(tmp, 'r+')
    try {
      fsyncSync(pendingFd)
    } finally {
      closeSync(pendingFd)
    }
    phase = 'rotate-bak'
    // A corrupt main must never replace the only verified recovery snapshot.
    if (!fromBackup && existsSync(path)) renameSync(path, bak)
    phase = 'promote-tmp'
    if (primaryMissing) {
      // link is atomic and fails with EEXIST, unlike replacing rename or a preflight exists check.
      linkSync(tmp, path)
      exclusiveLinked = true
    } else renameSync(tmp, path)
    phase = 'update-db'
    updateIndex()
    if (primaryMissing) cleanupCommittedRecoveryStaging(tmp)
  } catch (error) {
    if (primaryMissing)
      throw failedMissingPrimarySave(path, tmp, exclusiveLinked, phase, error, file)
    let rollbackFailed = false
    try {
      // A second storage failure can remove or hide the backup. Never move then
      // delete the only complete promoted file (or the remaining pending file).
      if (
        (phase === 'update-db' || (phase === 'promote-tmp' && !existsSync(path))) &&
        !existsSync(bak)
      )
        throw new Error('PROJECT_BACKUP_UNAVAILABLE')
      if (phase === 'update-db' && existsSync(path)) renameSync(path, tmp)
      if (phase !== 'write-tmp' && !existsSync(path) && existsSync(bak)) {
        if (fromBackup) copyFileSync(bak, path)
        else renameSync(bak, path)
      }
      if (existsSync(tmp)) rmSync(tmp, { force: true })
    } catch {
      // Keep all remaining candidates if rollback itself cannot write.
      rollbackFailed = true
    }
    throw new ProjectSaveStorageError(phase, fromBackup, rollbackFailed, error)
  } finally {
    invalidateSnapshotText(path)
    invalidateSnapshotText(bak)
  }
}

/**
 * 异步快照落盘（与 writeProjectSnapshot 保持 100% 相同的阶段顺序、fsync 屏障、
 * .bak 轮转保护与精确回滚语义），把大文件写盘与 fsync 放到 libuv 线程池执行，
 * 避免 200+/500+ 节点大画布保存时阻塞 Electron 主进程事件循环。
 */
async function writeProjectSnapshotAsync(
  id: string,
  file: ProjectFile,
  fromBackup: boolean,
  primaryMissing: boolean,
  updateIndex: () => void
): Promise<void> {
  const path = projectJsonPath(id)
  const tmp = snapshotTempPath(path, primaryMissing)
  const bak = path + '.bak'
  let exclusiveLinked = false
  let phase: ProjectSavePhase = 'write-tmp'
  try {
    const encoded = JSON.stringify(file)
    const fh = await openAsync(tmp, primaryMissing ? 'wx' : 'w')
    try {
      await fh.writeFile(encoded, 'utf-8')
      phase = 'flush-tmp'
      await fh.sync()
    } finally {
      await fh.close()
    }
    phase = 'rotate-bak'
    if (!fromBackup && existsSync(path)) await renameAsync(path, bak)
    phase = 'promote-tmp'
    if (primaryMissing) {
      // Metadata-only exclusive publication under the normal writer lock.
      linkSync(tmp, path)
      exclusiveLinked = true
    } else await renameAsync(tmp, path)
    phase = 'update-db'
    updateIndex()
    if (primaryMissing) cleanupCommittedRecoveryStaging(tmp)
  } catch (error) {
    if (primaryMissing)
      throw failedMissingPrimarySave(path, tmp, exclusiveLinked, phase, error, file)
    let rollbackFailed = false
    try {
      if (
        (phase === 'update-db' || (phase === 'promote-tmp' && !existsSync(path))) &&
        !existsSync(bak)
      )
        throw new Error('PROJECT_BACKUP_UNAVAILABLE')
      if (phase === 'update-db' && existsSync(path)) await renameAsync(path, tmp)
      if (phase !== 'write-tmp' && !existsSync(path) && existsSync(bak)) {
        if (fromBackup) await copyFile(bak, path)
        else await renameAsync(bak, path)
      }
      if (existsSync(tmp)) await rmAsync(tmp, { force: true })
    } catch {
      rollbackFailed = true
    }
    throw new ProjectSaveStorageError(phase, fromBackup, rollbackFailed, error)
  } finally {
    invalidateSnapshotText(path)
    invalidateSnapshotText(bak)
  }
}

export function listProjects(): ProjectMeta[] {
  const rows = getDb()
    .prepare('SELECT * FROM projects WHERE deleted = 0 ORDER BY created_at DESC')
    .all() as ProjectRow[]
  return rows.map(rowToMeta)
}

/** Only a user-facing operation advances recency. Snapshot write-back never does. */
export function markProjectOperated(id: string, now = Date.now()): number {
  getDb().prepare(`UPDATE projects SET last_operated_at = MAX(COALESCE(last_operated_at, created_at), ?)
    WHERE id = ? AND deleted = 0`).run(now, id)
  return now
}

export function createProject(
  name: string,
  workspaceProfile?: WorkspaceProfile,
  reservedId?: string
): ProjectMeta {
  const id = reservedId ?? nanoid(12)
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('INVALID_PROJECT_ID')
  if (getProject(id) || existsSync(projectDir(id)) ||
      getDb().prepare('SELECT 1 FROM project_deletions WHERE project_id=?').get(id))
    throw new Error('PROJECT_ALREADY_EXISTS')
  const now = Date.now()
  // 未显式给节点可见集时，与 GUI「新建项目」保持同一默认（预设 all = 全部可创建节点）。
  // 此前这里落到 general 预设（24 类），导致外部 project.create 建的项目打开后
  // 调色板缺少裁剪/拆分/截取/音色设计等节点，被误认为功能缺失。
  const profile = workspaceProfile
    ? normalizeWorkspaceProfile(workspaceProfile)
    : allWorkspaceProfile()
  if (!profile) throw new Error('工作台节点配置无效')
  mkdirSync(join(projectDir(id), 'media'), { recursive: true })

  const file: ProjectFile = {
    version: 1,
    meta: { id, name, createdAt: now, updatedAt: now, graphVersion: 0 },
    nodes: [],
    edges: [],
    groups: [],
    workspaceProfile: profile
  }
  writeFileSync(projectJsonPath(id), JSON.stringify(file, null, 2), 'utf-8')

  getDb()
    .prepare(
      'INSERT INTO projects (id, name, created_at, updated_at, graph_version) VALUES (?, ?, ?, ?, 0)'
    )
    .run(id, name, now, now)

  return { id, name, createdAt: now, updatedAt: now, graphVersion: 0 }
}

/** Update only workspace visibility without advancing the graph's optimistic-lock version. */
export function saveWorkspaceProfile(id: string, value: WorkspaceProfile): ProjectMeta | null {
  const profile = normalizeWorkspaceProfile(value)
  if (!profile) throw new Error('工作台节点配置无效')
  if (!getProject(id)) return null
  const releaseLock = acquireProjectWriteLock(id)
  try {
    const meta = getProject(id)
    const loaded = readProjectSnapshot(id, 'mutation')
    const file = loaded?.file
    if (!meta) return null
    if (!loaded || !file) throw new ProjectSaveStorageError('read-snapshot', false, false, null)
    const now = Date.now()
    file.workspaceProfile = profile
    file.meta = { ...file.meta, updatedAt: now }
    writeProjectSnapshot(id, file, loaded.fromBackup, !!loaded.primaryMissing, () => {
      getDb().prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, id)
    })
    return getProject(id)
  } finally {
    releaseLock()
  }
}

interface CloneMediaRow {
  id: string
  kind: string
  mime: string
  path: string
  size_bytes: number
  width: number | null
  height: number | null
  duration_sec: number | null
  name: string | null
}

function stopRunningClonedJobs(value: unknown, now: number): unknown {
  if (Array.isArray(value)) return value.map((item) => stopRunningClonedJobs(item, now))
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value
    try {
      const parsed = JSON.parse(value) as unknown
      const stopped = stopRunningClonedJobs(parsed, now)
      return JSON.stringify(stopped) === JSON.stringify(parsed) ? value : JSON.stringify(stopped)
    } catch {
      return value
    }
  }
  if (!value || typeof value !== 'object') return value
  const output: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'nodeRun' && child && typeof child === 'object') {
      const record = child as Record<string, unknown>
      output[key] =
        record.status === 'running'
          ? {
              ...record,
              status: 'cancelled',
              finishedAt: now,
              error: { phase: 'execution', reason: '项目副本不会继续源项目中的运行任务' }
            }
          : child
    } else {
      output[key] = stopRunningClonedJobs(child, now)
    }
  }
  return output
}

function freshCloneEntityId(value: string): string {
  const separator = value.indexOf(':')
  return separator > 0 ? `${value.slice(0, separator)}:${nanoid(12)}` : nanoid(12)
}

function cloneEntityIdMap(file: ProjectFile, newProjectId: string): Map<string, string> {
  const ids = new Map<string, string>([[file.meta.id, newProjectId]])
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value && !ids.has(value))
      ids.set(value, freshCloneEntityId(value))
  }
  file.nodes.forEach((node) => add(node.id))
  file.edges.forEach((edge) => add(edge.id))
  file.groups.forEach((group) => add(group.id))

  const snapshot = file.tldrawSnapshot
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return ids
  const store = (snapshot as { store?: unknown }).store
  if (!store || typeof store !== 'object' || Array.isArray(store)) return ids
  for (const [key, raw] of Object.entries(store as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const record = raw as { typeName?: unknown; id?: unknown }
    if (
      record.typeName === 'shape' ||
      record.typeName === 'binding' ||
      record.typeName === 'asset'
    ) {
      add(typeof record.id === 'string' ? record.id : key)
    }
  }
  // Page IDs (and their derived camera/instance-page-state IDs) are scoped to
  // each independent tldraw Store, not shared project entities. Preserve them.
  // Renaming the initial page when loading a clone into an already-mounted
  // tldraw 4.5.12 Editor leaves computed current-page state invalid and crashes
  // selection / rendering / disposal. Nodes, bindings and assets still get
  // fresh IDs, and every project media row/path is independently copied.
  return ids
}

/** Clone a complete, independent project snapshot and remap every project media reference. */
export function cloneProject(sourceId: string, requestedName: string): ProjectMeta {
  const sourceMeta = getProject(sourceId)
  if (!sourceMeta) throw new Error('源项目不存在')
  const sourceFile = readProjectFile(sourceId)
  if (!sourceFile) throw new Error('源项目不存在或项目文件损坏')
  const name = requestedName.trim().slice(0, 120)
  if (!name) throw new Error('项目名称不能为空')

  const id = nanoid(12)
  const now = Date.now()
  const finalDir = projectDir(id)
  const stagingDir = join(getProjectsDir(), `${id}.cloning`)
  if (existsSync(finalDir) || existsSync(stagingDir)) throw new Error('项目 ID 冲突，请重试')
  const stagingMediaDir = join(stagingDir, 'media')
  // 前缀范围查询走 idx_media_path（与 listMedia 同口径）。
  const clonePrefix = `projects/${sourceId}/media/`
  const cloneUpper =
    clonePrefix.slice(0, -1) + String.fromCharCode(clonePrefix.charCodeAt(clonePrefix.length - 1) + 1)
  const rows = getDb()
    .prepare(
      `SELECT id, kind, mime, path, size_bytes, width, height, duration_sec, name
       FROM media WHERE path >= ? AND path < ? ORDER BY created_at ASC`
    )
    .all(clonePrefix, cloneUpper) as CloneMediaRow[]
  const ids = new Map<string, string>()
  const paths = new Map<string, string>()
  const clonedRows: Array<CloneMediaRow & { newId: string; newPath: string }> = []

  mkdirSync(stagingMediaDir, { recursive: true })
  try {
    const dataRoot = getDataDir()
    for (const row of rows) {
      const normalized = row.path.replace(/\\/g, '/')
      const sourcePrefix = `projects/${sourceId}/media/`
      if (!normalized.startsWith(sourcePrefix)) throw new Error(`源项目媒体路径非法：${row.path}`)
      const fileName = normalized.slice(sourcePrefix.length)
      if (!fileName || fileName.includes('/') || fileName.includes('..')) {
        throw new Error(`源项目媒体路径非法：${row.path}`)
      }
      const sourcePath = join(dataRoot, 'projects', sourceId, 'media', fileName)
      if (!existsSync(sourcePath)) throw new Error(`项目媒体文件缺失：${fileName}`)
      const sourceStats = lstatSync(sourcePath)
      if (!sourceStats.isFile() || sourceStats.isSymbolicLink())
        throw new Error(`项目媒体文件类型无效：${fileName}`)
      const actualBytes = sourceStats.size
      if (actualBytes !== row.size_bytes) throw new Error(`项目媒体文件大小异常：${fileName}`)
      const newId = nanoid(10)
      const dot = fileName.lastIndexOf('.')
      const ext = dot > 0 ? fileName.slice(dot) : ''
      const newPath = `projects/${id}/media/${newId}${ext}`
      copyFileSync(sourcePath, join(stagingMediaDir, `${newId}${ext}`))
      ids.set(row.id, newId)
      paths.set(row.path, newPath)
      clonedRows.push({ ...row, newId, newPath })
    }

    const entityIds = cloneEntityIdMap(sourceFile, id)
    for (const [oldId, newId] of ids) entityIds.set(oldId, newId)
    const remappedFile = remapMediaReferences(sourceFile, { ids: entityIds, paths }) as ProjectFile
    if (remappedFile.tldrawSnapshot && typeof remappedFile.tldrawSnapshot === 'object') {
      const snapshot = remappedFile.tldrawSnapshot as { store?: unknown }
      if (snapshot.store && typeof snapshot.store === 'object' && !Array.isArray(snapshot.store)) {
        const store: Record<string, unknown> = {}
        for (const [key, record] of Object.entries(snapshot.store as Record<string, unknown>)) {
          store[entityIds.get(key) ?? key] = record
        }
        snapshot.store = store
      }
    }
    const clonedFile = stopRunningClonedJobs(remappedFile, now) as ProjectFile
    clonedFile.meta = {
      ...clonedFile.meta,
      id,
      name,
      createdAt: now,
      updatedAt: now,
      graphVersion: 0,
      ...(sourceFile.meta.coverMediaId && ids.has(sourceFile.meta.coverMediaId)
        ? { coverMediaId: ids.get(sourceFile.meta.coverMediaId) }
        : { coverMediaId: undefined })
    }
    writeFileSync(join(stagingDir, 'project.json'), JSON.stringify(clonedFile, null, 2), 'utf-8')

    const database = getDb()
    const usageRows = database
      .prepare(
        `SELECT resource_id, revision_id, component_ids_json, project_media_ids_json,
        materialized_node_ids_json, created_at, last_used_at
       FROM library_usages WHERE project_id = ?`
      )
      .all(sourceId) as Array<{
      resource_id: string
      revision_id: string
      component_ids_json: string
      project_media_ids_json: string
      materialized_node_ids_json: string
      created_at: number
      last_used_at: number
    }>
    const insertProject = database.prepare(
      `INSERT INTO projects (id, name, created_at, updated_at, cover_media_id, graph_version)
       VALUES (?, ?, ?, ?, ?, 0)`
    )
    const insertMedia = database.prepare(
      `INSERT INTO media (id, kind, mime, path, size_bytes, width, height, duration_sec, created_at, name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    const insertUsage = database.prepare(
      `INSERT INTO library_usages
        (id, project_id, resource_id, revision_id, component_ids_json,
         project_media_ids_json, materialized_node_ids_json, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    // Publish the complete directory before exposing its project row. If the process exits
    // between the rename and DB commit, this leaves only an unlisted directory that can be
    // recovered or cleaned later, never a visible project with missing files.
    renameSync(stagingDir, finalDir)
    database.transaction(() => {
      insertProject.run(
        id,
        name,
        now,
        now,
        sourceMeta.coverMediaId ? (ids.get(sourceMeta.coverMediaId) ?? null) : null
      )
      for (const row of clonedRows) {
        insertMedia.run(
          row.newId,
          row.kind,
          row.mime,
          row.newPath,
          row.size_bytes,
          row.width,
          row.height,
          row.duration_sec,
          now,
          row.name ?? basename(row.newPath)
        )
      }
      for (const recipe of listArtifactRecipes(sourceId)) {
        const targetMediaId = ids.get(recipe.mediaId)
        if (targetMediaId)
          saveArtifactRecipe(copyArtifactRecipe(recipe, id, targetMediaId, entityIds, paths))
      }
      for (const row of usageRows) {
        const remapJsonIds = (value: string): string => {
          try {
            const parsed: unknown = JSON.parse(value)
            if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string'))
              throw new Error('资源使用记录必须是标识数组')
            return JSON.stringify(parsed.map((item) => entityIds.get(item) ?? item))
          } catch {
            throw new Error('资源使用记录损坏，无法复制项目')
          }
        }
        insertUsage.run(
          nanoid(12),
          id,
          row.resource_id,
          row.revision_id,
          row.component_ids_json,
          remapJsonIds(row.project_media_ids_json),
          remapJsonIds(row.materialized_node_ids_json),
          now,
          now
        )
      }
    })()
  } catch (error) {
    if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true })
    if (existsSync(finalDir)) rmSync(finalDir, { recursive: true, force: true })
    throw error
  }
  return getProject(id) ?? { id, name, createdAt: now, updatedAt: now, graphVersion: 0 }
}

export function renameProject(id: string, name: string): ProjectMeta | null {
  const now = Date.now()
  const result = getDb()
    .prepare('UPDATE projects SET name = ?, updated_at = ?, last_operated_at = ? WHERE id = ? AND deleted = 0')
    .run(name, now, now, id)
  if (result.changes === 0) return null
  return getProject(id)
}

/** Versioned closed-project metadata mutation; shares the normal snapshot transaction. */
export function renameProjectAtVersion(
  id: string,
  name: string,
  expectedGraphVersion: number
): ProjectMeta | null {
  return withProjectVersionLock(id, expectedGraphVersion, (file, fromBackup, primaryMissing) => {
    const now = Date.now()
    file.meta = { ...file.meta, name, updatedAt: now, graphVersion: file.meta.graphVersion + 1 }
    writeProjectSnapshot(id, file, fromBackup, primaryMissing, () => {
      getDb()
        .prepare('UPDATE projects SET name=?,updated_at=?,last_operated_at=?,graph_version=? WHERE id=?')
        .run(name, now, now, file.meta.graphVersion, id)
    })
    return getProject(id)
  })
}

/** Export and metadata writes use the same exclusive cross-process lock as normal saves. */
export function withProjectVersionLock<T>(
  id: string,
  expectedGraphVersion: number,
  action: (file: ProjectFile, fromBackup: boolean, primaryMissing: boolean) => T
): T | null {
  if (!getProject(id)) return null
  const release = acquireProjectWriteLock(id)
  try {
    const loaded = readProjectSnapshot(id, 'mutation')
    if (!loaded) throw new ProjectSaveStorageError('read-snapshot', false, false, null)
    if (loaded.file.meta.graphVersion !== expectedGraphVersion)
      throw new GraphVersionConflictError(expectedGraphVersion, loaded.file.meta.graphVersion)
    return action(loaded.file, loaded.fromBackup, !!loaded.primaryMissing)
  } finally {
    release()
  }
}

export function deleteProject(id: string, verify: () => void = () => undefined): boolean {
  if (!getProject(id)) return false
  const release = acquireProjectWriteLock(id, true)
  try {
    // Emergency saves use an independent copy while a normal save is busy.
    // Deletion needs exclusive access to both, not just to project.json.
    const copies = acquireProcessLock('project-recovery:' + id)
    try {
      deleteLockedProject(id, verify)
      return true
    } finally {
      copies.release()
    }
  } finally {
    release()
  }
}

export function getProject(id: string): ProjectMeta | null {
  const row = getDb().prepare('SELECT * FROM projects WHERE id = ? AND deleted = 0').get(id) as
    ProjectRow | undefined
  return row ? rowToMeta(row) : null
}

/** Read-only presence and identity check: unlike openProject, never reconcile the index. */
export function hasSavedProjectSnapshot(id: string): boolean {
  return getProject(id)?.id === id && readProjectSnapshot(id)?.file.meta.id === id
}

export function openProject(id: string): ProjectFile | null {
  const meta = getProject(id)
  if (!meta) return null
  const file = readProjectFile(id)
  if (!file) return null
  // 读盘即迁移工作台节点可见集：项目里保存的是创建/上次设置时的节点快照，
  // 新版本发布的节点（如 2026-11-02 的 timeline）不在其中；不归一化就永远进不了创建面板。
  // 没有 workspaceProfile 的旧项目保持 undefined（= 显示全部当前可创建节点）。
  if (file.workspaceProfile !== undefined) {
    file.workspaceProfile = normalizeWorkspaceProfile(file.workspaceProfile) ?? defaultWorkspaceProfile()
  }
  // graphVersion 以 project.json 为准：json 是图数据的唯一事实源。外部写入
  // （CLI / 脚本 / 手工迁移）只改 json 不动 SQLite；若用 DB 的旧版本号打开，
  // 渲染进程的乐观锁（expectedGraphVersion）会与磁盘永久错位，每次保存都
  // REVISION_CONFLICT → 重载 → 再冲突，编辑永远无法落盘。这里检测到错位就
  // 以 json 校准 DB 行（只推进版本与时间，不动名称等用户字段）。
  if (file.meta.graphVersion !== meta.graphVersion) {
    try {
      getDb()
        .prepare('UPDATE projects SET graph_version = ?, updated_at = ? WHERE id = ?')
        .run(file.meta.graphVersion, Math.max(meta.updatedAt, file.meta.updatedAt), id)
    } catch {
      // DB 校准失败不阻塞打开：最坏情况是外部写入方再次出现版本错位，由
      // 乐观锁兜底（文件不会被覆盖）。
    }
    file.meta = {
      ...meta,
      graphVersion: file.meta.graphVersion,
      updatedAt: Math.max(meta.updatedAt, file.meta.updatedAt)
    }
    return file
  }
  file.meta = meta
  return file
}

/** A revision acknowledgement is a publication proof, not a recovery read.
 * Never reconcile SQLite from a promoted-but-uncommitted primary, accept a
 * backup, or observe either side of an unfinished project batch as final.
 * Ordinary openProject retains its independent user-facing recovery behavior.
 */
export function readStageRevisionProject(id: string): ProjectFile | null {
  return readStrictStagePrimary(id, false)
}

function readStrictStagePrimary(id: string, ownWriteLock: boolean): ProjectFile | null {
  try {
    const path = projectJsonPath(id)
    const writing = (): boolean =>
      (!ownWriteLock && existsSync(path + '.write-lock')) || existsSync(path + '.batch-rollback')
    if (writing()) return null
    const meta = getProject(id)
    if (!meta) return null
    // Bypass the normal recovery/text cache; this must be the current primary.
    const before = lstatSync(path)
    if (!before.isFile()) return null
    const file = JSON.parse(readFileSync(path, 'utf-8')) as ProjectFile
    const after = lstatSync(path)
    if (
      !after.isFile() ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      !validSnapshot(file, id) ||
      file.meta.graphVersion !== meta.graphVersion ||
      getProject(id)?.graphVersion !== file.meta.graphVersion ||
      writing()
    )
      return null
    return file
  } catch {
    // Missing, unreadable, corrupt and in-progress primaries are not proof.
    return null
  }
}

/** Saved-method admission: take the same file lock as an ordinary save, then a
 * SQLite writer reservation. Never hold either across model work or async UI.
 * Unlike ordinary reads, an unresolved journal, backup, non-regular primary or
 * mismatching DB graph version cannot attest to the chosen method version. */
export function withPinnedMethodProject<T>(
  id: string,
  expectedGraphVersion: number,
  action: (file: ProjectFile) => T
): T | null {
  if (!getProject(id)) return null
  // An admission is not a recovery action: the journal may have appeared after
  // the initial strict read. Preserve it and let the locked primary check refuse.
  const release = acquireProjectWriteLock(id, false, false)
  try {
    return getDb().transaction(() => {
      const current = readStrictStagePrimary(id, true)
      if (!current || current.meta.graphVersion !== expectedGraphVersion) return null
      return action(current)
    }).immediate()
  } finally {
    release()
  }
}

/**
 * Destructive reference checks must not treat backup fallback as the latest graph.
 * Pending batch journals still expose the correct side of their transaction.
 */
export function inspectProjectForCompositeMutation(id: string): ProjectFile | null {
  try {
    const snapshot = readProjectSnapshot(id, 'mutation')
    return snapshot && !snapshot.fromBackup ? snapshot.file : null
  } catch (error) {
    if (error instanceof ProjectSaveStorageError) return null
    throw error
  }
}

/** The physical original, not openProject's fallback/reconciled view. Never
 * clear a pending journal as part of claiming a proved rollback. Capture the
 * same lock as a writer so partial writes and index races cannot pass. */
export function captureProjectRollbackWitness(id: string, graphVersion: number): string | null {
  let release: (() => void) | undefined
  let releaseRecovery: (() => void) | undefined
  const stat = (p: string): Stats | undefined => {
    try { return lstatSync(p) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
  try {
    // The same order as recovery-copy application and project deletion.
    release = acquireProjectWriteLock(id, false, false)
    const recovery = acquireProcessLock('project-recovery:' + id)
    releaseRecovery = () => recovery.release()
    const path = projectJsonPath(id)
    const unsettled = ['.batch-rollback', '.restore-tmp', '.bak.restore-tmp',
      '.batch-rollback.restore-tmp', '.local-recovery', '.local-recovery.tmp']
    if (unsettled.some(suffix => !!stat(path + suffix))) return null
    // A directory at the temporary-file path can be the actual write failure
    // (never a promotable snapshot). A surviving file/symlink is not proof of
    // a settled rollback and must remain unknown, not a known refusal.
    const pending = stat(path + '.tmp')
    if (pending && (!pending.isDirectory() || pending.isSymbolicLink())) return null
    const main = stat(path)
    if (!main?.isFile() || main.isSymbolicLink()) return null
    const bytes = readFileSync(path)
    const file = JSON.parse(bytes.toString('utf-8')) as ProjectFile
    const index = getDb().prepare(`SELECT p.*, b.token AS rollback_commit_token FROM projects p
      LEFT JOIN project_batch_commits b ON b.project_id=p.id WHERE p.id=? AND p.deleted=0`).get(id) as (ProjectRow & { rollback_commit_token: string | null }) | undefined
    if (!validSnapshot(file, id) || file.meta.graphVersion !== graphVersion ||
        index?.graph_version !== graphVersion) return null
    const backup = stat(path + '.bak')
    if (backup && (!backup.isFile() || backup.isSymbolicLink())) return null
    const backupBytes = backup ? readFileSync(path + '.bak') : undefined
    if (backupBytes && !validSnapshot(JSON.parse(backupBytes.toString('utf-8')) as ProjectFile, id)) return null
    const digest = (input: Buffer): string => createHash('sha256').update(input).digest('hex')
    return digest(Buffer.from(JSON.stringify([digest(bytes), backupBytes ? digest(backupBytes) : null, index])))
  } catch {
    return null
  } finally {
    try { releaseRecovery?.() } finally { release?.() }
  }
}

/**
 * 保存项目（图写入事务）。
 *
 * - expectedGraphVersion 提供原子乐观锁：以 project.json 内的 meta.graphVersion
 *   为准在同一同步代码块内完成"读取-校验-写入"，关闭服务层先读后写的竞态窗口。
 *   不匹配时抛 GraphVersionConflictError，文件保持原样。
 * - 写入顺序：tmp → fsync 并关闭 → 旧文件转 .bak → tmp 转正 → SQLite 更新。
 *   回滚按失败阶段精确撤销：tmp 写入/刷盘失败只清 tmp；轮转失败不动主文件；转正/SQLite 失败才用
 *   .bak 恢复主文件。任何情况下都不会删除主文件上唯一有效的数据。
 */
export function saveProject(input: {
  id: string
  tldrawSnapshot?: unknown
  graph?: { nodes: unknown[]; edges: unknown[]; groups: unknown[] }
  expectedGraphVersion?: number
}): { graphVersion: number } | null {
  // project.json 的 rename 是原子的，但“读取版本 → 校验 → 写入”不是跨进程原子。
  // 桌面保存与隔离验收可运行在独立 Electron 进程，所以用同目录的排他锁把整个临界区
  // 包起来。锁文件只在写入期间存在；异常路径也必须释放，避免永久阻塞。
  const releaseLock = acquireProjectWriteLock(input.id)

  try {
    return saveProjectUnlocked(input)
  } finally {
    releaseLock()
  }
}


/** History restore shares the normal project lock and temp/backup promotion.
 * The durable checkpoint is written before any project file change.
 */
export function saveProjectRestore(
  input: { id: string; expectedGraphVersion: number; tldrawSnapshot: unknown; graph: {
    nodes: unknown[]; edges: unknown[]; groups: unknown[]
  } },
  prepare: (before: ProjectFile) => void,
  verify: (after: ProjectFile) => void
): { graphVersion: number } | null {
  return withProjectVersionLock(input.id, input.expectedGraphVersion, (before, fromBackup) => {
    if (fromBackup) throw new ProjectSaveStorageError('read-snapshot', true, false, null)
    prepare(before)
    return saveProjectUnlocked(input, (expected) => {
      const actual = readProjectSnapshot(input.id, 'mutation')
      if (!actual || actual.fromBackup || actual.file.meta.graphVersion !== expected.meta.graphVersion)
        throw new ProjectSaveStorageError('update-db', false, false, null)
      verify(actual.file)
    })
  })
}

/** Hold every affected project's normal write lock through the batch and rollback. */
export function saveProjectGraphBatch(
  changes: readonly {
    id: string
    expectedGraphVersion: number
    tldrawSnapshot: unknown
    graph: Pick<ProjectFile, 'nodes' | 'edges' | 'groups'>
  }[],
  finalize: () => void
): void {
  const ordered = [...changes].sort((left, right) => left.id.localeCompare(right.id))
  const releases: Array<() => void> = []
  const original = new Map<string, ProjectFile>()
  const staged: string[] = []
  const token = nanoid()
  const db = getDb()
  try {
    for (const change of ordered) {
      if (original.has(change.id)) throw new Error('DUPLICATE_PROJECT_IN_BATCH')
      releases.push(acquireProjectWriteLock(change.id))
      const loaded = readProjectSnapshot(change.id, 'mutation')
      if (!loaded) throw new ProjectSaveStorageError('read-snapshot', false, false, null)
      if (loaded.file.meta.graphVersion !== change.expectedGraphVersion)
        throw new GraphVersionConflictError(change.expectedGraphVersion, loaded.file.meta.graphVersion)
      original.set(change.id, loaded.file)
    }
    try {
      if (db.inTransaction) throw new Error('PROJECT_BATCH_NESTED_TRANSACTION')
      for (const [id, file] of original) {
        staged.push(id)
        stageBatchSnapshot(projectJsonPath(id), token, file)
      }
      db.transaction(() => {
        const commit = db.prepare(
          'INSERT INTO project_batch_commits (project_id,token) VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET token=excluded.token'
        )
        for (const change of ordered) {
          // Visible here, but only visible to another connection after finalize commits.
          commit.run(change.id, token)
          if (!saveProjectUnlocked(change)) throw new Error('PROJECT_NOT_FOUND_DURING_BATCH')
        }
        finalize()
      }).immediate()
    } catch (error) {
      let rollbackFailed = false
      for (const id of staged.reverse()) {
        try {
          resolveBatch(id, projectJsonPath(id))
        } catch {
          rollbackFailed = true
        }
      }
      if (rollbackFailed) throw new Error('PROJECT_BATCH_ROLLBACK_FAILED', { cause: error })
      throw error
    }
    for (const id of staged) {
      try {
        resolveBatch(id, projectJsonPath(id))
      } catch {
        // SQL committed. Retry sidecar removal under the next write lock;
        // never report a committed batch as failed or rotate files again.
      }
    }
  } finally {
    for (const release of releases.reverse()) release()
  }
}

// V07: the renderer may still be idle when a durable run has already claimed its
// pinned binding. Detect binding changes, not unrelated edits to a busy instance.
function changedCompositeBindings(before: ProjectFile['nodes'], after?: unknown[]): string[] {
  if (!after) return []
  const composites = before.filter((n) => n.type === 'composite')
  if (!composites.length) return []
  const old = new Map(composites.map((n) => [n.id, n]))
  const result: string[] = []
  for (const n of after as ProjectFile['nodes']) {
    const prev = n.type === 'composite' ? old.get(n.id) : undefined
    if (!prev) continue
    const config = (node: typeof n): string | undefined =>
      typeof node.params?.config === 'string' ? node.params.config : undefined
    const previousConfig = config(prev)
    const nextConfig = config(n)
    // A nonempty explicit config is authoritative; its renderer cache is not.
    if (previousConfig === nextConfig && previousConfig?.trim() && !/^\{\s*\}$/.test(previousConfig.trim())) continue
    const a = readCompositeCanvasBinding(previousConfig, prev.meta)
    const b = readCompositeCanvasBinding(nextConfig, n.meta)
    const key = (binding: typeof a): string =>
      binding?.kind === 'inline'
        ? 'inline:' + canonicalCompositeJson(binding.manifest)
        : JSON.stringify(binding?.ref ?? null)
    if (key(a) !== key(b)) result.push(n.id)
  }
  return result
}

function assertPinnedBindingsAvailable(projectId: string, ids: readonly string[]): void {
  for (const nodeId of ids) {
    if (compositeInstanceHasActiveRun(projectId, nodeId)) throw new Error('COMPOSITE_INSTANCE_BUSY')
  }
}

/** Keep a version change invisible until BOTH its file and its admission check commit.
 * Reuse the batch journal's original snapshot and durable commit marker. Plain edits
 * deliberately retain their original hard-crash semantics (the last promoted file).
 * An enclosing batch already owns its own journal and transaction. */
function stageRebinding(id: string, rebindings: readonly string[], original: ProjectFile): string | null {
  if (!rebindings.length || getDb().inTransaction) return null
  const token = nanoid()
  stageBatchSnapshot(projectJsonPath(id), token, original)
  return token
}

function finishRebinding(id: string, token: string | null, committed: boolean): void {
  if (!token) return
  try {
    resolveBatch(id, projectJsonPath(id))
  } catch (error) {
    // A committed snapshot remains readable and the next writer retries cleanup.
    // Incomplete rollback is never reported as a successful save.
    if (!committed) throw new ProjectSaveStorageError('update-db', false, true, error)
  }
}

function commitGraphIndex(id: string, now: number, nextVersion: number, rebindings: readonly string[],
  token: string | null, verify?: () => void): void {
  const db = getDb()
  const update = (): void => {
    assertPinnedBindingsAvailable(id, rebindings)
    if (token) db.prepare(
      'INSERT INTO project_batch_commits(project_id,token) VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET token=excluded.token'
    ).run(id,token)
    verify?.()
    db.prepare('UPDATE projects SET updated_at = ?, graph_version = ? WHERE id = ?').run(now, nextVersion, id)
  }
  if (!rebindings.length || db.inTransaction) update()
  else db.transaction(update).immediate()
}

function saveProjectUnlocked(input: {
  id: string
  tldrawSnapshot?: unknown
  graph?: { nodes: unknown[]; edges: unknown[]; groups: unknown[] }
  expectedGraphVersion?: number
}, verify?: (file: ProjectFile) => void): { graphVersion: number } | null {
  const meta = getProject(input.id)
  if (!meta) return null

  const loaded = readProjectSnapshot(input.id, 'mutation')
  if (!loaded) throw new ProjectSaveStorageError('read-snapshot', false, false, null)
  const file = loaded.file

  if (
    input.expectedGraphVersion !== undefined &&
    file.meta.graphVersion !== input.expectedGraphVersion
  ) {
    throw new GraphVersionConflictError(input.expectedGraphVersion, file.meta.graphVersion)
  }

  const rebindings = changedCompositeBindings(file.nodes, input.graph?.nodes)
  assertPinnedBindingsAvailable(input.id, rebindings)
  const token = stageRebinding(input.id, rebindings, file)
  if (input.tldrawSnapshot !== undefined) file.tldrawSnapshot = input.tldrawSnapshot
  // 顺手把工作台可见集归一化后落盘：打开旧项目时内存里已经迁移过，这里保证下一次
  // 保存会把「补入的新节点 + 节点集版本号」写回文件，而不是永远停在旧快照上。
  if (file.workspaceProfile !== undefined) {
    file.workspaceProfile =
      normalizeWorkspaceProfile(file.workspaceProfile) ?? defaultWorkspaceProfile()
  }
  if (input.graph) {
    file.nodes = input.graph.nodes as ProjectFile['nodes']
    file.edges = input.graph.edges as ProjectFile['edges']
    file.groups = input.graph.groups as ProjectFile['groups']
  }

  const nextVersion = file.meta.graphVersion + 1
  const now = Date.now()
  file.meta = { ...file.meta, graphVersion: nextVersion, updatedAt: now }

  let committed = false
  try {
    writeProjectSnapshot(input.id, file, loaded.fromBackup, !!loaded.primaryMissing, () => {
      commitGraphIndex(input.id, now, nextVersion, rebindings, token, verify ? () => verify(file) : undefined)
    })
    committed = true
  } finally {
    finishRebinding(input.id, token, committed)
  }

  return { graphVersion: nextVersion }
}

/**
 * 异步保存项目（与 saveProject 共用同一把排他跨进程写锁与乐观锁语义）。
 * 供主进程异步 IPC（`project:save`）调用，避免大画布写盘/fsync 阻塞主进程事件循环；
 * 关窗同步紧急保存仍使用同步 `saveProject`。
 */
export async function saveProjectAsync(input: {
  id: string
  tldrawSnapshot?: unknown
  graph?: { nodes: unknown[]; edges: unknown[]; groups: unknown[] }
  expectedGraphVersion?: number
}): Promise<{ graphVersion: number } | null> {
  const releaseLock = acquireProjectWriteLock(input.id)
  try {
    const meta = getProject(input.id)
    if (!meta) return null

    const loaded = readProjectSnapshot(input.id, 'mutation')
    if (!loaded) throw new ProjectSaveStorageError('read-snapshot', false, false, null)
    const file = loaded.file

    if (
      input.expectedGraphVersion !== undefined &&
      file.meta.graphVersion !== input.expectedGraphVersion
    ) {
      throw new GraphVersionConflictError(input.expectedGraphVersion, file.meta.graphVersion)
    }

    const rebindings = changedCompositeBindings(file.nodes, input.graph?.nodes)
    assertPinnedBindingsAvailable(input.id, rebindings)
    const token = stageRebinding(input.id, rebindings, file)
    if (input.tldrawSnapshot !== undefined) file.tldrawSnapshot = input.tldrawSnapshot
    if (file.workspaceProfile !== undefined) {
      file.workspaceProfile =
        normalizeWorkspaceProfile(file.workspaceProfile) ?? defaultWorkspaceProfile()
    }
    if (input.graph) {
      file.nodes = input.graph.nodes as ProjectFile['nodes']
      file.edges = input.graph.edges as ProjectFile['edges']
      file.groups = input.graph.groups as ProjectFile['groups']
    }

    const nextVersion = file.meta.graphVersion + 1
    const now = Date.now()
    file.meta = { ...file.meta, graphVersion: nextVersion, updatedAt: now }

    let committed = false
    try {
      await writeProjectSnapshotAsync(input.id, file, loaded.fromBackup, !!loaded.primaryMissing, () => {
        commitGraphIndex(input.id, now, nextVersion, rebindings, token)
      })
      committed = true
    } finally {
      finishRebinding(input.id, token, committed)
    }

    return { graphVersion: nextVersion }
  } finally {
    releaseLock()
  }
}

// ── T04（F01）：关窗冲突恢复副本 ────────────────────────────────────────────
// 关窗时乐观锁冲突，此前渲染层会剥离乐观锁无锁覆盖外部修改（静默抢占）。
// 现在改为把本地最后视图写入独立恢复副本 project.json.local-recovery：
// 不动 project.json 与 .bak；下次打开时由用户选择「用恢复副本 / 保留磁盘版」。

/** 恢复副本文件路径；不存在项目目录时返回 null（openProject 会先返回 null，理论不可达）。 */
function recoveryCopyPath(id: string): string | null {
  try {
    return join(projectDir(id), 'project.json.local-recovery')
  } catch {
    return null
  }
}

export function hasRecoveryCopy(id: string): boolean {
  const p = recoveryCopyPath(id)
  return p !== null && existsSync(p)
}

export function saveRecoveryCopySync(input: {
  id: string
  tldrawSnapshot?: unknown
  graph?: { nodes: unknown[]; edges: unknown[]; groups: unknown[] }
}): boolean {
  try {
    const lock = acquireProcessLock('project-recovery:' + input.id)
    try {
      return writeRecoveryCopy(input)
    } finally {
      lock.release()
    }
  } catch {
    return false
  }
}

function writeRecoveryCopy(input: Parameters<typeof saveRecoveryCopySync>[0]): boolean {
  const meta = getProject(input.id)
  const p = recoveryCopyPath(input.id)
  if (!meta || !p) return false
  const base = readProjectFile(input.id) ?? {
    version: 1 as const,
    meta: { ...meta, graphVersion: 0 },
    nodes: [],
    edges: [],
    groups: []
  }
  const file: ProjectFile = {
    ...base,
    ...(input.tldrawSnapshot !== undefined ? { tldrawSnapshot: input.tldrawSnapshot } : {}),
    ...(input.graph
      ? {
          nodes: input.graph.nodes as ProjectFile['nodes'],
          edges: input.graph.edges as ProjectFile['edges'],
          groups: input.graph.groups as ProjectFile['groups']
        }
      : {}),
    meta: {
      ...base.meta,
      // 恢复副本不推进 graphVersion：它不是一次正式落盘，只是用户最后视图的快照。
      graphVersion: base.meta.graphVersion,
      updatedAt: Date.now()
    }
  }
  const tmp = p + '.tmp'
  try {
    writeFileSync(tmp, JSON.stringify(file), 'utf-8')
    renameSync(tmp, p)
    return true
  } catch {
    try {
      if (existsSync(tmp)) rmSync(tmp, { force: true })
    } catch {
      // 清理失败保留 tmp 现场供诊断
    }
    return false
  }
}

function recoveryShape(file: ProjectFile, id: string): boolean {
  if (!validSnapshot(file, id) || file.version !== 1 ||
      !Number.isFinite(file.meta.updatedAt) || !Number.isFinite(file.meta.createdAt)) return false
  const validId = (key: unknown): key is string => typeof key === 'string' && !!key
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
  const nodes = new Set<string>()
  for (const node of file.nodes) {
    if (!validId(node?.id) || !validId(node.type) || nodes.has(node.id)) return false
    nodes.add(node.id)
  }
  for (const edge of file.edges) {
    if (!validId(edge?.id) || !nodes.has(edge.from?.nodeId) || !nodes.has(edge.to?.nodeId) ||
        !validId(edge.from?.portId) || !validId(edge.to?.portId)) return false
  }
  for (const group of file.groups) {
    if (!validId(group?.id) || !Array.isArray(group.nodeIds) ||
        !group.nodeIds.every((nodeId) => nodes.has(nodeId))) return false
  }
  const snapshot = file.tldrawSnapshot
  if (snapshot === undefined) return true // older graph-only projects
  if (!record(snapshot)) return false
  if (snapshot.store === undefined) return file.nodes.length === 0
  if (!record(snapshot.store)) return false
  return Object.entries(snapshot.store).every(([key, entry]) =>
    record(entry) && (entry.id === undefined || entry.id === key)
  )
}

export function readRecoveryCopy(id: string): ProjectFile | null {
  const p = recoveryCopyPath(id)
  if (!p || !existsSync(p)) return null
  try {
    const file = JSON.parse(readFileSync(p, 'utf-8')) as ProjectFile
    return recoveryShape(file, id) ? file : null
  } catch {
    return null
  }
}

function removeRecoveryCopy(id: string): boolean {
  const p = recoveryCopyPath(id)
  if (!p || !existsSync(p)) return false
  try {
    rmSync(p, { force: true })
    return true
  } catch {
    return false
  }
}

export function discardRecoveryCopy(id: string): boolean {
  const lock = acquireProcessLock('project-recovery:' + id)
  try {
    return removeRecoveryCopy(id)
  } finally {
    lock.release()
  }
}

/**
 * T04：把恢复副本正式落盘（用户在打开项目时选择「使用恢复副本」）。
 * 走 saveProject 正式写路径（写锁 + .bak 轮转 + DB 版本推进），expectedGraphVersion
 * 省略是有意为之——副本语义就是「以此内容为准」；外部版本进入 .bak 可回退。
 * 成功后删除副本并返回重开后的项目文件；副本缺失/项目缺失返回 null。
 */
export function restoreRecoveryCopy(id: string): ProjectFile | null {
  if (!getProject(id)) return null
  const release = acquireProjectWriteLock(id)
  try {
    const lock = acquireProcessLock('project-recovery:' + id)
    try {
      const copy = readRecoveryCopy(id)
      if (!copy) return null
      let verified: ProjectFile | null = null
      const restored = saveProjectUnlocked({
        id,
        tldrawSnapshot: copy.tldrawSnapshot,
        graph: { nodes: copy.nodes, edges: copy.edges, groups: copy.groups }
      }, (expected) => {
        // Verify the actual promoted file BEFORE the index update and before
        // deleting the recovery copy. openProject may fall back to .bak.
        const promoted = readFileSync(projectJsonPath(id), 'utf-8')
        if (promoted !== JSON.stringify(expected)) throw new Error('RECOVERY_READBACK_FAILED')
        verified = expected
      })
      if (!restored || !verified) return null
      removeRecoveryCopy(id)
      return verified
    } finally {
      lock.release()
    }
  } finally {
    release()
  }
}

export function purgeProjectFiles(id: string): void {
  const dir = projectDir(id)
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
}
