import { describe, expect, it } from 'vitest'
import { createSnapshotProposalInbox } from '../src/renderer/src/canvas/agent-snapshot-proposals'
import { ACCESS_OPERATIONS, toolInputSchema } from '../src/shared/agent-access/registry'
import { buildMcpToolsList } from '../src/local-agent/mcp-profile'

const p = 'project_a',
  s = 'snapshot_a'
const h = 'c214da20-c6e6-462e-9b75-715fd7c59c30',
  h2 = 'c214da20-c6e6-462e-9b75-715fd7c59c32'
const id = 'c214da20-c6e6-462e-9b75-715fd7c59c31'
const id2 = 'c214da20-c6e6-462e-9b75-715fd7c59c33'
function fixture() {
  const map = new Map<string, string>()
  let time = 2_000_000
  const disk = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, v: string) => {
      map.set(key, v)
    }
  }
  const open = (host: string) => createSnapshotProposalInbox(disk, host, () => time)
  return {
    inbox: open(h),
    open,
    disk,
    advance: () => {
      time += 300_001
    }
  }
}
describe('open canvas restore proposal bridge', () => {
  it('requires an active listener, healthy local receipt storage, and strict scope', () => {
    const { inbox, disk } = fixture()
    expect(() => inbox.request(p, s, id)).toThrow('HOST_NOT_READY')
    inbox.subscribe(p, () => {})
    disk.setItem = () => {
      throw new Error('disk')
    }
    expect(() => inbox.request(p, s, id)).toThrow('PROPOSAL_STORAGE_UNAVAILABLE')
    expect(() => inbox.read('other', id)).toThrow('PROPOSAL_NOT_FOUND')
  })
  it('offers one human-visible preview for retries; receipt is not approval', () => {
    const { inbox } = fixture()
    let seen = 0
    inbox.subscribe(p, () => {
      seen++
    })
    expect(inbox.request(p, s, id).status).toBe('preparing')
    expect(inbox.request(p, s, id).status).toBe('preparing')
    expect(() => inbox.request(p, 'different', id)).toThrow('IDEMPOTENCY_CONFLICT')
    expect(() => inbox.request(p, s, id2)).toThrow('RESOURCE_BUSY')
    expect(seen).toBe(1)
    expect(inbox.update(p, id, 'applying', { restoreId: 'r1' })).toBe(false)
    expect(inbox.update(p, id, 'restored', { graphVersion: 2, checkpointSnapshotId: 'c' })).toBe(
      false
    )
  })
  it('persists only validated counts and identifiers through a successful restart', () => {
    const { inbox, open } = fixture()
    inbox.subscribe(p, () => {})
    inbox.request(p, s, id)
    expect(inbox.update(p, id, 'awaiting_confirmation', { reason: 'secret path' })).toBe(false)
    expect(
      inbox.update(p, id, 'awaiting_confirmation', {
        changes: { added: 0, removed: 2, modified: 1 }
      })
    ).toBe(true)
    expect(inbox.update(p, id, 'applying')).toBe(false)
    expect(inbox.update(p, id, 'applying', { restoreId: 'r1' })).toBe(true)
    expect(inbox.update(p, id, 'applying', { restoreId: 'r1' })).toBe(false)
    expect(inbox.update(p, id, 'restored')).toBe(false)
    expect(inbox.update(p, id, 'restored', { checkpointSnapshotId: 'c1', graphVersion: 4 })).toBe(
      true
    )
    expect(open(h2).read(p, id)).toMatchObject({
      status: 'restored',
      checkpointSnapshotId: 'c1',
      graphVersion: 4
    })
    expect(open(h2).request(p, s, id).status).toBe('restored')
  })
  it('never applies an expired, abandoned or rebooted preview', () => {
    const { inbox, open, advance } = fixture()
    const off = inbox.subscribe(p, () => {})
    inbox.request(p, s, id)
    inbox.update(p, id, 'awaiting_confirmation')
    expect(open(h2).read(p, id).status).toBe('stale')
    advance()
    expect(inbox.update(p, id, 'applying', { restoreId: 'r1' })).toBe(false)
    inbox.request(p, s, id2)
    off()
    expect(inbox.read(p, id2).status).toBe('stale')
    inbox.subscribe(p, () => {})
    expect(inbox.update(p, id2, 'applying', { restoreId: 'r2' })).toBe(false)
  })
  it('does not replay an interrupted application or let a late callback claim success', () => {
    const { inbox, open } = fixture()
    inbox.subscribe(p, () => {})
    inbox.request(p, s, id)
    inbox.update(p, id, 'awaiting_confirmation')
    inbox.update(p, id, 'applying', { restoreId: 'r1' })
    expect(open(h2).request(p, s, id)).toMatchObject({ status: 'unknown', restoreId: 'r1' })
    expect(
      open(h2).update(p, id, 'restored', { checkpointSnapshotId: 'c1', graphVersion: 4 })
    ).toBe(false)
  })
  it('reconciles after restart without reopening a preview or applying again', async () => {
    const { inbox, open } = fixture()
    inbox.subscribe(p, () => {})
    inbox.request(p, s, id)
    inbox.update(p, id, 'awaiting_confirmation')
    inbox.update(p, id, 'applying', { restoreId: 'r1' })
    const restarted = open(h2)
    const proof = {
      projectId: p,
      snapshotId: s,
      restoreId: 'r1',
      outcome: 'applied',
      graphVersion: 7,
      checkpointSnapshotId: 'c'
    }
    expect(
      (
        await restarted.resolve(
          p,
          id,
          async () => null,
          () => true
        )
      ).status
    ).toBe('unknown')
    await expect(
      restarted.resolve(
        p,
        id,
        async () => proof,
        () => false
      )
    ).rejects.toThrow('DESKTOP_CHANGED')
    expect(
      (
        await restarted.resolve(
          p,
          id,
          async () => ({ ...proof, snapshotId: 'unrelated' }),
          () => true
        )
      ).status
    ).toBe('unknown')
    expect(
      await restarted.resolve(
        p,
        id,
        async (identity) => {
          expect(identity).toEqual({ projectId: p, restoreId: 'r1' })
          return proof
        },
        () => true
      )
    ).toMatchObject({ status: 'restored', graphVersion: 7, checkpointSnapshotId: 'c' })
    expect(open(h).read(p, id).status).toBe('restored')
  })
  it('publishes request and status via full MCP, but never remote confirmation', () => {
    expect(ACCESS_OPERATIONS['history.restore.request'].effect).toBe('write')
    expect(ACCESS_OPERATIONS['history.restore.status'].effect).toBe('read')
    expect(Object.keys(ACCESS_OPERATIONS)).not.toContain('history.restore.confirm')
    const args = ACCESS_OPERATIONS['history.restore.request'].input
    expect(
      args.safeParse({ projectId: p, snapshotId: s, proposalId: id, confirm: true }).success
    ).toBe(false)
    expect(toolInputSchema('history.restore.request')).toBeDefined()
    expect(buildMcpToolsList('full').map((t) => t.name)).toEqual(
      expect.arrayContaining(['history_restore_request', 'history_restore_status'])
    )
  })
})
