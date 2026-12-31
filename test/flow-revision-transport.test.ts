import { describe, expect, it } from 'vitest'
import {
  ACCESS_OPERATIONS,
  operationSpec,
  type AccessOperationId
} from '../src/shared/agent-access/registry'
import { IPC } from '../src/shared/contracts'
const names = [
  'previewAdoption',
  'applyAdoption',
  'inspectAdoption',
  'recoverAdoption',
  'cancelAdoption'
] as const
const preview = {
  projectId: 'p',
  nodeId: 's',
  coordinatorId: 'c',
  stageKey: 's',
  identity: { kind: 'run', runId: 'r' },
  branchId: 'b',
  expectedRevision: 3,
  baseVersionId: 'v1'
}
const ref = { projectId: 'p', revisionId: 'ticket' }
describe('typed public adoption transport', () => {
  it.each(names)('%s has one explicit transport channel and exact no-approval input', (name) => {
    const id = ('flowStage.' + name) as AccessOperationId
    expect(Object.hasOwn(ACCESS_OPERATIONS, id)).toBe(true)
    const spec = operationSpec(id)
    const data = name === 'previewAdoption' ? preview : ref
    expect(spec.input.safeParse(data).success).toBe(true)
    for (const extra of [
      { approved: true },
      { humanConfirmed: true },
      { actor: 'desktop' },
      { operationId: 'untrusted' },
      { source: '/tmp/x' }
    ])
      expect(spec.input.safeParse({ ...data, ...extra }).success).toBe(false)
    expect(Object.hasOwn(IPC.flowStage, name)).toBe(true)
    expect(spec.cost).toBe('none')
    expect(spec.effect === 'read').toBe(name === 'inspectAdoption')
    expect(spec.interactive === true).toBe(name === 'applyAdoption')
  })
})

