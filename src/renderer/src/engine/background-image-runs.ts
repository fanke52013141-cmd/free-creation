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
  pendingWrites: number
  timer?: ReturnType<typeof setTimeout>
  owners: Set<GenerationRun>
  projectName: string
  dispose: () => void
}
interface GenerationRun {
  source: Editor
  nodeId: TLShapeId
  ready: boolean
  traceId: string
  runId: string
  signal?: AbortSignal
  detached?: DetachedCanvas
}

interface TrackedGenerationRun {
  editor: Editor
  ownsNode: () => boolean
  isDetached: () => boolean
  ready: () => void
  finish: () => Promise<string | undefined>
}

const generationRuns = new Map<string, Map<string, GenerationRun>>()
const detachedByProject = new Map<string, DetachedCanvas>()

// A provider/queue lease may end just before the final durable canvas write.
export function hasDetachedGenerations(): boolean {
  return detachedByProject.size !== 0
}

export function hasBackgroundGeneration(projectId: string, nodeId: string): boolean {
  return Boolean(generationRuns.get(projectId)?.has(nodeId))
}

export function canLeaveGenerationTask(projectId: string, nodeId: string): boolean {
  return generationRuns.get(projectId)?.get(nodeId)?.ready === true
}

export function canLeaveDesktopGeneration(projectId: string, signal: AbortSignal): boolean {
  return [...(generationRuns.get(projectId)?.values() ?? [])].some(
    (run) => run.signal === signal && run.ready
  )
}

export async function waitForBackgroundGenerationWrite(projectId: string): Promise<void> {
  const canvas = detachedByProject.get(projectId)
  if (!canvas) return
  // Force a checkpoint even when tldraw has not yet delivered its frame-batched
  // change event. Do not hold navigation for the provider itself.
  await queueWrite(projectId, canvas).catch(() => undefined)
}

