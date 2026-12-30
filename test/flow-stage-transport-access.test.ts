import { describe, it, expect } from 'vitest'
import { WorkspaceTransportAccess } from '../src/main/agent-flow/workspace-transport-access'
import type { WorkspaceBinding } from '../src/main/agent-flow/stage-workspace-store'
const binding: WorkspaceBinding = {
  projectId: 'p',
  nodeId: 's',
  stageKey: 's',
  coordinatorId: 'c',
  identity: { kind: 'preparation', preparationId: 'a' }
}
const cli = { source: 'cli' as const, id: 'fixture-cli' },
  mcp = { source: 'mcp' as const, id: 'fixture-cli' },
  desktop = { source: 'desktop' as const, id: 'local-owner' }
describe('isolated access lifecycle, not human acceptance', () => {
  it('never inherits a grant across principal, branch, source, project, window, or expired lease', async () => {
    let win: object | null = {},
      time = 10
    const h = new WorkspaceTransportAccess(
      () => win,
      () => time
    )
    expect(h.rights(cli, binding, 'b').readBody).toBe(false)
    const grant = await h.request(
      cli,
      binding,
      'b',
      'read',
      'fixture',
      false,
      async () => true,
      () => true
    )
    expect(h.rights(cli, binding, 'b')).toMatchObject({ readBody: true, write: false })
    for (const r of [
      h.rights(mcp, binding, 'b'),
      h.rights({ ...cli, id: 'other' }, binding, 'b'),
      h.rights(cli, binding, 'sibling'),
      h.rights(cli, { ...binding, projectId: 'other' }, 'b')
    ])
      expect(r.readBody).toBe(false)
    time = grant.expiresAt
    expect(h.rights(cli, binding, 'b').readBody).toBe(false)
    let prompts = 0
    await expect(
      h.request(
        cli,
        binding,
        'b',
        'read',
        'fixture',
        true,
        async () => {
          prompts++
          return true
        },
        () => true
      )
    ).rejects.toThrow('WORKSPACE_GRANT_EXPIRED')
    expect(prompts).toBe(0)
    await h.request(
      cli,
      binding,
      'b',
      'edit',
      'fresh',
      false,
      async () => true,
      () => true
    )
    win = {}
    expect(h.rights(cli, binding, 'b').write).toBe(false)
  })
  it('refuses late positive confirmation at the client decision deadline', async () => {
    let now = 0
    const doc = {},
      h = new WorkspaceTransportAccess(
        () => doc,
        () => now
      )
    await expect(
      h.request(
        cli,
        binding,
        'b',
        'edit',
        'timed-out',
        false,
        async () => {
          now = 300000
          return true
        },
        () => true
      )
    ).rejects.toThrow('WORKSPACE_BINDING_CHANGED')
    expect(h.rights(cli, binding, 'b').readBody).toBe(false)
  })
  it('all expiry/revocation paths fail closed, pending decision cannot widen permission', async () => {
    const win = {},
      h = new WorkspaceTransportAccess(() => win)
    let resolve!: (result: boolean) => void
    const allow = h.request(
      cli,
      binding,
      'b',
      'edit',
      'delayed',
      false,
      () =>
        new Promise((r) => {
          resolve = r
        }),
      () => true
    )
    h.revoke(desktop, binding, 'b')
    resolve(true)
    await expect(allow).rejects.toThrow('WORKSPACE_BINDING_CHANGED')
    expect(h.rights(cli, binding, 'b').write).toBe(false)
    await expect(
      h.request(
        cli,
        binding,
        'b',
        'edit',
        'denied',
        false,
        async () => false,
        () => true
      )
    ).rejects.toThrow('WORKSPACE_ACCESS_DENIED')
    expect(h.rights(cli, binding, 'b').write).toBe(false)
  })
})