import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import { vi } from 'vitest'
import {
  confirmNativeStageRevision,
  confirmNativeHistoryCopy,
  historyCopyPages,
  revisionConfirmationPages
} from '../src/main/agent-flow/stage-revision-native-confirm'
import { stageRevisionTransport } from '../src/main/agent-flow/stage-revision-transport'
import { publicStageReceipt } from '../src/main/agent-access/stage-workspace-ops'
import type { StageWorkspaceHost } from '../src/main/agent-flow/stage-workspace-host'
import type {
  StageRevisionHost,
  StageRevisionConfirmation
} from '../src/main/agent-flow/stage-revision-host'
import { workspaceFailure } from '../src/shared/agent-flow/workspace-errors'
const meta = {
  ...ref,
  revisionId: 'ticket',
  route: 'revision' as const,
  state: 'previewed' as const,
  stageKey: 's',
  affected: ['a'],
  retained: ['z'],
  expiresAt: 1234,
  cost: 'none' as const
}
const { projectId: _unused, ...receipt } = meta
const diff = {
  ...receipt,
  before: { kind: 'text' as const, text: 'private-before' },
  after: { kind: 'json' as const, data: { text: 'private-after' } }
}
const p = { source: 'cli' as const, id: 'a'.repeat(64) }
const body = { ...preview, operationId: 'ticket' }
it('replays preview only against live exact authorization; never stores draft material or silently confirms', async () => {
  let epoch = 'e1',
    allowed = true
  const w = {
    resolve: () => ({ access: { readBody: allowed, write: allowed, authorizationRevision: epoch } })
  } as unknown as StageWorkspaceHost
  const r = {
    preview: vi.fn(() => diff),
    inspect: vi.fn(() => receipt),
    apply: vi.fn(),
    cancel: vi.fn(),
    recover: vi.fn()
  } as unknown as StageRevisionHost
  expect(await stageRevisionTransport('previewAdoption', body, p, {}, w, r)).toEqual(receipt)
  const explicit = await stageRevisionTransport(
    'previewAdoption',
    body,
    p,
    { includeBody: true },
    w,
    r
  )
  expect(explicit).toEqual(diff)
  expect(JSON.stringify(publicStageReceipt('previewAdoption', explicit))).not.toMatch(
    /private|before|after/
  )
  expect(
    await stageRevisionTransport(
      'previewAdoption',
      body,
      p,
      { replay: true, receipt, receiptEpoch: 'e1' },
      w,
      r
    )
  ).toEqual(receipt)
  expect(r.preview).toHaveBeenCalledTimes(2)
  for (const flag of [
    { replay: true, receipt, receiptEpoch: 'old' },
    { replay: true, receipt, receiptEpoch: 'e1' }
  ]) {
    if (flag.receiptEpoch === 'e1') {
      epoch = 'e2'
      allowed = false
    }
    await expect(stageRevisionTransport('previewAdoption', body, p, flag, w, r)).rejects.toThrow(
      'WORKSPACE_FORBIDDEN'
    )
  }
  for (const op of ['applyAdoption', 'cancelAdoption', 'recoverAdoption'] as const)
    expect(await stageRevisionTransport(op, ref, p, { replay: true, receipt: null }, w, r)).toEqual(
      receipt
    )
  for (const fn of [r.apply, r.cancel, r.recover]) expect(fn).not.toHaveBeenCalled()
})
it('keeps exact native fields, all downstream branches and the last JSON bytes; no second approval after denial or navigation', async () => {
  const url = 'file:///tmp/d4-synthetic/index.html',
    wc = Object.assign(new EventEmitter(), {
      mainFrame: { url, detached: false, isDestroyed: () => false },
      isDestroyed: () => false
    })
  const win = Object.assign(new EventEmitter(), {
    webContents: wc,
    isVisible: () => true,
    isDestroyed: () => false
  }) as unknown as BrowserWindow
  const packet: StageRevisionConfirmation = {
    projectId: 'p',
    stageKey: 's',
    nodeId: 's',
    revisionId: 'revA',
    baseVersionId: 'baseV1',
    branchId: 'b',
    expectedRevision: 9,
    before: diff.before,
    after: { kind: 'json', data: { v: 'Q'.repeat(1500) + '♬FINAL\n\u202e' } },
    affected: ['d'],
    retained: ['z'],
    cost: 'none'
  }
  const pages = revisionConfirmationPages(packet)
  expect(pages.length).toBeGreaterThan(1)
  const full = pages.join('')
  for (const text of [
    'revA',
    'baseV1',
    '试稿修订 9',
    'private-before',
    'FINAL',
    '\\n',
    '\\u202e',
    '["d"]',
    '["z"]',
    '无模型费用'
  ])
    expect(full).toContain(text)
  for (const mode of ['ok', 'cancel', 'navigation'] as const) {
    const calls: string[] = []
    const result = await confirmNativeStageRevision(
      () => win,
      [url],
      packet,
      async (_w, opts) => {
        expect(opts.cancelId).toBe(0)
        expect(opts.defaultId).toBe(0)
        calls.push(opts.detail!)
        if (mode === 'navigation' && calls.length === 2) wc.emit('did-start-navigation')
        return { response: mode === 'cancel' && calls.length === 2 ? 0 : 1 }
      }
    )
    expect(result).toBe(mode === 'ok')
    expect(calls).toEqual(mode === 'ok' ? pages : pages.slice(0, 2))
  }
})
it('propagates named recoverable edit errors without serializing arbitrary source text', () => {
  for (const code of [
    'FLOW_STAGE_REVISION_INPUT_CHANGED',
    'FLOW_STAGE_REVISION_EXPIRED',
    'FLOW_STAGE_REVISION_CONFLICT',
    'FLOW_STAGE_REVISION_PROJECTION_PENDING',
    'FLOW_COMMAND_OUTCOME_UNKNOWN'
  ])
    expect(workspaceFailure(code)).toBe(code)
  expect(workspaceFailure('arbitrary private content')).toBe('STORAGE_UNAVAILABLE')
})

