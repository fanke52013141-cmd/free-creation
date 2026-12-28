import { createTLStore, defaultBindingUtils, defaultTools, Editor, type TLShapeId } from 'tldraw'
import { stableInputJson } from '@shared/engine/input-fingerprint'
import { GUI_LOCAL_RUN_TASK_PREFIX } from '@shared/agent-access/desktop'
import { BackdropShapeUtil } from '../canvas/BackdropShape'
import { CarrierArrowUtil } from '../canvas/CarrierArrowUtil'
import { NodeCardUtil } from '../canvas/NodeCardShape'
import { deriveGraph } from '../canvas/graph'
import { mergeUnsavedLocalRecords } from '../canvas/external-reload'
import { reportCanvasFailure } from '../canvas/canvas-diagnostics'
import { useAppStore } from '../stores/app'
import { useEditorStore } from '../stores/editor'
import { useSaveCoordinator, waitForCanvasCommit } from '../stores/save-coordinator'
import { nodeLifetime } from './node-lifetime'

type Snapshot = ReturnType<Editor['store']['getStoreSnapshot']>
interface DetachedCanvas {
  editor: Editor
  baseline: Snapshot
  version: number
  writes: Promise<void>
  owners: Set<ImageRun>
  projectName: string
  dispose: () => void
}
interface ImageRun {
  source: Editor
  nodeId: TLShapeId
  ready: boolean
  traceId: string
  runId: string
  signal?: AbortSignal
  detached?: DetachedCanvas
}

interface TrackedImageRun {
  editor: Editor
  ownsNode: () => boolean
  isDetached: () => boolean
  ready: () => void
  finish: () => Promise<string | undefined>
}

const imageRuns = new Map<string, Map<string, ImageRun>>()
const detachedByProject = new Map<string, DetachedCanvas>()

export function canLeaveImageTask(projectId: string, nodeId: string): boolean {
  return imageRuns.get(projectId)?.get(nodeId)?.ready === true
}

export function canLeaveDesktopImage(projectId: string, signal: AbortSignal): boolean {
  return [...(imageRuns.get(projectId)?.values() ?? [])].some(
    (run) => run.signal === signal && run.ready
  )
}

export async function waitForBackgroundImageWrite(projectId: string): Promise<void> {
  await detachedByProject.get(projectId)?.writes
}

/** A run may transfer after its renderer-only input and occupancy checks finish. */
export function trackBackgroundImageRun(
  source: Editor,
  projectId: string,
  nodeId: TLShapeId,
  context: { traceId: string; runId: string; signal?: AbortSignal }
): TrackedImageRun {
  const projectRuns = imageRuns.get(projectId) ?? new Map<string, ImageRun>()
  const run: ImageRun = { source, nodeId, ready: false, ...context }
  const alive = nodeLifetime(source, nodeId)
  imageRuns.set(projectId, projectRuns)
  projectRuns.set(nodeId, run)
  const editor = new Proxy(source, {
    get(_target, key) {
      const owner = run.detached?.editor ?? source
      const value = Reflect.get(owner, key, owner)
      // Resolve at call time too: executors may capture a method before an await.
      return typeof value === 'function'
        ? (...args: unknown[]) => {
            const current = run.detached?.editor ?? source
            return Reflect.apply(Reflect.get(current, key, current), current, args)
          }
        : value
    }
  })
  return {
    editor,
    ownsNode: () => (run.detached ? Boolean(run.detached.editor.getShape(nodeId)) : alive()),
    isDetached: () => Boolean(run.detached),
    ready: () => {
      run.ready = true
    },
    finish: async (): Promise<string | undefined> => {
      try {
        if (!run.detached) return undefined
        const canvas = run.detached
        const task = canvas.writes.then(() => commitBackgroundImage(projectId, canvas))
        canvas.writes = task.catch(() => undefined)
        await task.catch((error: unknown) => {
          reportCanvasFailure(projectId, 'background-image-commit', {
            traceId: run.traceId,
            runId: run.runId,
            nodeId
          })
          throw error
        })
        return canvas.projectName
      } finally {
        const canvas = run.detached
        canvas?.owners.delete(run)
        if (canvas && canvas.owners.size === 0) canvas.dispose()
        if (projectRuns.get(nodeId) === run) projectRuns.delete(nodeId)
        if (!projectRuns.size) imageRuns.delete(projectId)
      }
    }
  }
}

