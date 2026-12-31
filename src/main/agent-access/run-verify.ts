import { getDb } from '../store/db'
import { resolveFfmpegBinary, runProcess } from '../media/ffmpeg-runner'
import {
  validTargets,
  type VerifyInput,
  type VerifyOutput,
  type ItemStatus
} from '../../shared/agent-access/verify'
import { AccessFailure } from './access-failure'
import { getExternalRun } from './runs'
import { identify, type Artifact } from './run-evidence'

async function probe(project: string, a: Artifact, deadline: number): Promise<ItemStatus> {
  if (!a.digest) return 'unavailable'
  const file = await identify(project, a, deadline)
  if (!file.path) return file.status
  if (file.digest !== a.digest) return 'changed'
  if (Date.now() >= deadline) return 'probe_timeout'
  const stream = a.kind === 'audio' ? 'a' : 'v'
  try {
    // Only a local regular file. Never resolve network playlists or external resources.
    const output = await runProcess(
      resolveFfmpegBinary(),
      [
        '-nostdin',
        '-v',
        'error',
        '-xerror',
        '-format_whitelist',
        'png_pipe,jpeg_pipe,bmp_pipe,webp_pipe,gif,apng,mov,matroska,webm,avi,wav,mp3,flac,ogg,aac,mpeg,mpegts,flv',
        '-protocol_whitelist',
        'file',
        '-threads',
        '1',
        '-i',
        file.path,
        '-map',
        '0:' + stream + ':0',
        '-frames:' + stream,
        '1',
        '-f',
        'framecrc',
        'pipe:1'
      ],
      'VERIFY_TOOL_MISSING',
      { timeoutMs: Math.max(1, deadline - Date.now()) }
    )
    return /^\s*0,/m.test(output) ? 'verified' : 'decode_failed'
  } catch (e) {
    const msg = String(e)
    return msg.includes('VERIFY_TOOL_MISSING')
      ? 'unavailable'
      : msg.includes('超时')
        ? 'probe_timeout'
        : 'decode_failed'
  }
}

export async function verifyRun(input: VerifyInput, check = probe): Promise<VerifyOutput> {
  if (!validTargets(input)) throw new AccessFailure('INVALID_INPUT', 'verify-targets')
  const { projectId, taskId, targets } = input
  const task = getExternalRun(taskId)
  if (!task || task.project_id !== projectId) throw new AccessFailure('NOT_FOUND', 'run-read')
  if (task.mode === 'single') {
    const allowed = new Set<string>(JSON.parse(task.node_ids))
    if (targets.some((t) => !allowed.has(t.nodeId)))
      throw new AccessFailure('NOT_FOUND', 'run-target')
    if (targets.some((t) => t.portId !== 'out-images' && t.expected !== 1))
      throw new AccessFailure('INVALID_INPUT', 'verify-cardinality')
  }
  const state = task.status
  const base: VerifyOutput = {
    projectId,
    taskId,
    state,
    checkedAt: Date.now(),
    complete: false,
    verdict: 'unknown',
    expectedCount: targets.reduce((sum, t) => sum + t.expected, 0),
    committedCount: null,
    verifiedCount: null,
    shortfallCount: null,
    extraCount: null,
    results: []
  }
  if (state === 'failed' || state === 'cancelled') return { ...base, verdict: state }
  if (state === 'handed-off')
    return {
      ...base,
      verdict: 'handed_off',
      handoffNodeId: JSON.parse(task.node_ids).handoffNodeId
    }
  if (state !== 'completed') return { ...base, verdict: 'pending' }
  const db = getDb()
  if (
    !db
      .prepare('SELECT 1 FROM external_run_evidence WHERE project_id=? AND task_id=? AND version=1')
      .get(projectId, taskId)
  )
    return { ...base, reason: 'evidence_unavailable' }
  const select = db.prepare(
    'SELECT node_id AS nodeId,port_id AS portId,run_id AS runId,kind,media_id AS mediaId,digest FROM external_run_artifacts WHERE task_id=? AND node_id=? AND port_id=? ORDER BY ordinal'
  )
  const jobs: Array<() => Promise<void>> = []
  const deadline = Date.now() + 30000
  const seen = new Set<string>()
  for (const t of targets) {
    const rows = select.all(taskId, t.nodeId, t.portId) as Artifact[]
    if (!rows.length) return { ...base, results: [], reason: 'target_unproven' }
    if (rows.length > 200 || rows.some((a) => a.kind !== t.kind))
      throw new AccessFailure('INVALID_INPUT', 'verify-target')
    const result: VerifyOutput['results'][number] = {
      ...t,
      committed: rows.length,
      verified: 0,
      items: []
    }
    base.results.push(result)
    for (const [index, a] of rows.entries()) {
      const item: (typeof result.items)[number] = { index, status: 'duplicate' }
      result.items.push(item)
      if (seen.has(a.mediaId)) continue
      seen.add(a.mediaId)
      jobs.push(async () => {
        item.status =
          Date.now() >= deadline
            ? 'probe_timeout'
            : await check(projectId, a, Math.min(deadline, Date.now() + 5000))
        if (item.status === 'verified') {
          item.mediaId = a.mediaId
          result.verified = (result.verified ?? 0) + 1
        }
      })
    }
  }
  if (base.results.reduce((n, r) => n + r.items.length, 0) > 200)
    throw new AccessFailure('INVALID_INPUT', 'verify-limit')
  async function worker(): Promise<void> {
    for (let job = jobs.shift(); job; job = jobs.shift()) await job()
  }
  await Promise.all([worker(), worker()])
  base.checkedAt = Date.now()
  base.committedCount = base.results.reduce((n, r) => n + r.items.length, 0)
  base.extraCount = base.results.reduce((n, r) => n + Math.max(0, r.items.length - r.expected), 0)
  for (const r of base.results)
    if (r.items.some((i) => i.status === 'unavailable' || i.status === 'probe_timeout'))
      r.verified = null
  if (base.results.some((r) => r.verified === null)) return { ...base, reason: 'probe_unavailable' }
  base.verifiedCount = base.results.reduce((n, r) => n + (r.verified ?? 0), 0)
  base.shortfallCount = base.results.reduce(
    (n, r) => n + Math.max(0, r.expected - (r.verified ?? 0)),
    0
  )
  base.complete = base.shortfallCount === 0 && base.extraCount === 0
  base.verdict = base.complete ? 'verified' : 'incomplete'
  return base
}
