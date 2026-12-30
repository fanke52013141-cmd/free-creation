import { it, expect } from 'vitest'
import { extractArtifacts } from '../src/main/agent-access/run-evidence'
import { collectWitnesses } from '../src/shared/agent-access/verify'
import type { ProjectFile } from '../src/shared/types'

function project(type: string): ProjectFile {
  const make = (runId: string, mediaId: string) => ({
    runId,
    startedAt: 20,
    status: 'success',
    outputValues: {
      'out-image': [{ kind: 'image', mediaId, mediaPath: '/private', name: 'private' }]
    }
  })
  return {
    nodes: [{ id: 'shape:a', type }],
    tldrawSnapshot: {
      store: {
        'shape:a': {
          type: 'node-card',
          meta: { nodeRun: make('B', 'current'), nodeRunHistory: [make('A', 'old')] }
        }
      }
    }
  } as unknown as ProjectFile
}
it('isolates receipts, deduplicates witnesses and does not leak private metadata', () => {
  const a = collectWitnesses(),
    b = collectWitnesses()
  a.record('shape:a', 'A')
  a.record('shape:a', 'A')
  b.record('shape:a', 'B')
  const file = project('image-gen')
  const artifacts = extractArtifacts(file, a.snapshot()!, 10)
  expect(artifacts).toHaveLength(1)
  expect(artifacts[0].mediaId).toBe('old')
  expect(JSON.stringify(artifacts)).not.toContain('private')
  expect(extractArtifacts(file, b.snapshot()!, 10)[0].mediaId).toBe('current')
  expect(extractArtifacts(project('image'), a.snapshot()!, 10)).toEqual([])
  expect(() => extractArtifacts(file, a.snapshot()!, 21)).toThrow('STALE')
  expect(() => extractArtifacts(file, [{ nodeId: 'shape:a', runId: 'missing' }], 0)).toThrow()
})
it('retains only media identifiers for evicted loop outputs', () => {
  const receipts = collectWitnesses()
  receipts.record('shape:a', 'item-1', {
    startedAt: 12,
    outputValues: {
      'out-image': [{ kind: 'image', mediaId: 'first', mediaPath: '/private' }],
      text: [{ kind: 'text', text: 'private' }]
    }
  })
  expect(JSON.stringify(receipts.snapshot())).not.toContain('private')
  expect(extractArtifacts(project('image-gen'), receipts.snapshot()!, 10)).toMatchObject([
    { mediaId: 'first', runId: 'item-1' }
  ])
  expect(() => extractArtifacts(project('image-gen'), receipts.snapshot()!, 15)).toThrow()
})
it('never silently seals the first 500 receipts of a larger job', () => {
  const collector = collectWitnesses()
  for (let i = 0; i < 501; i++) collector.record('shape:a', String(i))
  expect(collector.snapshot()).toBeUndefined()
})
