import { mkdtemp, rm } from 'node:fs/promises'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CLI_VIDEO_LIMIT, validateCliVideoArtifact } from './cli-video-artifact'
import { GatewayError } from './factory'

/** For validation probes only. No static CDN list is published. This rejects
 * local names and IP literals, not a DNS-level allowlist. Never forward tokens. */
export function safeViduArtifactUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value)) return false
  try {
    const url = new URL(value)
    const host = url.hostname.replace(/\.$/, '')
    return (
      url.protocol === 'https:' &&
      !url.port &&
      !url.username &&
      !url.password &&
      !isIP(host) &&
      !host.startsWith('[') &&
      host.includes('.') &&
      !/(^|\.)(localhost|localdomain|local|internal|lan|home|home\.arpa)$/i.test(host)
    )
  } catch {
    return false
  }
}

/** Read an accepted result once; no access to credentials or submission paths.
 * The temporary copy is never published as a project asset, even on success. */
export async function validateViduVideoArtifact(url: string, signal?: AbortSignal): Promise<void> {
  if (!safeViduArtifactUrl(url))
    throw new GatewayError('VIDU_BAD_OUTPUT', 'Vidu 成片下载地址不符合验证要求，请核对原任务')
  let downloaded = false
  try {
    signal?.throwIfAborted()
    const { downloadToTempFile } = await import('./video')
    const directory = await mkdtemp(join(tmpdir(), 'canvas-vidu-check-'))
    try {
      signal?.throwIfAborted()
      const target = join(directory, 'result.part')
      await downloadToTempFile(url, target, signal, 'error', CLI_VIDEO_LIMIT)
      downloaded = true
      signal?.throwIfAborted()
      await validateCliVideoArtifact(target)
      signal?.throwIfAborted()
    } finally {
      await rm(directory, { force: true, recursive: true, maxRetries: 2 })
    }
  } catch {
    // Suppress signed CDN paths, temporary names, body contents and probe stderr.
    if (signal?.aborted) throw new GatewayError('CANCELLED', 'Vidu 成片验证已取消')
    if (downloaded)
      throw new GatewayError('VIDU_BAD_OUTPUT', '无法确认 Vidu 成片有效，请核对原任务')
    throw new GatewayError('DOWNLOAD_FAILED', 'Vidu 成片下载失败，请核对原任务')
  }
}
