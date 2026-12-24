import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FFPROBE_MISSING_HINT,
  resolveFfmpegBinary,
  resolveFfprobeBinary,
  runProcess
} from '../src/main/media/ffmpeg-runner'
import { mediaScopeKey, runWithMediaScope, cancelMediaJobs } from '../src/main/media/cancellation'

vi.mock('electron', () => ({ app: { isPackaged: true } }))
const original = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
let directory: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ffmpeg-parity-'))
  Object.defineProperty(process, 'resourcesPath', { value: directory, configurable: true })
  vi.stubEnv('CANVAS_STUDIO_FFMPEG_PATH', '')
  vi.stubEnv('CANVAS_STUDIO_FFPROBE_PATH', '')
})
afterEach(() => {
  vi.unstubAllEnvs()
  if (original) Object.defineProperty(process, 'resourcesPath', original)
  else Reflect.deleteProperty(process, 'resourcesPath')
  rmSync(directory, { recursive: true, force: true })
})

it('uses explicit overrides, packaged bin or PATH in order, with a bounded missing-tool failure', async () => {
  expect([resolveFfmpegBinary(), resolveFfprobeBinary()]).toEqual(['ffmpeg', 'ffprobe'])
  vi.stubEnv('PATH', directory)
  await expect(
    runProcess(resolveFfprobeBinary(), ['-version'], FFPROBE_MISSING_HINT)
  ).rejects.toThrow(FFPROBE_MISSING_HINT)
  mkdirSync(join(directory, 'bin'))
  const suffix = process.platform === 'win32' ? '.exe' : ''
  const otherSuffix = suffix ? '' : '.exe'
  for (const name of ['ffmpeg', 'ffprobe'])
    writeFileSync(join(directory, 'bin', name + otherSuffix), 'wrong target')
  expect([resolveFfmpegBinary(), resolveFfprobeBinary()]).toEqual(['ffmpeg', 'ffprobe'])
  for (const name of ['ffmpeg', 'ffprobe'])
    writeFileSync(join(directory, 'bin', name + suffix), 'placeholder')
  expect(resolveFfmpegBinary()).toBe(join(directory, 'bin', 'ffmpeg' + suffix))
  expect(resolveFfprobeBinary()).toBe(join(directory, 'bin', 'ffprobe' + suffix))
  vi.stubEnv('CANVAS_STUDIO_FFMPEG_PATH', join(directory, 'external', 'ffmpeg.exe'))
  expect(resolveFfmpegBinary()).toBe(join(directory, 'external', 'ffmpeg.exe'))
  expect(resolveFfprobeBinary()).toBe(join(directory, 'external', 'ffprobe.exe'))
  vi.stubEnv('CANVAS_STUDIO_FFPROBE_PATH', join(directory, 'probe-custom'))
  expect(resolveFfprobeBinary()).toBe(join(directory, 'probe-custom'))
})

it('does not spawn another process after cancellation between two transforms', async () => {
  const key = mediaScopeKey('project', 'node', 'attempt')
  await runWithMediaScope(key, async () => {
    cancelMediaJobs(key)
    await expect(
      runProcess(join(directory, 'nonexistent'), [], 'unexpected spawn')
    ).rejects.toThrow('已被停止')
  })
})