/** Called synchronously after the final save barrier and immediately before committing navigation. */
export function detachBackgroundImages(projectId: string, source: Editor, version: number): void {
  const runs = [...(imageRuns.get(projectId)?.values() ?? [])].filter(
    (run) => run.source === source && run.ready && !run.detached && source.getShape(run.nodeId)
  )
  if (!runs.length) return
  if (detachedByProject.has(projectId)) throw new Error('原画布的生图结果正在保存，请稍后切换')
  const shapeUtils = [NodeCardUtil, CarrierArrowUtil, BackdropShapeUtil]
  const store = createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils })
  const container = document.createElement('div')
  const editor = new Editor({
    store,
    shapeUtils,
    bindingUtils: defaultBindingUtils,
    tools: defaultTools,
    getContainer: () => container
  })
  try {
    store.loadStoreSnapshot(source.store.getStoreSnapshot('document'))
    editor.setCurrentPage(source.getCurrentPageId())
  } catch (error) {
    editor.dispose()
    for (const run of runs)
      reportCanvasFailure(projectId, 'background-image-handoff', {
        traceId: run.traceId,
        runId: run.runId,
        nodeId: run.nodeId
      })
    throw error
  }
  const canvas: DetachedCanvas = {
    editor,
    version,
    baseline: store.getStoreSnapshot('document'),
    writes: Promise.resolve(),
    owners: new Set(runs),
    projectName: useAppStore.getState().currentProject?.name ?? '原项目',
    dispose: () => {
      detachedByProject.delete(projectId)
      editor.dispose()
      // The ordinary activity watcher remains authoritative for queue work. This
      // separate reservation covers the gap from queue release to save receipt.
      window.api.reportLocalAgentTask?.({
        taskId: GUI_LOCAL_RUN_TASK_PREFIX + 'background-image',
        projectId,
        status: 'completed'
      })
    }
  }
  detachedByProject.set(projectId, canvas)
  window.api.reportLocalAgentTask?.({
    taskId: GUI_LOCAL_RUN_TASK_PREFIX + 'background-image',
    projectId,
    status: 'running'
  })
  for (const run of runs) run.detached = canvas
}

async function commitBackgroundImage(projectId: string, canvas: DetachedCanvas): Promise<void> {
  const snapshot = canvas.editor.store.getStoreSnapshot('document')
  const originIsVisible = useAppStore.getState().currentProject?.id === projectId
  const active = originIsVisible ? useEditorStore.getState().editor : null
  if (active && useSaveCoordinator.getState().deps?.projectId === projectId) {
    const live = active.store.getStoreSnapshot('document')
    const summary = { changed: 0, conflicts: 0 }
    const merged = mergeUnsavedLocalRecords(live, snapshot, canvas.baseline, summary)
    if (summary.conflicts || !sameUpstreamDocument(canvas, active, live))
      throw new Error('BACKGROUND_IMAGE_CONFLICT')
    if (summary.changed > 0) {
      const changed = Object.values(snapshot.store).filter(
        (record) => merged.store[record.id] !== live.store[record.id]
      )
      active.run(() => active.store.put(changed))
      await waitForCanvasCommit(projectId)
    }
    canvas.version = useSaveCoordinator.getState().deps?.getGraphVersion?.() ?? canvas.version
  } else {
    const saved = await window.api.saveProject({
      id: projectId,
      backgroundImage: true,
      tldrawSnapshot: snapshot,
      graph: deriveGraph(canvas.editor),
      expectedGraphVersion: canvas.version
    })
    if (!saved.ok || !saved.data || saved.data.graphVersion <= canvas.version)
      throw new Error('BACKGROUND_IMAGE_SAVE_FAILED')
    canvas.version = saved.data.graphVersion
  }
  canvas.baseline = snapshot
}

function sameUpstreamDocument(canvas: DetachedCanvas, active: Editor, live: Snapshot): boolean {
  const roots = [...canvas.owners].map((run) => run.nodeId as string)
  type Edges = ReturnType<typeof deriveGraph>['edges']
  const projectInputs = (editor: Editor): { upstream: Set<string>; edges: Edges } => {
    const incoming = new Map<string, Edges>()
    for (const edge of deriveGraph(editor).edges) {
      const edges = incoming.get(edge.to.nodeId) ?? []
      edges.push(edge)
      incoming.set(edge.to.nodeId, edges)
    }
    const upstream = new Set<string>()
    const visited = new Set<string>()
    const pending = [...roots]
    const edges: Edges = []
    for (let index = 0; index < pending.length; index += 1) {
      const id = pending[index]
      if (visited.has(id)) continue
      visited.add(id)
      for (const edge of incoming.get(id) ?? []) {
        upstream.add(edge.from.nodeId)
        pending.push(edge.from.nodeId)
        edges.push(edge)
      }
    }
    return { upstream, edges: edges.sort((a, b) => a.id.localeCompare(b.id)) }
  }
  const expected = projectInputs(canvas.editor)
  if (stableInputJson(expected.edges) !== stableInputJson(projectInputs(active).edges)) return false
  return [...expected.upstream].every(
    (id) => stableInputJson(canvas.baseline.store[id]) === stableInputJson(live.store[id])
  )
}

export function backgroundImageProjectName(projectId: string, nodeId: string): string | undefined {
  return imageRuns.get(projectId)?.get(nodeId)?.detached?.projectName
}
