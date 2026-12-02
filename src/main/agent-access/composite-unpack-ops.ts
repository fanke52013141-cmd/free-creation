import { randomUUID } from 'node:crypto'
import { nodeContract } from '../../shared/agent-access/node-contracts'
import { readCompositeManifest } from '../../shared/composite/outputs'
import { CompositeUnpackError, planCompositeUnpack } from '../../shared/composite/unpack'
import { syncUnpackedSnapshot } from '../../shared/graph-snapshot-sync'
import { newSpanId, newTraceId } from '../../shared/observability'
import type { CanvasNode, PortDecl } from '../../shared/types'
import { emitGatewayEvent } from '../diagnostics/gateway-events'
import {
  archiveCompositeCapability,
  getCompositeCapability,
  getCompositeVersion
} from '../store/composite.repo'
import { getMediaAsset, getMediaAbsPath } from '../store/media.repo'
import { existsSync } from 'node:fs'
import * as projects from '../store/projects.repo'
import { DesktopAccessError } from './desktop'
import { assertProjectHasNoActiveTasks } from './project-delete-ops'

function reference(
  node: CanvasNode
): { capabilityId?: string; version?: string; contentHash?: string } | null {
  if (node.type !== 'composite' || typeof node.params.config !== 'string') return null
  try {
    const value = JSON.parse(node.params.config) as Record<string, unknown> | null
    return value && typeof value.capabilityId === 'string'
      ? {
          capabilityId: value.capabilityId,
          version: typeof value.version === 'string' ? value.version : undefined,
          contentHash: typeof value.contentHash === 'string' ? value.contentHash : undefined
        }
      : null
  } catch {
    return null
  }
}

function resolvePorts(
  typeId: string
): { type: CanvasNode['type']; version: number; ports: PortDecl[] } | null {
  const contract = nodeContract(typeId)
  if (!contract) return null
  return {
    type: contract.typeId as CanvasNode['type'],
    version: contract.contractVersion,
    ports: [...contract.ports.in, ...contract.ports.out].map((port): PortDecl => {
      const [schemaId, version] = port.schema?.split('@') ?? []
      return {
        ...port,
        name: port.name ?? port.id,
        type: port.type as PortDecl['type'],
        description: port.description ?? port.name ?? port.id,
        schema:
          schemaId && Number(version) > 0 ? { id: schemaId, version: Number(version) } : undefined
      }
    })
  }
}

export function unpackAndArchiveComposite(
  capabilityId: string,
  activeCanvas?: { id: string; graphVersion: number },
  context = { traceId: newTraceId(), spanId: newSpanId() }
): { capabilityId: string; deleted: boolean } {
  const attributes = { capabilityId }
  let phase = 'preflight'
  emitGatewayEvent('composite.unpack.started', '开始检查节点流实例拆分', context, {
    phase,
    attributes
  })
  try {
    if (!getCompositeCapability(capabilityId))
      throw new DesktopAccessError('NOT_FOUND', false, 'capability')
    const now = Date.now()
    let instanceCount = 0
    const changes = projects.listProjects().flatMap(({ id }) => {
      const file = projects.openProject(id)
      if (!file) throw new CompositeUnpackError('project-unreadable')
      if (activeCanvas?.id === id && activeCanvas.graphVersion !== file.meta.graphVersion)
        throw new DesktopAccessError('REVISION_CONFLICT', true, 'active-canvas')
      const instances = file.nodes.flatMap((node) => {
        const ref = reference(node)
        if (ref?.capabilityId !== capabilityId) {
          const cache = node.meta?.compositeManifest as { capabilityId?: unknown } | undefined
          if (!ref && node.type === 'composite' && cache?.capabilityId === capabilityId)
            throw new CompositeUnpackError('invalid-instance')
          return []
        }
        const inline = readCompositeManifest(String(node.params.config))
        const fixed = ref.version ? getCompositeVersion(capabilityId, ref.version) : null
        if (!inline && (!fixed || (ref.contentHash && ref.contentHash !== fixed.contentHash)))
          throw new CompositeUnpackError('fixed-version-missing')
        const manifest = inline ?? fixed!.manifest
        for (const internal of manifest.graph.nodes) {
          for (const media of internal.mediaRefs ?? []) {
            const registered = getMediaAsset(media.mediaId)
            const path = getMediaAbsPath(media.mediaPath)
            if (!registered || registered.path !== media.mediaPath || !path || !existsSync(path))
              throw new CompositeUnpackError('fixed-media-missing')
          }
        }
        return [{ node, manifest }]
      })
      if (!instances.length) return []
      assertProjectHasNoActiveTasks(id)
      instanceCount += instances.length
      const plan = planCompositeUnpack(file, instances, {
        now,
        nextId: () => `shape:${randomUUID()}`,
        resolvePorts
      })
      const tldrawSnapshot = syncUnpackedSnapshot(file, plan)
      const { nodes, edges, groups } = plan
      return [
        {
          id,
          expectedGraphVersion: file.meta.graphVersion,
          graph: { nodes, edges, groups },
          tldrawSnapshot
        }
      ]
    })
    phase = 'commit'
    projects.saveProjectGraphBatch(changes, () => {
      if (!archiveCompositeCapability(capabilityId, true, false))
        throw new DesktopAccessError('NOT_FOUND', false, 'capability')
    })
    emitGatewayEvent('composite.unpack.completed', '节点流实例已拆分并从库移除', context, {
      phase,
      attributes: { ...attributes, projectCount: changes.length, instanceCount }
    })
    return { capabilityId, deleted: true }
  } catch (error) {
    const code =
      error instanceof DesktopAccessError
        ? error.code
        : error instanceof CompositeUnpackError
          ? error.reason
          : error instanceof Error && /^[A-Z_]+$/.test(error.message)
            ? error.message
            : 'UNPACK_FAILED'
    emitGatewayEvent('composite.unpack.failed', '节点流实例拆分未完成', context, {
      phase,
      attributes: { ...attributes, code }
    })
    if (error instanceof DesktopAccessError) throw error
    throw new DesktopAccessError('COMPOSITE_UNPACK_FAILED', false, code)
  }
}
