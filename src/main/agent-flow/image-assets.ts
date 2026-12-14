import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  type BigIntStats
} from 'node:fs'
import { resolve, relative, isAbsolute } from 'node:path'
import { getDataDir } from '../store/db'
import { FlowAssetError } from '../../shared/agent-flow/assets'

export interface FlowMediaRef<K extends 'image' | 'video' | 'audio' = 'image' | 'video' | 'audio'> {
  kind: K
  mediaId: string
  mediaPath: string
  mime: string
  contentSha256?: string
}
export type FlowImageRef = FlowMediaRef<'image'>

/** Reference inputs sent to providers remain bounded to 20 MiB. */
export const FLOW_MEDIA_INPUT_MAX_BYTES = 20 * 1024 * 1024
/** Locally materialized generated video outputs may be much larger. */
export const FLOW_VIDEO_OUTPUT_MAX_BYTES = 500 * 1024 * 1024

export interface FixedFlowMediaOptions {
  maxBytes?: number
}

export function assertFlowMediaInputLimit(
  db: Database.Database,
  value: FlowMediaRef
): void {
  const media = db
    .prepare('SELECT size_bytes FROM media WHERE id=?')
    .get(value.mediaId) as { size_bytes: number } | undefined
  if (!media || media.size_bytes <= 0 || media.size_bytes > FLOW_MEDIA_INPUT_MAX_BYTES)
    throw new FlowAssetError('FLOW_MEDIA_INPUT_TOO_LARGE', 'input')
}

/** Freeze and recheck bytes as well as metadata. Synchronous asset transactions are bounded to 20 MiB. */
export function fixedFlowImage(
  db: Database.Database,
  projectId: string,
  value: FlowImageRef
): FlowImageRef & { contentSha256: string } {
  return fixedFlowMedia(db, projectId, value)
}

// Metadata can reject an observed mid-read replacement, never prove the contents.
// Keep full-width file IDs and timestamps when comparing the pathname and open handle.
function assertSameFile(before: BigIntStats, after: BigIntStats): void {
  if (
    !after.isFile() ||
    after.dev !== before.dev ||
    after.ino !== before.ino ||
    after.size !== before.size ||
    after.mtimeNs !== before.mtimeNs ||
    after.ctimeNs !== before.ctimeNs
  )
    throw new Error()
}

// Equal-size in-place writes can share an inode and mtime, especially on Windows.
// Hash the current bytes on both freeze and recheck. Bound memory even for 500 MiB outputs.
function currentContentSha256(path: string, before: BigIntStats): string {
  const hash = createHash('sha256')
  let remaining = Number(before.size)
  const buffer = Buffer.allocUnsafe(Math.min(remaining, 1024 * 1024))
  const fd = openSync(path, 'r')
  try {
    assertSameFile(before, fstatSync(fd, { bigint: true }))
    while (remaining > 0) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null)
      if (count === 0) throw new Error()
      hash.update(buffer.subarray(0, count))
      remaining -= count
    }
    assertSameFile(before, fstatSync(fd, { bigint: true }))
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}

export function fixedFlowMedia<K extends 'image' | 'video' | 'audio'>(
  db: Database.Database,
  projectId: string,
  value: FlowMediaRef<K>,
  options: FixedFlowMediaOptions = {}
): FlowMediaRef<K> & { contentSha256: string } {
  try {
    const media = db
      .prepare('SELECT kind,path,mime,size_bytes FROM media WHERE id=?')
      .get(value.mediaId) as
      { kind: string; path: string; mime: string; size_bytes: number } | undefined
    const root = resolve(getDataDir(), 'projects', projectId, 'media')
    const path = resolve(getDataDir(), value.mediaPath)
    const child = relative(root, path)
    if (
      !media ||
      media.kind !== value.kind ||
      media.path !== value.mediaPath ||
      media.mime !== value.mime ||
      !value.mime.startsWith(`${value.kind}/`) ||
      !child ||
      child.startsWith('..') ||
      isAbsolute(child) ||
      media.size_bytes <= 0 ||
      media.size_bytes > (options.maxBytes ?? FLOW_MEDIA_INPUT_MAX_BYTES)
    )
      throw new Error()
    const realRoot = resolve(realpathSync(getDataDir()), 'projects', projectId, 'media')
    const realPath = realpathSync(path)
    const realChild = relative(realRoot, realPath)
    if (!realChild || realChild.startsWith('..') || isAbsolute(realChild)) throw new Error()
    const stat = statSync(realPath, { bigint: true })
    if (!stat.isFile() || stat.size !== BigInt(media.size_bytes)) throw new Error()
    const contentSha256 = currentContentSha256(realPath, stat)
    assertSameFile(stat, statSync(path, { bigint: true }))
    if (value.contentSha256 && value.contentSha256 !== contentSha256) throw new Error()
    return {
      kind: value.kind,
      mediaId: value.mediaId,
      mediaPath: value.mediaPath,
      mime: value.mime,
      contentSha256
    }
  } catch {
    throw new FlowAssetError(
      value.kind === 'image'
        ? 'ASSET_IMAGE_CHANGED'
        : value.kind === 'audio'
          ? 'ASSET_AUDIO_CHANGED'
          : 'ASSET_VIDEO_CHANGED',
      `${value.kind}-integrity`
    )
  }
}
