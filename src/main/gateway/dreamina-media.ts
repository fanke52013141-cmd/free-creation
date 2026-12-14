// 即梦 CLI 只接受本地素材。业务媒体必须属于当前项目，绝不把 CLI 输出中的路径交给文件系统。
import { lstatSync } from 'node:fs'
import { lstat, mkdtemp, readFile, readdir, realpath, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join } from 'node:path'
import { mimeForExtension } from '../../shared/mime'
import { probeMedia } from '../media/media-probe'
import { validateCliVideoArtifact } from './cli-video-artifact'
import { cliProjectMediaPath } from './cli-project-media'
import { GatewayError } from './factory'
import { MAX_IMAGE_BYTES, verifiedImage } from './image-protocol'

type Kind = 'image' | 'video' | 'audio'
// 应用媒体仓库限制，不是对即梦服务器上限的承诺。
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024

export function dreaminaMediaPath(
  mediaId: string,
  label: string,
  projectId: string,
  kind: Kind
): string {
  return cliProjectMediaPath(mediaId, kind, projectId, label)
}

function checkFile(path: string, maxBytes: number): void {
  if (isAbsolute(path)) {
    const info = lstatSync(path)
    if (info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= maxBytes) return
  }
  throw new Error('INVALID_MEDIA_FILE')
}

async function readImage(path: string): Promise<{ buf: Buffer; mime: string }> {
  checkFile(path, MAX_IMAGE_BYTES)
  const mime = mimeForExtension(extname(path))
  if (!mime.startsWith('image/')) throw new Error('INVALID_IMAGE_FILE')
  return verifiedImage(await readFile(path), mime)
}

export async function validateDreaminaImages(paths: string[]): Promise<void> {
  // 顺序解码，避免 30 张 4k 参考同时占用主进程内存。
  for (const path of new Set(paths)) {
    try {
      await readImage(path)
    } catch {
      throw new GatewayError(
        'INVALID_INPUT',
        '即梦图片须为可读取的 PNG、JPEG、WebP 或 GIF，单张不超过 64 MiB'
      )
    }
  }
}

/** 出自 multimodal2video --help：视频和音频各自的单段与总时长均有约束。 */
export async function validateDreaminaClips(
  paths: string[],
  kind: 'video' | 'audio',
  maxSeconds: number
): Promise<void> {
  const label = kind === 'video' ? '参考视频' : '参考音频'
  let totalMs = 0
  for (const path of paths) {
    try {
      checkFile(path, MAX_FILE_BYTES)
    } catch {
      throw new GatewayError('INVALID_INPUT', `即梦${label}为空、无法读取或超过媒体库大小上限`)
    }
    const probe = await probeMedia(path)
    if (
      !probe.ok ||
      probe.meta.kind !== kind ||
      !Number.isFinite(probe.meta.durationMs) ||
      !probe.meta.durationMs
    )
      throw new GatewayError(
        'INVALID_INPUT',
        `即梦${label}类型或时长无法确认，请检查媒体与本机 FFprobe`
      )
    const durationMs = probe.meta.durationMs
    totalMs += durationMs
    if (durationMs < 2_000 || totalMs > maxSeconds * 1000)
      throw new GatewayError(
        'INVALID_INPUT',
        `即梦${label}每段及同类合计时长须为 2–${maxSeconds} 秒`
      )
  }
}

type Download = (directory: string) => Promise<void>

/** 每次只收一个独立目录内的正式文件，忽略 stdout/stderr 中的 URL、绝对路径和文件名。 */
async function withOutput<T>(
  parent: string,
  download: Download,
  consume: (path: string) => Promise<T>
): Promise<T> {
  let directory: string | undefined
  try {
    directory = await mkdtemp(join(parent, 'fc-dreamina-'))
    const origin = await lstat(directory)
    await download(directory)
    const after = await lstat(directory)
    if (!after.isDirectory() || after.ino !== origin.ino || after.dev !== origin.dev)
      throw new Error('INVALID_DOWNLOAD_ROOT')
    const entries = await readdir(directory, { withFileTypes: true })
    if (entries.length !== 1 || !entries[0].isFile()) throw new Error('INVALID_DOWNLOAD_CONTENT')
    const path = join(directory, entries[0].name)
    if (dirname(await realpath(path)) !== (await realpath(directory)))
      throw new Error('INVALID_DOWNLOAD_PATH')
    return await consume(path)
  } catch (error) {
    if (error instanceof GatewayError) throw error
    throw new GatewayError(
      'DOWNLOAD_FAILED',
      '即梦正式产物下载或校验失败，请续查原任务，勿重复提交'
    )
  } finally {
    if (directory)
      await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined)
  }
}

export function downloadDreaminaImage(download: Download): Promise<string> {
  return withOutput(tmpdir(), download, async (path) => {
    const { buf, mime } = await readImage(path)
    return `data:${mime};base64,${buf.toString('base64')}`
  })
}

export function downloadDreaminaVideo(target: string, download: Download): Promise<void> {
  // target 只来自持锁的 video-materialization；同一文件系统内原子交付，不留半截 .part。
  if (!isAbsolute(target)) throw new GatewayError('DOWNLOAD_FAILED', '即梦视频暂存位置无效')
  return withOutput(dirname(target), download, async (path) => {
    if (extname(path).toLowerCase() !== '.mp4') throw new Error('INVALID_VIDEO_EXTENSION')
    await validateCliVideoArtifact(path)
    await rename(path, target)
  })
}
