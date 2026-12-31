import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { getDb, getDataDir } from '../store/db'
import { getMediaAsset, getMediaAbsPath } from '../store/media.repo'
import { openProject } from '../store/projects.repo'
import {
  readSnapshotShapeMeta,
  DETERMINISTIC_OUTPUT_SOURCES
} from '../../shared/agent-access/run-ops'
import type { RunWitness, ItemStatus } from '../../shared/agent-access/verify'
import { getExternalRun, reportExternalRun, type ExternalRunRow } from './runs'
import type { ProjectFile } from '../../shared/types'

export interface Artifact {
  nodeId: string
  portId: string
  runId: string
  kind: 'image' | 'audio' | 'video'
  mediaId: string
  digest: string | null
}
const media = z.object({
  kind: z.enum(['image', 'video', 'audio']),
  mediaId: z.string().min(1).max(160)
})
const record = z.object({
  status: z.literal('success'),
  runId: z.string(),
  startedAt: z.number(),
  outputValues: z.record(z.string(), z.array(z.unknown()))
})
// Read only exact finalized executions. Truncated history must never silently reduce the count.
export function extractArtifacts(
  file: ProjectFile,
  witnesses: RunWitness[],
  since: number
): Artifact[] {
  const nodes = new Map(file.nodes.map((n) => [n.id, n]))
  const artifacts: Artifact[] = []
  const seen = new Set<string>()
  for (const { nodeId, runId, iteration } of witnesses) {
    const node = nodes.get(nodeId)
    if (!node) throw Error('NODE_UNAVAILABLE')
    if (DETERMINISTIC_OUTPUT_SOURCES[node.type] !== 'run') continue
    const key = JSON.stringify([nodeId, runId])
    if (seen.has(key)) continue
    seen.add(key)
    const meta = readSnapshotShapeMeta(file, nodeId)
    const candidates = [
      meta?.nodeRun,
      ...(Array.isArray(meta?.nodeRunHistory) ? meta.nodeRunHistory : [])
    ]
    const current = candidates.find((x) => x?.runId === runId)
    // A long loop can evict an earlier success from the rolling node history.
    // Only a trusted, post-save iteration receipt can substitute for that missing row.
    if (
      !current &&
      iteration &&
      iteration.startedAt >= since &&
      Array.isArray(meta?.nodeRunHistory) &&
      meta.nodeRunHistory.some((entry) => entry?.startedAt >= iteration.startedAt)
    ) {
      for (const output of iteration.outputs) {
        artifacts.push({ nodeId, runId, ...output, digest: null })
        if (artifacts.length > 2000) throw Error('EVIDENCE_LIMIT')
      }
      continue
    }
    const saved = record.parse(current)
    if (saved.startedAt < since) throw Error('STALE')
    for (const [portId, values] of Object.entries(saved.outputValues)) {
      for (const value of values) {
        const items =
          node.type === 'image-split' && portId === 'out-images'
            ? z.object({ kind: z.literal('json'), data: z.array(media) }).parse(value).data
            : [value]
        for (const item of items) {
          const parsed = media.safeParse(item)
          if (parsed.success)
            artifacts.push({ nodeId, runId, portId, ...parsed.data, digest: null })
          if (artifacts.length > 2000) throw Error('EVIDENCE_LIMIT')
        }
      }
    }
  }
  return artifacts
}

export async function identify(
  projectId: string,
  a: Artifact,
  deadline: number
): Promise<{ status: ItemStatus; path?: string; digest?: string }> {
  const asset = getMediaAsset(a.mediaId)
  if (!asset) return { status: 'file_missing' }
  if (asset.kind !== a.kind || !asset.mime.startsWith(a.kind + '/'))
    return { status: 'type_mismatch' }
  if (
    !asset.path.startsWith('projects/' + projectId + '/media/') ||
    asset.path.split('/').length !== 4 ||
    asset.path.includes('\\')
  )
    return { status: 'unavailable' }
  const path = getMediaAbsPath(asset.path)
  if (!path) return { status: 'unavailable' }
  try {
    const root = await realpath(getDataDir())
    if ((await realpath(path)) !== resolve(root, asset.path)) return { status: 'unavailable' }
    const info = await stat(path)
    if (!info.isFile() || !info.size) return { status: 'empty' }
    if (info.size !== asset.sizeBytes) return { status: 'changed' }
    if (deadline <= Date.now()) return { status: 'probe_timeout' }
    const hash = createHash('sha256')
    for await (const buf of createReadStream(path, {
      signal: AbortSignal.timeout(deadline - Date.now() + 1)
    }))
      hash.update(buf)
    return { status: 'verified', path, digest: hash.digest('hex') }
  } catch (e) {
    return {
      status:
        (e as NodeJS.ErrnoException).code === 'ENOENT'
          ? 'file_missing'
          : Date.now() >= deadline
            ? 'probe_timeout'
            : 'unavailable'
    }
  }
}

export async function sealRun(
  taskId: string,
  projectId: string,
  witnesses: RunWitness[]
): Promise<ExternalRunRow | null> {
  const task = getExternalRun(taskId)
  if (
    !task ||
    task.project_id !== projectId ||
    !['accepted', 'running', 'cancel-requested'].includes(task.status)
  )
    return null
  if (task.mode === 'single') {
    const allowed = new Set<string>(JSON.parse(task.node_ids))
    if (witnesses.some((w) => !allowed.has(w.nodeId))) throw Error('SCOPE_MISMATCH')
  }
  const file = openProject(projectId)
  if (!file) throw Error('PROJECT_UNAVAILABLE')
  const artifacts = extractArtifacts(file, witnesses, task.created_at)
  const deadline = Date.now() + 10000
  const hashes = new Map<string, string | null>()
  for (const a of artifacts) {
    const asset = getMediaAsset(a.mediaId)
    if (
      !asset ||
      asset.createdAt < task.created_at ||
      !asset.path.startsWith('projects/' + projectId + '/media/')
    )
      continue
    if (!hashes.has(a.mediaId))
      hashes.set(a.mediaId, (await identify(projectId, a, deadline)).digest ?? null)
    a.digest = hashes.get(a.mediaId) ?? null
  }
  const db = getDb()
  return db.transaction(() => {
    const row = reportExternalRun(taskId, 'completed', { projectId })
    if (!row) return null
    db.prepare(
      'INSERT INTO external_run_evidence(task_id,project_id,sealed_at,version) VALUES(?,?,?,1)'
    ).run(taskId, projectId, Date.now())
    const insert = db.prepare(
      'INSERT INTO external_run_artifacts(task_id,node_id,port_id,ordinal,run_id,kind,media_id,digest) VALUES(?,?,?,?,?,?,?,?)'
    )
    artifacts.forEach((a, i) =>
      insert.run(taskId, a.nodeId, a.portId, i, a.runId, a.kind, a.mediaId, a.digest)
    )
    return row
  })()
}