it('does not reset the real confirmation deadline on page 2; closing the owner cancels a late final click', async () => {
  const url = 'file:///tmp/d4-fixture/index.html',
    packet: StageRevisionConfirmation = {
      projectId: 'p',
      stageKey: 's',
      nodeId: 's',
      revisionId: 't',
      baseVersionId: 'v1',
      branchId: 'b',
      expectedRevision: 1,
      before: { kind: 'text', text: 'a'.repeat(550) },
      after: { kind: 'text', text: 'b'.repeat(900) },
      affected: [],
      retained: [],
      cost: 'none'
    }
  for (const mode of ['deadline', 'close'] as const) {
    vi.useFakeTimers()
    try {
      const wc = Object.assign(new EventEmitter(), {
        mainFrame: { url, detached: false, isDestroyed: () => false },
        isDestroyed: () => false
      })
      const window = Object.assign(new EventEmitter(), {
        webContents: wc,
        isVisible: () => true,
        isDestroyed: () => false
      })
      let count = 0,
        clicked: ((r: { response: number }) => void) | null = null,
        signal: AbortSignal | undefined
      const pending = confirmNativeStageRevision(
        () => window as unknown as BrowserWindow,
        [url],
        packet,
        async (_, opts) => {
          signal = opts.signal
          count++
          if (count === 1) {
            await new Promise((resolve) => setTimeout(resolve, 230000))
            return { response: 1 }
          }
          return new Promise<{ response: number }>((yes) => {
            clicked = yes
          })
        }
      )
      await vi.advanceTimersByTimeAsync(230001)
      expect(count).toBe(2)
      if (mode === 'close') window.emit('closed')
      else await vi.advanceTimersByTimeAsync(70000)
      await expect(pending).resolves.toBe(false)
      expect(signal?.aborted).toBe(true)
      const late = clicked as ((reply: { response: number }) => void) | null
      late?.({ response: 1 })
      expect(count).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  }
})

describe('U11 previously formal version -> independent trial is not adoption', () => {
  for (const [external, internal, read] of [
    ['flowStage.revisionHistory.list', 'listRevisionHistory', true],
    ['flowStage.revisionHistory.clone', 'cloneRevisionHistory', false]
  ] as const)
    it('publishes a strict scoped ' + external, () => {
      const spec = operationSpec(external as AccessOperationId)
      expect(spec).toBeDefined()
      const input = {
        projectId: preview.projectId,
        nodeId: preview.nodeId,
        coordinatorId: preview.coordinatorId,
        stageKey: preview.stageKey,
        identity: preview.identity,
        branchId: 'trial',
        ...(!read ? { historyVersionId: 'formal-old', expectedRevision: 1 } : {})
      }
      expect(spec.input.safeParse(input).success).toBe(true)
      expect(spec.input.safeParse({ ...input, humanConfirmed: true }).success).toBe(false)
      expect(spec.input.safeParse({ ...input, operationId: 'arbitrary-local-key' }).success).toBe(
        false
      )
      expect(spec.effect === 'read').toBe(read)
      expect(spec.interactive === true).toBe(!read)
      expect(IPC.flowStage).toHaveProperty(internal)
    })
})

it('U11 native copy names a distinct effect and binds every reviewed source, including non-text and non-ASCII tails', async () => {
  const url = 'file:///tmp/d4-history-qa/app.html'
  const wc = Object.assign(new EventEmitter(), {
    mainFrame: { url, detached: false, isDestroyed: () => false },
    isDestroyed: () => false
  })
  const win = Object.assign(new EventEmitter(), {
    webContents: wc,
    isVisible: () => true,
    isDestroyed: () => false
  }) as unknown as BrowserWindow
  const p = {
    projectId: 'project',
    runId: 'verifiedRun',
    nodeId: 's',
    stageKey: 'stageA',
    branchId: 'old-branch',
    expectedRevision: 2,
    versionId: 'historic-1',
    sourceTaskId: 'taskA',
    currentBaseVersionId: 'formalNow',
    operationId: 'cloneOp',
    content: { kind: 'json' as const, data: { v: '红'.repeat(600) + 'END\u202e' } }
  }
  const pages = historyCopyPages(p),
    all = pages.join('')
  expect(pages.length).toBeGreaterThan(1)
  for (const label of [
    'verifiedRun',
    'taskA',
    'historic-1',
    'formalNow',
    'old-branch',
    'cloneOp',
    'END',
    '\\u202e',
    '不采用、不运行',
    '不继承'
  ])
    expect(all).toContain(label)
  for (const decline of [true, false]) {
    let i = 0
    const result = await confirmNativeHistoryCopy(
      () => win,
      [url],
      p,
      async (_w, opts) => {
        i++
        expect(opts.title).toContain('复制')
        expect(opts.defaultId).toBe(0)
        expect(opts.cancelId).toBe(0)
        expect(opts.buttons?.[0]).toBe('不复制')
        if (i === pages.length) expect(opts.buttons?.[1]).toBe('确认复制为独立试稿')
        return { response: i === 2 && decline ? 0 : 1 }
      }
    )
    expect(result).toBe(!decline)
    expect(i).toBe(decline ? 2 : pages.length)
  }
})

it('does not use a stale historical-copy receipt as grant to future branches or fresh authorization epochs', async () => {
  let reads = 0,
    clones = 0,
    epoch = 'E1',
    sourceVerified = true
  const valid = { branchId: 'new-independent', revision: 1, savedAt: 1700000000 }
  const r = {
    history: () => {
      reads++
      return {
        versions: sourceVerified
          ? [{ versionId: 'v0', taskId: 't', acceptedAt: 1, kind: 'text' }]
          : []
      }
    },
    cloneHistory: async () => {
      clones++
      return valid
    }
  } as unknown as StageRevisionHost
  const w = {
    resolve: () => ({ access: { readBody: true, write: true, authorizationRevision: epoch } })
  } as unknown as StageWorkspaceHost
  const p = { source: 'cli' as const, id: 'a'.repeat(64) }
  const target = {
    projectId: 'p',
    nodeId: 'n',
    stageKey: 'n',
    coordinatorId: 'root',
    identity: { kind: 'run', runId: 'R' },
    branchId: 'b',
    expectedRevision: 1,
    historyVersionId: 'v0',
    operationId: 'intent'
  }
  const stamps: string[] = []
  const ret = await stageRevisionTransport(
    'cloneRevisionHistory',
    target,
    p,
    { bindEpoch: (s) => stamps.push(s) },
    w,
    r
  )
  expect(ret).toEqual(valid)
  expect(stamps).toEqual(['E1'])
  const receipt = publicStageReceipt('cloneRevisionHistory', ret)
  await expect(
    stageRevisionTransport(
      'cloneRevisionHistory',
      target,
      p,
      { replay: true, receiptEpoch: 'E1', receipt },
      w,
      r
    )
  ).resolves.toEqual(valid)
  expect(clones).toBe(1)
  expect(reads).toBe(1)
  epoch = 'E2'
  await expect(
    stageRevisionTransport(
      'cloneRevisionHistory',
      target,
      p,
      { replay: true, receiptEpoch: 'E1', receipt },
      w,
      r
    )
  ).rejects.toThrow('WORKSPACE_FORBIDDEN')
  expect(reads).toBe(1)
  expect(clones).toBe(1)
  epoch = 'E1'
  sourceVerified = false
  await expect(
    stageRevisionTransport(
      'cloneRevisionHistory',
      target,
      p,
      { replay: true, receiptEpoch: 'E1', receipt },
      w,
      r
    )
  ).rejects.toThrow('WORKSPACE_HISTORY_UNVERIFIED')
  expect(clones).toBe(1)
})


// A terminal adoption changed the current formal binding. A generic replay must ask the
// ticket's authority (which still checks the original actor/epoch), not serve cached text
// or mistake a lawful old receipt for a request to mutate the new version.
it('reads a terminal original receipt without rebinding its old draft to the successor', async () => {
  const terminal={...receipt,state:'projected' as const,versionId:'v2'}
  let revoked=false
  const w={resolve:vi.fn(()=>{throw Error('WORKSPACE_NOT_FOUND')})} as unknown as StageWorkspaceHost
  const r={inspect:vi.fn(()=>{if(revoked)throw Error('WORKSPACE_FORBIDDEN');return terminal}),preview:vi.fn(),apply:vi.fn()} as unknown as StageRevisionHost
  const f={replay:true,receipt,receiptEpoch:'e1',includeBody:true}
  expect(await stageRevisionTransport('previewAdoption',body,p,f,w,r)).toEqual(terminal)
  expect(w.resolve).not.toHaveBeenCalled()
  expect(r.preview).not.toHaveBeenCalled()
  revoked=true
  await expect(stageRevisionTransport('previewAdoption',body,p,f,w,r)).rejects.toThrow('WORKSPACE_FORBIDDEN')
  expect(r.preview).not.toHaveBeenCalled()
})
