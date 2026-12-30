import { describe, expect, it } from 'vitest'
import { GraphPatchOpSchema } from '@shared/agent-access/graph-ops'
import { remapMediaReferences } from '@shared/media-reference-remap'
import { persistedVideoMarkers, resolveVideoMarkerSnap } from '@shared/video-markers'

describe('video markers', () => {
  it('acquires the nearest eligible marker and releases after a wider drag', () => {
    const markers = [100, 130, 200]
    expect(resolveVideoMarkerSnap(107, markers, 1, null, 0, 500)).toBe(100)
    expect(resolveVideoMarkerSnap(111, markers, 1, 100, 0, 500)).toBe(100)
    expect(resolveVideoMarkerSnap(113, markers, 1, 100, 0, 500)).toBeNull()
    expect(resolveVideoMarkerSnap(125, markers, 1, null, 0, 500)).toBe(130)
    expect(resolveVideoMarkerSnap(125, markers, 1, null, 0, 129)).toBeNull()
    expect(resolveVideoMarkerSnap(102, markers, 1, 100, 101, 500)).toBeNull()
  })

  it('reads project snapshot markers and follows remapped media IDs', () => {
    const snapshot = { store: {
      'shape:source': { meta: { videoMarkers: [{ mediaId: 'media_a', timesMs: [250, -1, 0, 250] }] } }
    } }
    const imported = remapMediaReferences(snapshot, {
      ids: new Map([['media_a', 'media_b']]), paths: new Map()
    })
    expect(persistedVideoMarkers(imported, 'shape:source')).toEqual([{ mediaId: 'media_b', timesMs: [0, 250] }])
    expect(persistedVideoMarkers(undefined, 'shape:source')).toEqual([])
  })

  it('accepts typed marker updates on the existing external operation', () => {
    const input = { action: 'node.update', nodeId: 'shape:source', videoMarker: {
      action: 'add', mediaId: 'media_a', timeMs: 250
    } }
    expect(GraphPatchOpSchema.parse(input)).toEqual(input)
    expect(GraphPatchOpSchema.safeParse({ ...input, videoMarker: { ...input.videoMarker, timeMs: -1 } }).success)
      .toBe(false)
  })
})
