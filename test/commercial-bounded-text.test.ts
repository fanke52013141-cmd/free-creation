import { Buffer } from 'node:buffer'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { readBoundedLocalText } from '../src/shared/bounded-local-text'

let directory: string
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'fc-commercial-bounded-test-')) })
afterEach(() => { rmSync(directory, { force: true, recursive: true }) })

it('reads an exact bounded UTF-8 file without interpreting the selected path as content', async () => {
  const filename = join(directory, 'approved.cslicense')
  const text = '{"名字":"样本"}'
  writeFileSync(filename, text)
  expect(await readBoundedLocalText(filename, Buffer.byteLength(text))).toBe(text)
})

it('rejects raw bytes above the cap rather than returning a partial artifact', async () => {
  const filename = join(directory, 'synthetic-oversize.cslicense')
  writeFileSync(filename, Buffer.alloc(129))
  await expect(readBoundedLocalText(filename, 128)).rejects.toMatchObject({ code: 'TOO_LARGE' })
})

it('rejects malformed UTF-8 and non-file inputs without returning host paths', async () => {
  const filename = join(directory, 'synthetic-invalid.cslicense')
  writeFileSync(filename, Buffer.from([0xfe, 0xff, 0xc0]))
  await expect(readBoundedLocalText(filename, 128)).rejects.toMatchObject({
    code: 'INVALID_UTF8', message: 'INVALID_UTF8'
  })
  await expect(readBoundedLocalText(directory, 128)).rejects.toMatchObject({ code: 'NOT_REGULAR' })
  await expect(readBoundedLocalText(join(directory, 'missing.cslicense'), 128)).rejects.toMatchObject({
    code: 'UNREADABLE', message: 'UNREADABLE'
  })
})
