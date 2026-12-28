import { LITE_EDITION } from '@shared/edition'
import { DiagnosticsProducer, newProducerId, newTraceId, newSpanId } from '@shared/observability'
import { emitDiagnosticsEvent } from './engine/diagnosticsReporter'
import { Component, useEffect, useState, type ReactNode } from 'react'
import { useAppStore } from './stores/app'
import { ProjectListPage } from './pages/ProjectListPage'
import { CanvasPage } from './pages/CanvasPage'
import { Toast } from './components/Toast'
import { TopNotice } from './components/TopNotice'
import { ConfirmDialog } from './components/ConfirmDialog'
import { ProviderSettingsPanel } from './gateway/ProviderSettingsPanel'
import { cancelDesktopTask, desktopOwner } from './canvas/desktop-routing'
import { leaveCanvas } from './canvas/canvas-navigation'
import { waitForBackgroundImageWrite } from './engine/background-image-runs'
import { committedCanvasOpenVersion } from './canvas/agent-open-receipt'
import { ensureCanvasSaved } from './canvas/flow-asset-actions'
import { useEditorStore } from './stores/editor'
import { useSaveCoordinator } from './stores/save-coordinator'
import { useGatewayStore } from './stores/gateway'
import { handleHeadlessCompositeExecute } from './composite/headless-execute'
import { runNodeManually } from './engine/executor'
import type { TLShapeId } from 'tldraw'

type BootState = { kind: 'loading' } | { kind: 'ready' } | { kind: 'failed'; message: string }

class AppErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(): void {
    const producer = new DiagnosticsProducer({
      process: 'renderer',
      producerId: newProducerId('renderer')
    })
    emitDiagnosticsEvent(
      producer.build(
        'application.render_failed',
        undefined,
        '渲染界面初始化失败',
        { traceId: newTraceId(), spanId: newSpanId() },
        { status: 'failed' }
      )
    )
  }

  render(): ReactNode {
    if (this.state.error) {
      return <StartupFailure message={`界面渲染失败：${this.state.error.message}`} />
    }
    return this.props.children
  }
}

function StartupFailure({ message }: { message: string }): React.JSX.Element {
  return (
    <main className="boot-screen boot-screen-error" role="alert">
      <section className="boot-card">
        <span className="boot-eyebrow">Canvas Studio</span>
        <h1>应用未能正常启动</h1>
        <p>{message}</p>
        <button className="btn-primary" onClick={() => window.location.reload()}>
          重新尝试
        </button>
      </section>
    </main>
  )
}

