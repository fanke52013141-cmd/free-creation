import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

export type IssuerCliErrorCode =
  | 'COMMERCIAL_ISSUER_ARGS_INVALID'
  | 'COMMERCIAL_ISSUER_INPUT_INVALID'
  | 'COMMERCIAL_ISSUER_INPUT_UNREADABLE'
  | 'COMMERCIAL_ISSUER_LEDGER_PATH_INVALID'
  | 'COMMERCIAL_ISSUER_RECEIPT_INVALID'
  | 'COMMERCIAL_ISSUER_HANDOFF_INVALID'
  | 'COMMERCIAL_ISSUER_OUTPUT_CONFLICT'
  | 'COMMERCIAL_ISSUER_OUTPUT_FAILED'

export class CommercialIssuerCliError extends Error {
  constructor(readonly code: IssuerCliErrorCode) {
    super(code)
  }
}

export function refuse(code: IssuerCliErrorCode): never {
  throw new CommercialIssuerCliError(code)
}

function errno(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined
}

export function absoluteFile(value: string): string {
  if (
    !value ||
    value.length > 4096 ||
    !isAbsolute(value) ||
    (process.platform === 'win32' && value.slice(2).includes(':')) ||
    /^[\\/]{2}/.test(value) ||
    /[\0\r\n]/.test(value)
  ) {
    return refuse('COMMERCIAL_ISSUER_ARGS_INVALID')
  }
  return normalize(value)
}

function comparablePath(path: string): string {
  return process.platform === 'win32' ? normalize(path).toLowerCase() : normalize(path)
}

const repository = fileURLToPath(new URL('../../', import.meta.url))

function requireOperatorParent(path: string, reason: IssuerCliErrorCode): void {
  try {
    const parent = dirname(path)
    const actual = comparablePath(realpathSync.native(parent))
    if (!lstatSync(parent).isDirectory() || actual !== comparablePath(parent)) return refuse(reason)
    const source = comparablePath(realpathSync.native(repository))
    const rel = relative(source, actual)
    // Keep the confidential order ledger and issued artifacts out of the application checkout.
    if (rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))) {
      return refuse(reason)
    }
  } catch {
    return refuse(reason)
  }
}

export function requireIssuerOutputPath(path: string): string {
  const result = absoluteFile(path)
  requireOperatorParent(result, 'COMMERCIAL_ISSUER_OUTPUT_FAILED')
  return result
}

/** Path points to the separately managed local offline ledger, never the app or dev store. */
export function requireLedgerPath(value: string, allowCreate: boolean): string {
  const path = absoluteFile(value)
  if (!/\.sqlite$/i.test(path)) return refuse('COMMERCIAL_ISSUER_LEDGER_PATH_INVALID')
  try {
    requireOperatorParent(path, 'COMMERCIAL_ISSUER_LEDGER_PATH_INVALID')
    try {
      const status = lstatSync(path)
      if (!status.isFile() || status.nlink !== 1)
        return refuse('COMMERCIAL_ISSUER_LEDGER_PATH_INVALID')
    } catch (error) {
      if (errno(error) !== 'ENOENT' || !allowCreate) throw error
    }
  } catch {
    return refuse('COMMERCIAL_ISSUER_LEDGER_PATH_INVALID')
  }
  return path
}

function readRegularBytes(path: string, max: number): Buffer {
  let fd: number
  try {
    if (!lstatSync(path).isFile()) return refuse('COMMERCIAL_ISSUER_INPUT_INVALID')
    const flags =
      constants.O_RDONLY |
      (process.platform === 'win32' ? 0 : constants.O_NONBLOCK | constants.O_NOFOLLOW)
    fd = openSync(path, flags)
  } catch (error) {
    if (error instanceof CommercialIssuerCliError) throw error
    return refuse('COMMERCIAL_ISSUER_INPUT_UNREADABLE')
  }
  try {
    const status = fstatSync(fd)
    if (!status.isFile() || status.size < 1 || status.size > max)
      return refuse('COMMERCIAL_ISSUER_INPUT_INVALID')
    const result = Buffer.alloc(max + 1)
    let offset = 0
    while (offset <= max) {
      const read = readSync(fd, result, offset, result.length - offset, null)
      if (read === 0) break
      offset += read
    }
    if (offset < 1 || offset > max) return refuse('COMMERCIAL_ISSUER_INPUT_INVALID')
    return result.subarray(0, offset)
  } catch {
    return refuse('COMMERCIAL_ISSUER_INPUT_INVALID')
  } finally {
    closeSync(fd)
  }
}

export function readIssuerInput(path: string, max: number): string {
  const bytes = readRegularBytes(path, max)
  try {
    return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return refuse('COMMERCIAL_ISSUER_INPUT_INVALID')
  }
}

function destinationExists(path: string, expected: Buffer): boolean {
  try {
    if (!lstatSync(path).isFile()) return refuse('COMMERCIAL_ISSUER_OUTPUT_CONFLICT')
  } catch (error) {
    if (errno(error) === 'ENOENT') return false
    throw error
  }
  try {
    if (readRegularBytes(path, expected.length).equals(expected)) return true
  } catch {
    // An unreadable or differently sized pre-existing output is not ours to replace.
  }
  return refuse('COMMERCIAL_ISSUER_OUTPUT_CONFLICT')
}

/**
 * Publish whole bytes without replacing someone else's file. Same bytes are idempotent.
 * Destination must support same-volume hard links (for Windows use a local NTFS folder).
 */
export function publishIssuerOutput(path: string, bytes: Buffer): 'written' | 'unchanged' {
  let temporary: string | undefined
  try {
    requireIssuerOutputPath(path)
    if (destinationExists(path, bytes)) return 'unchanged'
    const candidate = join(dirname(path), '.cs-offline-issuer-' + randomUUID() + '.tmp')
    const fd = openSync(candidate, 'wx', 0o600)
    temporary = candidate
    try {
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    try {
      linkSync(temporary, path)
    } catch (error) {
      if (errno(error) === 'EEXIST' && destinationExists(path, bytes)) return 'unchanged'
      throw error
    }
    return 'written'
  } catch (error) {
    if (error instanceof CommercialIssuerCliError) throw error
    return refuse('COMMERCIAL_ISSUER_OUTPUT_FAILED')
  } finally {
    if (temporary) {
      try {
        unlinkSync(temporary)
      } catch {
        // This is only our own newly created staging entry. Never touch the requested output path.
      }
    }
  }
}
