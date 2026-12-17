import { Buffer } from 'node:buffer'
import { constants } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

export type BoundedLocalTextCode = 'TOO_LARGE' | 'NOT_REGULAR' | 'UNREADABLE' | 'INVALID_UTF8'

export class BoundedLocalTextError extends Error {
  constructor(readonly code: BoundedLocalTextCode) {
    super(code)
    this.name = 'BoundedLocalTextError'
  }
}

/** Restrict Windows files to local drive paths (including extended drive syntax). */
export function isLocalAbsolutePath(path: string): boolean {
  if (!isAbsolute(path)) return false
  if (process.platform !== 'win32') return true
  const withoutExtendedPrefix = path.startsWith('\\\\?\\') ? path.slice(4) : path
  return /^[A-Za-z]:[\\/]/.test(withoutExtendedPrefix) && !withoutExtendedPrefix.slice(2).includes(':')
}

/** No unbounded read, silent truncation, terminal symlinks, or raw file details in errors. */
export async function readBoundedLocalText(path: string, maxBytes: number): Promise<string> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024) {
    throw new BoundedLocalTextError('UNREADABLE')
  }
  if (!isLocalAbsolutePath(path)) throw new BoundedLocalTextError('NOT_REGULAR')

  let file: FileHandle | undefined
  try {
    const before = await lstat(path, { bigint: true })
    if (!before.isFile()) throw new BoundedLocalTextError('NOT_REGULAR')
    if (before.size > BigInt(maxBytes)) throw new BoundedLocalTextError('TOO_LARGE')
    // POSIX flags also protect against a symlink or special-file replacement after lstat.
    const flags = constants.O_RDONLY |
      (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
    file = await open(path, flags)
    const opened = await file.stat({ bigint: true })
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new BoundedLocalTextError('NOT_REGULAR')
    }
    if (opened.size > BigInt(maxBytes)) throw new BoundedLocalTextError('TOO_LARGE')

    const buffer = Buffer.allocUnsafe(maxBytes + 1)
    let used = 0
    while (used < buffer.length) {
      const { bytesRead } = await file.read(buffer, used, buffer.length - used, used)
      if (bytesRead === 0) break
      used += bytesRead
    }
    if (used > maxBytes) throw new BoundedLocalTextError('TOO_LARGE')
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, used))
    } catch {
      throw new BoundedLocalTextError('INVALID_UTF8')
    }
  } catch (error) {
    if (error instanceof BoundedLocalTextError) throw error
    throw new BoundedLocalTextError('UNREADABLE')
  } finally {
    await file?.close().catch(() => undefined)
  }
}