/** A run may transfer after its renderer-only input and occupancy checks finish. */
export function trackBackgroundGenerationRun(
  source: Editor,
  projectId: string,
  nodeId: TLShapeId,
  context: { traceId: string; runId: string; signal?: AbortSignal }
): TrackedGenerationRun {
  const projectRuns = generationRuns.get(projectId) ?? new Map<string, GenerationRun>()
  const run: GenerationRun = { source, nodeId, ready: false, ...context }
  const alive = nodeLifetime(source, nodeId)
  let finishing: Promise<string | undefined> | undefined
  generationRuns.set(projectId, projectRuns)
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
    finish: () => (finishing ??= (async (): Promise<string | undefined> => {
      try {
        if (!run.detached) return undefined
        const canvas = run.detached
        const task = queueWrite(projectId, canvas)
        await task.catch((error: unknown) => {
          reportCanvasFailure(projectId, 'background-generation-commit', {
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
        if (canvas && !canvas.owners.size && !canvas.pendingWrites) canvas.dispose()
        if (projectRuns.get(nodeId) === run) projectRuns.delete(nodeId)
        if (!projectRuns.size) generationRuns.delete(projectId)
      }
    })())
  }
}

/** Called synchronously after the final save barrier and immediately before committing navigation. */
export function detachBackgroundGenerations(projectId: string, source: Editor, version: number): void {
  const runs = [...(generationRuns.get(projectId)?.values() ?? [])].filter(
    (run) => run.source === source && run.ready && !run.detached && source.getShape(run.nodeId)
  )
  const existing = detachedByProject.get(projectId)
  if (existing) {
    // A→B→A→home: A may now contain local edits or additional tasks. Never
    // let the earlier detached snapshot replace the newer foreground document.
    if (existing.pendingWrites || version < existing.version) throw new Error('原项目结果正在同步，请重试')
    const live = source.store.getStoreSnapshot('document')
    const shadow = existing.editor.store.getStoreSnapshot('document')
    const summary = { changed: 0, conflicts: 0 }
    const merged = mergeUnsavedLocalRecords(live, shadow, existing.baseline, summary)
    if (summary.conflicts || !sameUpstreamDocument(existing, source, live))
      throw new Error('原项目的任务输入已修改，请等待任务结束后再切换')
    for (const owner of existing.owners) {
      const id = owner.nodeId
      if (!sameRecord(live.store[id], existing.baseline.store[id]) &&
          !sameRecord(live.store[id], shadow.store[id]))
        throw new Error('正在生成的节点已修改，请等待任务结束后再切换')
    }
    existing.editor.store.loadStoreSnapshot(merged as Snapshot)
    existing.baseline = live
    existing.version = version
    for (const run of runs) {
      run.detached = existing
      existing.owners.add(run)
    }
    return
  }
  if (!runs.length) return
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
      reportCanvasFailure(projectId, 'background-generation-handoff', {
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
    pendingWrites: 0,
    owners: new Set(runs),
    projectName: useAppStore.getState().currentProject?.name ?? '原项目',
    dispose: () => {
      unlisten()
      if (canvas.timer) clearTimeout(canvas.timer)
      detachedByProject.delete(projectId)
      editor.dispose()
      // The ordinary activity watcher remains authoritative for queue work. This
      // separate reservation covers the gap from queue release to save receipt.
      window.api.reportLocalAgentTask?.({
        taskId: GUI_LOCAL_RUN_TASK_PREFIX + 'background-generation',
        projectId,
        status: 'completed'
      })
    }
  }
  // Persist receipts/intermediate outputs while a long-running supplier is
  // outstanding, not just at finish. Coalesce rapid polling/stream updates.
  const scheduleCheckpoint = (): void => {
    if (!canvas.timer) canvas.timer = setTimeout(() => {
      canvas.timer = undefined
      if (canvas.pendingWrites) return scheduleCheckpoint()
      void queueWrite(projectId, canvas).catch(() => {
        reportCanvasFailure(projectId, 'background-generation-checkpoint')
      })
    }, 500)
  }
  const unlisten = editor.store.listen(scheduleCheckpoint, { scope: 'document' })
  detachedByProject.set(projectId, canvas)
  window.api.reportLocalAgentTask?.({
    taskId: GUI_LOCAL_RUN_TASK_PREFIX + 'background-generation',
    projectId,
    status: 'running'
  })
  for (const run of runs) run.detached = canvas
}

function sameRecord(left: unknown, right: unknown): boolean {
  return left === right || stableInputJson(left) === stableInputJson(right)
}

function queueWrite(projectId: string, canvas: DetachedCanvas): Promise<void> {
  if (canvas.timer) clearTimeout(canvas.timer)
  canvas.timer = undefined
  canvas.pendingWrites++
  const task = canvas.writes.then(() => commitBackgroundGeneration(projectId, canvas)).finally(() => {
    canvas.pendingWrites--
    if (!canvas.owners.size && !canvas.pendingWrites && detachedByProject.get(projectId) === canvas) canvas.dispose()
  })
  canvas.writes = task.catch(() => undefined)
  return task
}

// Handles the narrow gap between openProject's read and the new editor
// subscribing to external-change IPC. No project data or media is retained.
const backgroundVersions = new Map<string, number>()
const saveObservers = new Map<string, Set<(version: number) => void>>()

export function observeBackgroundGenerationSaves(projectId: string, fn: (version: number) => void): () => void {
  const observers = saveObservers.get(projectId) ?? new Set<(version: number) => void>()
  observers.add(fn)
  saveObservers.set(projectId, observers)
  return () => {
    observers.delete(fn)
    if (!observers.size) saveObservers.delete(projectId)
  }
}

export function latestBackgroundGenerationVersion(projectId: string): number {
  return backgroundVersions.get(projectId) ?? -1
}

// If A's live editor exists, it may already contain real unsaved edits even
// before React binds its saver. Do not take the offscreen full-document path
// in that window. A→B or the project list releases this barrier as well.
function needsOriginBinding(projectId: string): boolean {
  const { editor, projectId: mounted } = useEditorStore.getState()
  if (!editor || mounted !== projectId || useAppStore.getState().currentProject?.id !== projectId) return false
  const deps = useSaveCoordinator.getState().deps
  return deps?.projectId !== projectId || !deps.ownsReadyEditor?.(editor)
}

async function waitForOriginBinding(projectId: string): Promise<void> {
  if (!needsOriginBinding(projectId)) return
  await new Promise<void>((resolve, reject) => {
    const stop: Array<() => void> = []
    const finish = (error?: Error): void => {
      clearTimeout(timer)
      for (const dispose of stop.splice(0)) dispose()
      if (error) reject(error)
      else resolve()
    }
    const inspect = (): void => { if (!needsOriginBinding(projectId)) finish() }
    const onChange = (): void => queueMicrotask(inspect)
    const timer = setTimeout(() => finish(new Error('BACKGROUND_GENERATION_EDITOR_NOT_READY')), 5000)
    stop.push(useEditorStore.subscribe(onChange), useAppStore.subscribe(onChange), useSaveCoordinator.subscribe(onChange))
    onChange()
  })
}

async function commitBackgroundGeneration(projectId: string, canvas: DetachedCanvas): Promise<void> {
  while (needsOriginBinding(projectId)) await waitForOriginBinding(projectId)
  const snapshot = canvas.editor.store.getStoreSnapshot('document')
  if (Object.keys(snapshot.store).length === Object.keys(canvas.baseline.store).length &&
      Object.entries(snapshot.store).every(([key, value]) => sameRecord(value, canvas.baseline.store[key]))) return
  const originIsVisible = useAppStore.getState().currentProject?.id === projectId
  const mounted = useEditorStore.getState()
  const active = originIsVisible && mounted.projectId === projectId ? mounted.editor : null
  const coordinator = useSaveCoordinator.getState().deps
  if (active && coordinator?.projectId === projectId && coordinator.ownsReadyEditor?.(active)) {
    const live = active.store.getStoreSnapshot('document')
    const summary = { changed: 0, conflicts: 0 }
    const merged = mergeUnsavedLocalRecords(live, snapshot, canvas.baseline, summary)
    if (summary.conflicts || !sameUpstreamDocument(canvas, active, live))
      throw new Error('BACKGROUND_GENERATION_CONFLICT')
    if (summary.changed > 0) {
      const changed = Object.values(snapshot.store).filter(
        (record) => merged.store[record.id] === record && record !== live.store[record.id]
      )
      const removed = Object.values(live.store).filter(record => !(record.id in merged.store)).map(record => record.id)
      active.run(() => {
        if (removed.length) active.store.remove(removed)
        if (changed.length) active.store.put(changed)
      }, { history: 'ignore' })
    }
    await waitForCanvasCommit(projectId)
    canvas.version = coordinator.getGraphVersion?.() ?? canvas.version
  } else {
    const saved = await window.api.saveProject({
      id: projectId,
      backgroundGeneration: true,
      tldrawSnapshot: snapshot,
      graph: deriveGraph(canvas.editor),
      expectedGraphVersion: canvas.version
    })
    if (!saved.ok || !saved.data || !Number.isSafeInteger(saved.data.graphVersion) || saved.data.graphVersion <= canvas.version)
      throw new Error('BACKGROUND_GENERATION_SAVE_FAILED')
    canvas.version = saved.data.graphVersion
    backgroundVersions.delete(projectId)
    backgroundVersions.set(projectId, canvas.version)
    if (backgroundVersions.size > 64) backgroundVersions.delete(backgroundVersions.keys().next().value!)
    // Main's external-change signal may have been emitted before the new
    // canvas subscribed, yet its IPC receipt can arrive after the mount.
    for (const notify of saveObservers.get(projectId) ?? []) {
      try { notify(canvas.version) } catch { reportCanvasFailure(projectId, 'background-generation-refresh') }
    }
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

export function backgroundGenerationProjectName(projectId: string, nodeId: string): string | undefined {
  return generationRuns.get(projectId)?.get(nodeId)?.detached?.projectName
}

// Retain existing import names for the original image-only path.
export {
  trackBackgroundGenerationRun as trackBackgroundImageRun,
  canLeaveGenerationTask as canLeaveImageTask,
  canLeaveDesktopGeneration as canLeaveDesktopImage,
  waitForBackgroundGenerationWrite as waitForBackgroundImageWrite,
  detachBackgroundGenerations as detachBackgroundImages,
  backgroundGenerationProjectName as backgroundImageProjectName
}
