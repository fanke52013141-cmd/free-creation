import { createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TRUSTED_ROOT as DEVELOPMENT_ROOT } from '../src/main/security/license/trusted-root.generated'

// Public test-vector bytes only. No production root or private key is used.
const ed25519Spki = Buffer.from(
  '302a300506032b6570032100d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
  'hex'
)

function keyRecord(der: Buffer) {
  return {
    kid: `sha256-${createHash('sha256').update(der).digest('hex')}`,
    publicKey: der.toString('base64url')
  }
}

const testRoot = keyRecord(ed25519Spki)
const x25519Spki = Buffer.from(ed25519Spki)
x25519Spki[8] = 0x6e

async function loadPolicy(input: {
  commercial?: boolean
  distribution?: boolean
  owner?: boolean
  root?: unknown
} = {}) {
  vi.resetModules()
  vi.stubGlobal('__CANVAS_COMMERCIAL_OFFLINE__', input.commercial)
  vi.stubGlobal('__CANVAS_DISTRIBUTION__', input.distribution)
  vi.stubGlobal('__CANVAS_OWNER__', input.owner)
  vi.stubGlobal('__CANVAS_COMMERCIAL_TRUSTED_ROOT__', input.root)
  const { resolveLicenseBootPolicy } = await import('../src/main/security/license/boot-policy')
  return {
    resolveLicenseBootPolicy,
    flags: await import('../src/shared/edition')
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('独立付费离线发行档的门禁', () => {
  it.each([true, false])('付费构建不理会开发放行；packaged=%s', async (packaged) => {
    const { resolveLicenseBootPolicy } = await loadPolicy({ commercial: true, root: testRoot })
    expect(resolveLicenseBootPolicy({ packaged, developmentBypassRequested: true })).toEqual(
      packaged ? { mode: 'commercial-gated', root: testRoot } : { mode: 'commercial-invalid' }
    )
  })

  it.each([
    ['未注入', undefined],
    ['空值', null],
    ['现有开发根', DEVELOPMENT_ROOT],
    ['未知字段', { ...testRoot, extra: true }],
    ['指纹不匹配', { ...testRoot, kid: 'sha256-' + 'a'.repeat(64) }],
    ['非 canonical SPKI', keyRecord(Buffer.concat([ed25519Spki, Buffer.from([0])]))],
    ['不是 Ed25519 算法', keyRecord(x25519Spki)]
  ])('%s：不可回退至默认根', async (_label, root) => {
    const { resolveLicenseBootPolicy } = await loadPolicy({ commercial: true, root })
    expect(resolveLicenseBootPolicy({ packaged: true, developmentBypassRequested: true })).toEqual({
      mode: 'commercial-invalid'
    })
  })

  it.each([{ distribution: true }, { owner: true }, { distribution: true, owner: true }])(
    '冲突发行档拒绝启动 %j',
    async (conflict) => {
      const { resolveLicenseBootPolicy, flags } = await loadPolicy({
        commercial: true,
        root: testRoot,
        ...conflict
      })
      expect(flags.DISTRIBUTION_EDITION).toBe(false)
      expect(flags.OWNER_EDITION).toBe(false)
      expect(flags.LICENSE_GATE_DISABLED).toBe(false)
      expect(resolveLicenseBootPolicy({ packaged: true, developmentBypassRequested: true })).toEqual({
        mode: 'commercial-invalid'
      })
    }
  )

  it.each([{ distribution: true }, { owner: true }])('保留现有免授权档 %j', async (mode) => {
    const { resolveLicenseBootPolicy } = await loadPolicy(mode)
    expect(resolveLicenseBootPolicy({ packaged: true, developmentBypassRequested: false })).toEqual({
      mode: 'disabled'
    })
  })

  it('仅历史未打包构建仍有开发放行；不改变历史打包门禁', async () => {
    const { resolveLicenseBootPolicy } = await loadPolicy()
    expect(resolveLicenseBootPolicy({ packaged: false, developmentBypassRequested: true })).toEqual({
      mode: 'development-bypass'
    })
    expect(resolveLicenseBootPolicy({ packaged: true, developmentBypassRequested: true })).toEqual({
      mode: 'legacy-gated'
    })
  })
})
