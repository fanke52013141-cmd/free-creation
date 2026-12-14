import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalAccessLifecycle } from '../src/main/agent-access/server-lifecycle'
import { writeWindowsDescriptor } from '../src/main/agent-access/windows-descriptor-acl'

const acl = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ spawnSync: acl }))

describe('Windows Agent discovery file ACL startup', () => {
  let directory: string
  let temporary: string
  const payload = '{"marker":"descriptor-test-only"}'

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'descriptor-acl-'))
    temporary = join(directory, "[项目] $data's file.tmp")
    acl.mockReset()
  })

  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  it('sends the literal path separately, applies the owner-only ACL, then writes data', () => {
    acl.mockImplementationOnce(
      (exe: string, args: string[], options: { env: Record<string, string> }) => {
        expect(exe).toBe('powershell.exe')
        expect(args.slice(0, -1)).toEqual([
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand'
        ])
        expect(options).toMatchObject({
          env: { CANVAS_AGENT_DESCRIPTOR_PATH: temporary },
          timeout: 10_000,
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'ignore']
        })
        expect(readFileSync(temporary, 'utf8')).toBe('')
        const script = Buffer.from(args[4], 'base64').toString('utf16le')
        expect(script).not.toContain(temporary)
        expect(script).not.toContain('Add-Type')
        expect(script).toContain('[System.Security.Principal.WindowsIdentity]::GetCurrent()')
        expect(script).toContain('$sid = $identity.User')
        expect(script).toContain('$acl.SetOwner($sid)')
        expect(script).toContain('$acl.SetAccessRuleProtection($true, $false)')
        expect(script).toContain('::FullControl')
        expect(script).toContain('::Allow')
        expect(script.match(/\$acl\.AddAccessRule\(/g)).toHaveLength(1)
        expect(script).toContain(
          '[System.IO.File]::SetAccessControl($env:CANVAS_AGENT_DESCRIPTOR_PATH, $acl)'
        )
        return { status: 0 }
      }
    )
    writeWindowsDescriptor(temporary, payload)
    expect(acl).toHaveBeenCalledTimes(1)
    expect(readFileSync(temporary, 'utf8')).toBe(payload)
  })

  it.each([
    [
      {
        status: null,
        error: Object.assign(new Error('private-child-error'), { code: 'ETIMEDOUT' })
      },
      'TIMEOUT'
    ],
    [
      { status: null, error: Object.assign(new Error('private-child-error'), { code: 'ENOENT' }) },
      'SPAWN'
    ],
    [{ status: 17, stderr: 'private-child-output' }, 'APPLY'],
    [{ status: 1, stderr: 'private-child-output' }, 'PROCESS'],
    [{ status: null, signal: 'SIGTERM' }, 'PROCESS']
  ])('fails closed and reports only a bounded reason: %#', async (result, reason) => {
    acl.mockImplementationOnce(() => {
      expect(readFileSync(temporary, 'utf8')).toBe('')
      return result
    })
    const report = vi.fn()
    const start = async (): Promise<never> => {
      writeWindowsDescriptor(temporary, payload)
      throw new Error('Expected ACL failure, reached publication')
    }
    const lifecycle = new LocalAccessLifecycle(start, report)
    await lifecycle.enable()
    expect(acl).toHaveBeenCalledTimes(1)
    expect(existsSync(temporary)).toBe(false)
    expect(report.mock.calls).toEqual([
      [false, { phase: 'descriptor-acl', code: 'WINDOWS_DESCRIPTOR_ACL_' + reason }]
    ])
    expect(JSON.stringify(report.mock.calls)).not.toMatch(/private-child|descriptor-test-only|项目/)
  })

  it('does not overwrite or remove a pre-existing file', () => {
    writeFileSync(temporary, 'existing data')
    expect(() => writeWindowsDescriptor(temporary, payload)).toThrow()
    expect(acl).not.toHaveBeenCalled()
    expect(readFileSync(temporary, 'utf8')).toBe('existing data')
  })
})
