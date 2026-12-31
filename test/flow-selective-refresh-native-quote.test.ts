import { describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import {
  quoteDeterministicRefresh,
  type LocalRefreshQuoteFacts
} from '../src/main/agent-flow/selective-refresh-local-quote'
import {
  confirmNativeRefresh,
  refreshReviewPages
} from '../src/main/agent-flow/selective-refresh-native-confirm'
import type { RefreshPlan } from '../src/shared/agent-flow/selective-refresh-transport'
const op = {
  projectId: 'p',
  coordinatorId: 'c',
  runId: 'r',
  operationId: 'intent'
}
const plan: RefreshPlan = {
  selected: ['b'],
  required: ['a'],
  approvedCandidate: ['a', 'b'],
  retainedStale: ['other'],
  ready: ['a'],
  skipped: [],
  reasons: [{ nodeId: 'a', neededBy: 'b', reason: 'selector' }],
  blockers: []
}
function facts(): LocalRefreshQuoteFacts {
  return {
    ...op,
    scopeRevision: 'scope',
    nodes: [
      {
        nodeId: 'a',
        kind: 'capability',
        capability: 'text-pass@1',
        physicalType: 'processor',
        contractVersion: 1,
        snapshotType: 'processor',
        physicalConfig: { operation: 'pass' },
        snapshotConfig: '{"operation":"pass"}'
      },
      {
        nodeId: 'b',
        kind: 'capability',
        capability: 'text-template@1',
        physicalType: 'processor',
        contractVersion: 1,
        snapshotType: 'processor',
        physicalConfig: { operation: 'template', template: 'Hello {{value}}' },
        snapshotConfig: '{"operation":"template","template":"Hello {{value}}"}'
      }
    ]
  }
}
describe('real deterministic catalog class only; no fake remote price', () => {
  it('binds a reproducible zero upper bound to exact saved processor config and closure', () => {
    const f = facts(),
      a = quoteDeterministicRefresh(op, plan, f, 9999)
    expect(a).toMatchObject({ kind: 'bounded', maxMinorUnits: 0 })
    expect(quoteDeterministicRefresh(op, plan, f, 9999)).toEqual(a)
    f.nodes[1].physicalConfig = { operation: 'template', template: 'Changed' }
    expect(quoteDeterministicRefresh(op, plan, f, 9999)).toEqual({
      kind: 'unknown'
    })
    f.nodes[1].snapshotConfig = f.nodes[1].physicalConfig
    expect(quoteDeterministicRefresh(op, plan, f, 9999)).not.toEqual(a)
  })
  it('only an exact structured local built-in may replace the legacy ID, never a composite, remote, changed version or ambiguous declaration', () => {
    const quote = (f: LocalRefreshQuoteFacts) => quoteDeterministicRefresh(op, plan, f, 9999)
    const structured = (ref: unknown, legacy?: string) => {
      const f = facts()
      Object.assign(f.nodes[0], {capability:legacy, capabilityRef:ref})
      return f
    }
    const known = {kind:'node',id:'text-pass',version:'1'}
    expect(quote(structured(known))).toEqual(quote(facts()))
    const template = facts()
    Object.assign(template.nodes[1], {capability:undefined, capabilityRef:{kind:'node',id:'text-template',version:'1'}})
    expect(quote(template)).toEqual(quote(facts()))
    for (const ref of [undefined, null, {...known,kind:'composite'}, {...known,version:'2'},
      {...known,id:'ai-process'}, {...known, version:''}, {...known,id:' text-pass'}, {...known,extra:true}])
      expect(quote(structured(ref))).toEqual({kind:'unknown'})
    for (const ref of [known, {...known,kind:'composite'}, {...known,id:'remote'}])
      expect(quote(structured(ref, 'text-pass@1'))).toEqual({kind:'unknown'})
  })
  it('a mixed paid model, forged capability, missing saved proof or mismatched version cannot obtain synthetic zero', () => {
    for (const mutate of [
      (f: LocalRefreshQuoteFacts) => {
        f.nodes[1].physicalType = 'ai-process'
      },
      (f: LocalRefreshQuoteFacts) => {
        f.nodes[1].capability = 'ai-process@1'
      },
      (f: LocalRefreshQuoteFacts) => {
        f.nodes[1].contractVersion = 2
      },
      (f: LocalRefreshQuoteFacts) => {
        f.nodes[1].snapshotType = 'agent'
      },
      (f: LocalRefreshQuoteFacts) => {
        f.nodes[1].physicalConfig = { operation: 'pass' }
      },
      (f: LocalRefreshQuoteFacts) => {
        f.runId = 'other'
      },
      (f: LocalRefreshQuoteFacts) => {
        f.nodes.pop()
      }
    ]) {
      const f = facts()
      mutate(f)
      expect(quoteDeterministicRefresh(op, plan, f, 9999)).toEqual({
        kind: 'unknown'
      })
    }
  })
})
it('uses one owner and default cancel for all exact scope and cost pages; navigation denies any late click', async () => {
  const url = 'file:///tmp/refresh-fixture/index.html'
  const wc = Object.assign(new EventEmitter(), {
    mainFrame: { url, detached: false, isDestroyed: () => false },
    isDestroyed: () => false
  })
  const win = Object.assign(new EventEmitter(), {
    webContents: wc,
    isVisible: () => true,
    isDestroyed: () => false
  }) as unknown as BrowserWindow
  const input = {
    request: { ...op, selectedNodeIds: ['b'] },
    scope: plan,
    quote: {
      kind: 'bounded' as const,
      quoteId: 'price-fixture',
      currency: 'CNY',
      maxMinorUnits: 127,
      expiresAt: Date.now() + 60000
    }
  }
  const pages = refreshReviewPages(input, 'mcp', 'public-actor-fingerprint')
  const all = pages.join('')
  for (const s of [
    '"source":"mcp"',
    'public-actor-fingerprint',
    '"operationId":"intent"',
    '["a","b"]',
    '依赖环节',
    '["other"]',
    '"maxMinorUnits":127',
    'price-fixture',
    '不重新发送'
  ])
    expect(all).toContain(s)
  for (const deny of ['none', 'cancel', 'navigation'] as const) {
    let i = 0
    const approved = await confirmNativeRefresh(
      () => win,
      [url],
      input,
      'mcp',
      'public-actor-fingerprint',
      async (_w, opts) => {
        i++
        expect(opts.cancelId).toBe(0)
        expect(opts.defaultId).toBe(0)
        expect(opts.detail).toBe(pages[i - 1])
        if (deny === 'navigation' && i === 1) wc.emit('did-start-navigation')
        return { response: deny === 'cancel' && i === 1 ? 0 : 1 }
      }
    )
    expect(approved).toBe(deny === 'none')
    expect(i).toBe(deny === 'none' ? pages.length : 1)
  }
  let calls = 0
  expect(
    await confirmNativeRefresh(
      () => win,
      [url],
      { ...input, quote: { kind: 'unknown' } },
      'mcp',
      'actor',
      async () => {
        calls++
        return { response: 1 }
      }
    )
  ).toBe(false)
  expect(calls).toBe(0)
})

it('only a single host-proven actual C4 pure-text scope may obtain zero model fees', () => {
  const single: RefreshPlan = {
    selected: ['human'],
    required: [],
    approvedCandidate: ['human'],
    retainedStale: [],
    ready: ['human'],
    skipped: [],
    reasons: [],
    blockers: []
  }
  const f: LocalRefreshQuoteFacts = {
    ...op,
    scopeRevision: 'scope',
    nodes: [
      {
        nodeId: 'human',
        kind: 'human-task',
        physicalType: 'human-task',
        snapshotType: 'human-task',
        capability: undefined,
        contractVersion: 1,
        physicalConfig: { schemaVersion: 1, outputType: 'text' },
        snapshotConfig: '{"schemaVersion":1,"outputType":"text"}',
        supportedLocalHumanText: true
      }
    ]
  }
  expect(quoteDeterministicRefresh(op, single, f, 9999)).toMatchObject({
    kind: 'bounded',
    maxMinorUnits: 0
  })
  for (const mutate of [
    (n: LocalRefreshQuoteFacts['nodes'][0]) => {
      n.supportedLocalHumanText = false
    },
    (n: LocalRefreshQuoteFacts['nodes'][0]) => {
      n.snapshotType = 'processor'
    },
    (n: LocalRefreshQuoteFacts['nodes'][0]) => {
      n.contractVersion = 2
    },
    (n: LocalRefreshQuoteFacts['nodes'][0]) => {
      n.capability = 'text-pass@1'
    },
    (n: LocalRefreshQuoteFacts['nodes'][0]) => {
      n.physicalConfig = n.snapshotConfig = { schemaVersion: 1, outputType: 'image' }
    },
    (n: LocalRefreshQuoteFacts['nodes'][0]) => {
      n.physicalConfig = n.snapshotConfig = {
        schemaVersion: 1,
        outputType: 'text',
        arbitrary: true
      }
    }
  ]) {
    const bad = structuredClone(f)
    mutate(bad.nodes[0])
    expect(quoteDeterministicRefresh(op, single, bad, 9999)).toEqual({ kind: 'unknown' })
  }
  const mixed = structuredClone(f)
  mixed.nodes.push(facts().nodes[0])
  expect(
    quoteDeterministicRefresh(op, { ...single, approvedCandidate: ['a', 'human'] }, mixed, 9999)
  ).toEqual({ kind: 'unknown' })
})
