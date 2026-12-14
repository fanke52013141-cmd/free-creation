import { lstat, open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { probeMedia } from '../media/media-probe'

export const CLI_VIDEO_LIMIT = 2 * 1024 * 1024 * 1024

/** Check bytes and a real, timed picture stream, not a signed URL, HTTP 200 or the
 * staging extension. The locked materializer writes to .part before promotion. */
export async function validateCliVideoArtifact(path: string): Promise<void> {
  const file = await lstat(path)
  if (
    !isAbsolute(path) ||
    !file.isFile() ||
    file.nlink !== 1 ||
    file.size < 12 ||
    file.size > CLI_VIDEO_LIMIT
  )
    throw new Error('INVALID_VIDEO_FILE')
  // 不能把改名的音频、图片或网页写入 video/mp4 栏。先核容器，再确认视频轨道。
  const handle = await open(path, 'r')
  try {
    const header = Buffer.alloc(12)
    const { bytesRead } = await handle.read(header, 0, header.length, 0)
    if (
      bytesRead !== header.length ||
      header.toString('ascii', 4, 8) !== 'ftyp' ||
      header.toString('ascii', 8, 12) === 'qt  '
    )
      throw new Error('INVALID_VIDEO_CONTAINER')
  } finally {
    await handle.close()
  }
  const probe = await probeMedia(path)
  if (
    !probe.ok ||
    probe.meta.kind !== 'video' ||
    !probe.meta.durationMs ||
    !probe.meta.width ||
    !probe.meta.height
  )
    throw new Error('INVALID_VIDEO_STREAM')
}