function Content(): React.JSX.Element {
  const view = useAppStore((s) => s.view)
  const currentProject = useAppStore((s) => s.currentProject)
  const openProject = useAppStore((s) => s.openProject)
  const setProjectOpenFailure = useAppStore((s) => s.setProjectOpenFailure)
  const [bootState, setBootState] = useState<BootState>({ kind: 'loading' })

  useEffect(() => {
    if (LITE_EDITION || bootState.kind !== 'ready') return
    return window.api.onLocalAgentDesktopRequest?.((request) => {
      if (desktopOwner(request.action) !== 'app') return
      if (request.action === 'workbench-ready') {
        if (Date.now() < request.expiresAt) window.api.replyLocalAgentDesktop({
          requestId: request.requestId, projectId: request.projectId, ok: true,
          graphVersion: 0, result: 'workbench-ready'
        })
        return
      }
      if (request.action === 'resume-composite-canvas') {
        void (async () => {
          let started = false
          const reply = (ok: boolean, errorCode?: string): void => {
            window.api.replyLocalAgentDesktop({
              requestId: request.requestId,
              projectId: request.projectId,
              ok,
              graphVersion: useSaveCoordinator.getState().deps?.getGraphVersion?.() ?? 0,
              ...(!started && !ok ? { validated: true } : {}),
              ...(errorCode ? { errorCode } : {})
            })
          }
          try {
            if (Date.now() >= request.expiresAt) throw new Error('REQUEST_EXPIRED')
            const editor = useEditorStore.getState().editor
            const currentProjectId = useAppStore.getState().currentProject?.id
            if (!editor || currentProjectId !== request.projectId || !request.nodeId)
              throw new Error('CANVAS_NOT_READY')
            if (!request.compositeResumeRunId) throw new Error('COMPOSITE_RESUME_RUN_REQUIRED')
            await useGatewayStore.getState().load()
            const providers = useGatewayStore.getState().providers
            const validate = (): void => {
              if (useEditorStore.getState().editor !== editor ||
                  useAppStore.getState().currentProject?.id !== request.projectId)
                throw new Error('CANVAS_CHANGED')
            }
            validate()
            await ensureCanvasSaved(request.projectId)
            validate()
            if (Date.now() >= request.expiresAt) throw new Error('REQUEST_EXPIRED')
            started = true
            const result = await runNodeManually(
              editor,
              request.projectId,
              providers,
              request.nodeId as TLShapeId,
              undefined,
              undefined,
              undefined,
              { inputs: request.inputs },
              undefined,
              {
                resumeRunId: request.compositeResumeRunId,
                resumeWaitRevision: request.compositeResumeWaitRevision,
                humanSubmissions: request.compositeHumanSubmissions as
                  | Record<string, import('@shared/agent-flow/node-contracts').HumanTaskValue>
                  | undefined,
                completedSteps: request.compositeCompletedSteps,
                stepOutputs: request.compositeStepOutputs as
                  | Record<
                      string,
                      { nodeResult: string | null; nodeExtra?: string; humanTask?: string; nodeRun: unknown }
                    >
                  | undefined
              },
              request.compositeResumeInputValues as
                | ReadonlyArray<{ portId: string; value: import('@shared/engine/values').NodeValue }>
                | undefined
            )
            validate()
            await ensureCanvasSaved(request.projectId)
            validate()
            if (result.status === 'done') reply(true)
            else reply(false, result.status === 'skipped' ? 'COMPOSITE_RESUME_SKIPPED' : 'COMPOSITE_RESUME_FAILED')
          } catch (error) {
            reply(false, error instanceof Error ? error.message.slice(0, 80) : 'COMPOSITE_RESUME_FAILED')
          }
        })()
        return
      }
      if (request.action === 'execute-composite-headless') {
        void handleHeadlessCompositeExecute(request)
        return
      }
      if (request.action === 'cancel-run') {
        const ok = Date.now() < request.expiresAt && cancelDesktopTask(request.projectId, request.taskId)
        window.api.replyLocalAgentDesktop({
          requestId: request.requestId, projectId: request.projectId, ok, graphVersion: 0,
          ...(!ok ? { validated: true, errorCode: 'TASK_NOT_ACTIVE' } : {})
        })
        return
      }
      if (request.action !== 'open') return
      void (async () => {
        const before = useAppStore.getState().currentProject?.id
        const previousEditor = useEditorStore.getState().editor
        const previousSaver = useSaveCoordinator.getState().deps
        try {
          if (Date.now() >= request.expiresAt) throw new Error('REQUEST_EXPIRED')
          const open = async (): Promise<() => void> => {
            if (Date.now() >= request.expiresAt || useAppStore.getState().currentProject?.id !== before)
              throw new Error('CANVAS_CHANGED')
            const admission = await window.api.commitLocalAgentDesktop({
              requestId: request.requestId, projectId: request.projectId, graphVersion: 0
            })
            if (!admission.ok) throw new Error('PROJECT_SWITCH_NOT_ADMITTED')
            if (before === request.projectId) return () => {}
            await waitForBackgroundImageWrite(request.projectId)
            const result = await window.api.openProject(request.projectId)
            if (!result.ok || result.data?.meta.id !== request.projectId) throw new Error('PROJECT_OPEN_FAILED')
            const meta = result.data.meta
            return () => useAppStore.getState().openProject(meta)
          }
          if (before && before !== request.projectId) await leaveCanvas(before, open, () => {
            if (Date.now() >= request.expiresAt) throw new Error('REQUEST_EXPIRED')
          })
          else (await open())()
          const deadline = Math.min(Date.now() + 8000, request.expiresAt)
          while (true) {
            if (useAppStore.getState().currentProject?.id !== request.projectId)
              throw new Error('CANVAS_CHANGED')
            const coordinator = useSaveCoordinator.getState()
            if (
              useEditorStore.getState().editor &&
              (before === request.projectId ||
                useEditorStore.getState().editor !== previousEditor) &&
              coordinator.deps?.projectId === request.projectId &&
              (before === request.projectId || coordinator.deps !== previousSaver) &&
              document.querySelector(`[data-local-agent-project="${request.projectId}"]`)
            )
              break
            if (Date.now() > deadline) throw new Error('CANVAS_NOT_READY')
            await new Promise((done) => setTimeout(done, 20))
          }
          const graphVersion = await committedCanvasOpenVersion(request.projectId, request.expiresAt)
          window.api.replyLocalAgentDesktop({
            requestId: request.requestId,
            projectId: request.projectId,
            ok: true,
            graphVersion
          })
        } catch {
          // project:open claims main-process ownership before the new canvas mounts.
          // If mounting/switching failed, align ownership with the view that remains visible.
          const visible = useAppStore.getState().currentProject?.id
          if (visible) await window.api.openProject(visible).catch(() => undefined)
          else await window.api.closeProject().catch(() => undefined)
          window.api.replyLocalAgentDesktop({
            requestId: request.requestId,
            projectId: request.projectId,
            ok: false
          })
        }
      })()
    })
  }, [bootState.kind])

  // 启动恢复：上次打开的项目直接进画布（M0 出口标准）
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const res = await Promise.race([
          window.api.bootstrap(),
          new Promise<never>((_resolve, reject) =>
            window.setTimeout(() => reject(new Error('本地服务初始化超时，请重新尝试')), 10_000)
          )
        ])
        if (cancelled) return
        if (!res.ok) throw new Error(res.error.message || '本地服务初始化失败，请重试')
        if (res.data.lastProjectId) {
          const openRes = await window.api.openProject(res.data.lastProjectId)
          if (openRes.ok && openRes.data) {
            openProject(openRes.data.meta)
          } else {
            setProjectOpenFailure({ projectName: '上次打开的项目', failedAt: Date.now() })
          }
        }
        setBootState({ kind: 'ready' })
      } catch (error) {
        if (!cancelled) {
          setBootState({
            kind: 'failed',
            message: error instanceof Error ? error.message : String(error)
          })
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [openProject, setProjectOpenFailure])

  if (bootState.kind === 'loading') {
    return <div className="boot-screen" role="status" aria-busy="true">正在启动…</div>
  }
  if (bootState.kind === 'failed') return <StartupFailure message={bootState.message} />

  if (view === 'canvas' && currentProject) {
    return <CanvasPage key={currentProject.id} projectId={currentProject.id} />
  }
  return <ProjectListPage />
}

export default function App(): React.JSX.Element {
  return (
    <AppErrorBoundary>
      <Content />
      <Toast />
      <TopNotice />
      <ConfirmDialog />
      <ProviderSettingsPanel />
    </AppErrorBoundary>
  )
}
