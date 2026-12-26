import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveBuildProfile } from '../scripts/commercial-build-profile'
import { ACTIVE_NODE_TYPE_IDS } from '../src/shared/types'

const req = createRequire(import.meta.url)
const { checkEntries, LITE_REQUIRED } = req('../scripts/check-build-entries.cjs')
const files: string[] = []
const image = [
  'text',
  'file',
  'website',
  'image',
  'image-gen',
  'image-edit',
  'image-crop',
  'image-split',
  'ai-process',
  'chat'
]
const media = [
  ...image,
  'video',
  'video-asset',
  'video-clip',
  'video-frame',
  'timeline',
  'speech',
  'audio',
  'sound-adjust',
  'silence-trim'
]
const names = ['lite-image', 'lite-media'] as const
const selection = { command: 'build', approvedRootKid: null } as const
async function bind(profile: string | null, commercial = false) {
  vi.resetModules()
  vi.stubGlobal('__CANVAS_LITE_EDITION__', profile)
  vi.stubGlobal('__CANVAS_COMMERCIAL_OFFLINE__', commercial)
  return import('../src/shared/edition')
}
afterEach(() => {
  vi.resetModules()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  for (const dir of files.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('isolated Lite editions', () => {
  it.each(names)('%s uses a bounded fresh AI Processing default without changing explicit settings', async (profile) => {
    await bind(profile)
    const { AI_PROCESS_DEFAULT_OUTPUT_TOKENS, AI_PROCESS_MAX_OUTPUT_TOKENS } = await import('../src/shared/engine/ai-process-limits')
    const { parseAiProcess } = await import('../src/shared/engine/ai-process-policy')
    expect(AI_PROCESS_DEFAULT_OUTPUT_TOKENS).toBe(4096)
    expect(AI_PROCESS_MAX_OUTPUT_TOKENS).toBe(500_000)
    expect(parseAiProcess('{}').maxTokens).toBe(4096)
    expect(parseAiProcess('{"maxTokens":500000}').maxTokens).toBe(500_000)
  })
  it('preserves the Full AI Processing default', async () => {
    await bind(null)
    const { parseAiProcess } = await import('../src/shared/engine/ai-process-policy')
    expect(parseAiProcess('{}').maxTokens).toBe(500_000)
  })
  it.each(names)('%s admits exact build+mode only', (profile) => {
    expect(
      resolveBuildProfile({ CANVAS_BUILD_PROFILE: profile }, { ...selection, mode: profile })
    ).toEqual({
      lite: profile,
      owner: false,
      distribution: false,
      commercial: false,
      trustedRoot: null
    })
    for (const env of [
      { CANVAS_OWNER: '1' },
      { CANVAS_DISTRIBUTION: '1' },
      { CANVAS_QA_TEST: '1' },
      { CANVAS_COMMERCIAL_TRUSTED_ROOT_FILE: 'no-read' }
    ]) {
      expect(() =>
        resolveBuildProfile(
          { CANVAS_BUILD_PROFILE: profile, ...env },
          { ...selection, mode: profile }
        )
      ).toThrow('PROFILE_CONFLICT')
    }
    expect(() => resolveBuildProfile({}, { ...selection, mode: profile })).toThrow('MODE_MISMATCH')
    expect(() =>
      resolveBuildProfile({ CANVAS_BUILD_PROFILE: profile }, { ...selection, mode: 'production' })
    ).toThrow('MODE_MISMATCH')
    expect(() =>
      resolveBuildProfile(
        { CANVAS_BUILD_PROFILE: profile },
        { ...selection, mode: profile, command: 'serve' }
      )
    ).toThrow('MODE_MISMATCH')
  })
  it.each(names)(
    '%s keeps only contracted nodes in all/default/imported settings',
    async (profile) => {
      const ed = await bind(profile)
      const { allWorkspaceProfile, defaultWorkspaceProfile, normalizeWorkspaceProfile } =
        await import('../src/shared/workspace-profile')
      const allowed = profile === 'lite-image' ? image : media
      expect(ACTIVE_NODE_TYPE_IDS.filter(ed.isEditionNodeTypeAllowed).sort()).toEqual(
        [...allowed].sort()
      )
      expect(ed.isEditionNodeTypeAllowed('composite')).toBe(false)
      expect(ed.isEditionNodeTypeAllowed('future-node')).toBe(false)
      expect(ed.LITE_IDENTITY).toEqual({
        appId: 'com.canvas-studio.' + profile,
        dataDirectory: 'canvas-studio-' + profile,
        productName:
          profile === 'lite-image' ? 'Free Creation Lite Image' : 'Free Creation Lite Media'
      })
      expect(ed.OWNER_EDITION).toBe(false)
      expect(ed.LICENSE_GATE_DISABLED).toBe(true)
      const ws = allWorkspaceProfile()
      expect(ws.visibleNodeTypeIds.sort()).toEqual([...allowed].sort())
      expect(defaultWorkspaceProfile().visibleNodeTypeIds.sort()).toEqual([...allowed].sort())
      expect(
        normalizeWorkspaceProfile({
          ...ws,
          visibleNodeTypeIds: [...allowed, 'iterate', 'composite', 'unknown']
        })?.visibleNodeTypeIds.sort()
      ).toEqual([...allowed].sort())
    }
  )
  it.each(names)('%s data root ignores other edition paths and a cwd override', async (profile) => {
    const appData = mkdtempSync(join(tmpdir(), 'fc-lite-data-'))
    files.push(appData)
    const wrong = join(appData, 'WRONG')
    vi.stubEnv('CANVAS_DATA_DIR', wrong)
    vi.doMock('electron', () => ({
      app: { getPath: (key: string) => (key === 'appData' ? appData : wrong) }
    }))
    try {
      await bind(profile)
      const { getDataDir } = await import('../src/main/store/db')
      expect(getDataDir()).toBe(join(appData, 'canvas-studio-' + profile, 'data'))
      expect(getDataDir()).not.toContain('WRONG')
    } finally {
      vi.doUnmock('electron')
    }
  })
  it('runtime environment never selects a Lite build, even if it asks for one', async () => {
    vi.stubEnv('CANVAS_BUILD_PROFILE', 'lite-image')
    const ed = await bind(null)
    expect(ed.LITE_EDITION).toBe(false)
    expect(ed.LITE_IDENTITY).toBe(null)
    expect(ed.isEditionNodeTypeAllowed('composite')).toBe(true)
    expect(ed.LICENSE_GATE_DISABLED).toBe(false)
  })
  it('commercial collision disables Lite and preserves the closed commercial gate', async () => {
    const ed = await bind('lite-image', true)
    expect(ed.COMMERCIAL_OFFLINE_EDITION_CONFLICT).toBe(true)
    expect(ed.LITE_IDENTITY).toBe(null)
    expect(ed.LICENSE_GATE_DISABLED).toBe(false)
  })
  it('rejects leaked CLI/license/QA package entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-check-lite-'))
    files.push(dir)
    function write(file: string) {
      const path = join(dir, file)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, 'fixture')
    }
    for (const f of LITE_REQUIRED) write(f)
    expect(checkEntries(dir, false, true).required).toBe(3)
    for (const f of [
      'main/local-agent.js',
      'preload/license.js',
      'renderer/license.html',
      'main/agent-flow-c0.js'
    ]) {
      write(f)
      expect(() => checkEntries(dir, false, true)).toThrow()
      rmSync(join(dir, f))
    }
    expect(() => checkEntries(dir, true, true)).toThrow('LITE_QA_CONFLICT')
  })
})
