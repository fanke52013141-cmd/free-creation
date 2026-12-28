import type { CompositeManifest } from '../../shared/composite/manifest'
import type { CompositeVersionRecord } from '../../shared/composite/types'
import { GraphVersionConflictError } from '../../shared/graph-snapshot-sync'
import { getCompositeCapability, getVerifiedCompositeVersion } from '../store/composite.repo'
import * as projects from '../store/projects.repo'
import {
  insertNodeLibraryEntry,
  type NodeLibraryContext,
  type NodeLibraryInsertEntry
} from './node-library-ops'
import { DesktopAccessError } from './desktop'

export type CompositeExpandContext = NodeLibraryContext

/**
 * Convert one verified immutable composite manifest into the same portable
 * entry shape consumed by the shared node-library insertion transaction.
 * Resolve media IDs against the active project only. Never trust embedded file paths.
 */
export function compositeExpandEntry(manifest: CompositeManifest): NodeLibraryInsertEntry {
  const nodeIndex = new Map(manifest.graph.nodes.map((node, index) => [node.id, index]))
  return {
    nodes: manifest.graph.nodes.map((node) => {
      const mediaRefs = (node.mediaRefs ?? []).map((media) => ({
        mediaId: media.mediaId,
        mime: media.mime,
        name: node.title
      }))
      return {
        nodeType: node.nodeType,
        title: node.title,
        dx: node.dx,
        dy: node.dy,
        w: node.w,
        h: node.h,
        ...(node.text !== undefined ? { text: node.text } : {}),
        ...(node.config !== undefined ? { config: node.config } : {}),
        ...(mediaRefs[0] ? { media: mediaRefs[0] } : {}),
        ...(mediaRefs.length ? { mediaRefs } : {})
      }
    }),
    edges: manifest.graph.edges.map((edge) => {
      const fromIdx = nodeIndex.get(edge.from.nodeId)
      const toIdx = nodeIndex.get(edge.to.nodeId)
      if (fromIdx === undefined || toIdx === undefined)
        throw new DesktopAccessError('STORAGE_INCONSISTENT', true, 'composite-expand-edge-node')
      return {
        fromIdx,
        toIdx,
        fromPort: edge.from.portId,
        toPort: edge.to.portId,
        ...(edge.order !== undefined ? { connectOrder: edge.order } : {})
      }
    })
  }
}

function fixedVersion(capabilityId: string, requested: unknown): CompositeVersionRecord {
  const capability = getCompositeCapability(capabilityId)
  if (!capability) throw new DesktopAccessError('NOT_FOUND', false, 'capability')
  const version = typeof requested === 'string' ? requested : capability.latestVersion
  if (!version) throw new DesktopAccessError('NOT_FOUND', false, 'published-version')
  const record = getVerifiedCompositeVersion(capabilityId, version)
  if (!record) throw new DesktopAccessError('NOT_FOUND', false, 'published-version')
  return record
}

/**
 * Materialize a published fixed version as an editable copy in the active
 * canvas.  It neither replaces existing instances nor changes publication or
 * run history.  The actual graph mutation and media transaction are shared
 * with node.library.insert, keeping GUI/CLI/MCP on one storage-safe path.
 */
export async function runCompositeExpand(
  input: Record<string, unknown>,
  context: CompositeExpandContext
): Promise<{
  projectId: string
  capabilityId: string
  version: string
  graphVersion: number
  saved: true
  created: Array<{ ref?: string; nodeId: string }>
  applied: { nodeCreated: number; nodeUpdated: number; nodeDeleted: number; edgeCreated: number; edgeDeleted: number }
  media: Array<{ sourceMediaId: string; mediaId: string }>
}> {
  const projectId = String(input.projectId ?? '')
  if (context.activeProjectId() !== projectId || !context.desktop)
    throw new DesktopAccessError('ACTIVE_PROJECT_REQUIRED', false, 'desktop-ownership')
  const expected = input.expectedGraphVersion
  const file = projects.openProject(projectId)
  if (!file) throw new DesktopAccessError('NOT_FOUND', false, 'read')
  if (file.meta.graphVersion !== expected)
    throw new GraphVersionConflictError(Number(expected), file.meta.graphVersion)
  const record = fixedVersion(String(input.capabilityId ?? ''), input.version)
  const result = await insertNodeLibraryEntry(
    {
      projectId,
      expectedGraphVersion: Number(expected),
      origin: {
        x: typeof input.x === 'number' ? input.x : 0,
        y: typeof input.y === 'number' ? input.y : 0
      },
      entry: compositeExpandEntry(record.manifest),
      requireExistingTargetMedia: true
    },
    context
  ) as {
    graphVersion: number
    saved: true
    created: Array<{ ref?: string; nodeId: string }>
    applied: { nodeCreated: number; nodeUpdated: number; nodeDeleted: number; edgeCreated: number; edgeDeleted: number }
    media: Array<{ entryMediaId: string; mediaId: string }>
  }
  return {
    projectId,
    capabilityId: record.capabilityId,
    version: record.version,
    graphVersion: result.graphVersion,
    saved: true,
    created: result.created,
    applied: result.applied,
    media: result.media.map((item) => ({ sourceMediaId: item.entryMediaId, mediaId: item.mediaId }))
  }
}
