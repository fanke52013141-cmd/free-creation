import type { CanvasNode } from '../../src/shared/types'
import { DesktopAccessError, type AccessDesktop } from '../../src/main/agent-access/desktop'
import { openProject, saveProject } from '../../src/main/store/projects.repo'

/** 受控权威宿主：按 graph.patch 载荷应用节点/连线并经正式保存落盘，随后回执 ID 映射。 */
export function createFakeHost(options: {
  failBeforeCommit?: DesktopAccessError
  failAfterCommit?: DesktopAccessError
} = {}): { host: AccessDesktop; calls: any[] } {
  const calls: any[] = []
  const host: AccessDesktop = {
    ask: async () => ({ authorized: false }),
    run: async (request, commit) => {
      calls.push(request)
      if (request.action !== 'graph-patch')
        throw new DesktopAccessError('UNEXPECTED_ACTION', false)
      const projectId = String(request.projectId)
      const before = openProject(projectId)!
      if (options.failBeforeCommit) throw options.failBeforeCommit
      commit?.(before.meta.graphVersion)
      if (options.failAfterCommit) throw options.failAfterCommit
      const nodes = [...before.nodes]
      const edges = [...before.edges]
      const refs = new Map<string, string>()
      const created: Array<{ ref?: string; nodeId: string }> = []
      let nodeCreated = 0
      let edgeCreated = 0
      let counter = 0
      for (const raw of (request.ops ?? []) as any[]) {
        counter += 1
        if (raw.action === 'node.create') {
          const id = `shape:host-${counter}`
          if (raw.ref) refs.set(raw.ref, id)
          const config = raw.config ? JSON.stringify(raw.config) : ''
          nodes.push({
            id,
            type: raw.nodeType,
            contractVersion: 1,
            title: raw.title ?? raw.nodeType,
            x: raw.x,
            y: raw.y,
            w: raw.w ?? 340,
            h: raw.h ?? 260,
            ports: [],
            params: {
              ...(config ? { config } : {}),
              ...(raw.media ? { mediaMime: 'image/png' } : {})
            },
            content: raw.media
              ? { kind: 'media', mediaId: raw.media.mediaId }
              : raw.text
                ? { kind: 'text', text: raw.text }
                : { kind: 'empty' },
            exec: { status: 'idle' },
            meta: { source: 'input', createdAt: 2 }
          } as CanvasNode)
          created.push({ ...(raw.ref ? { ref: raw.ref } : {}), nodeId: id })
          nodeCreated += 1
          continue
        }
        if (raw.action === 'edge.create') {
          const id = `shape:host-edge-${counter}`
          edges.push({
            id,
            from: { nodeId: refs.get(raw.from.nodeId) ?? raw.from.nodeId, portId: raw.from.portId },
            to: { nodeId: refs.get(raw.to.nodeId) ?? raw.to.nodeId, portId: raw.to.portId },
            ...(raw.connectOrder ? { connectOrder: raw.connectOrder } : {})
          })
          created.push({ ...(raw.ref ? { ref: raw.ref } : {}), nodeId: id })
          edgeCreated += 1
          continue
        }
        throw new DesktopAccessError('UNEXPECTED_OP', false)
      }
      const saved = saveProject({
        id: projectId,
        expectedGraphVersion: before.meta.graphVersion,
        graph: { nodes, edges, groups: before.groups }
      })!
      return {
        graphVersion: saved.graphVersion,
        result: { created, counts: { nodeCreated, nodeUpdated: 0, nodeDeleted: 0, edgeCreated, edgeDeleted: 0 } }
      }
    }
  }
  return { host, calls }
}
