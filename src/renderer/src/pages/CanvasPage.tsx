import { TopbarIconButton } from '../components/TopbarIconButton'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'
import { useEffect, useRef, useState } from 'react'
import type { ProjectFile } from '@shared/types'
import type { WorkspaceProfile } from '@shared/workspace-profile'
import { useAppStore } from '../stores/app'
import { useEngineStore, issueSummary } from '../engine/store'
import { usePendingInputs } from '../stores/workflowInput'
import { bindProjectQueuePolicy } from '../engine/project-queue-policy'
import { waitForBackgroundImageWrite } from '../engine/background-image-runs'
import { ResourceQueuePanel } from '../engine/ResourceQueuePanel'
import { leaveCanvas, returnToProjectList } from '../canvas/canvas-navigation'
import { reportCanvasFailure } from '../canvas/canvas-diagnostics'
import { CanvasEditor } from '../canvas/CanvasEditor'
import { ProjectMenu } from '../canvas/ProjectMenu'
import { Icon } from '../components/Icon'
import { Tooltip } from '../components/Tooltip'
import { CanvasTopHistory } from '../canvas/CanvasHistoryDock'
import { CanvasTransferMenu } from '../canvas/CanvasTransferMenu'
import { ProjectCreateDialog } from '../components/ProjectCreateDialog'
import { toast } from '../stores/toast'

interface CanvasPageProps {
  projectId: string
}

export function CanvasPage({ projectId }: CanvasPageProps): React.JSX.Element {
  const pageRef = useRef<HTMLDivElement>(null)
  const [file, setFile] = useState<ProjectFile | null>(null)
  const [loading, setLoading] = useState(true)
  const [recoveryPrompt, setRecoveryPrompt] = useState(false)
  const [recoveryBusy, setRecoveryBusy] = useState<'restore' | 'discard' | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const setHome = useAppStore((s) => s.setHome)
  const setProjectOpenFailure = useAppStore((s) => s.setProjectOpenFailure)
  const openProject = useAppStore((s) => s.openProject)
  const currentProject = useAppStore((s) => s.currentProject)

  // 执行引擎状态：phase 控制按钮形态，done/total 显示进度
  const enginePhase = useEngineStore((s) => s.phase)
  const engineDone = useEngineStore((s) => s.done)
  const engineTotal = useEngineStore((s) => s.total)
  const engineCurrent = useEngineStore((s) => s.currentLabel)
  const lastWait = useEngineStore((s) => s.lastWait)
  const engineErrors = useEngineStore((s) => s.errors)
  const engineRun = useEngineStore((s) => s.run)
  const engineStop = useEngineStore((s) => s.stop)
  const enginePause = useEngineStore((s) => s.pause)
  const engineResume = useEngineStore((s) => s.resume)
  const isRunning = enginePhase !== 'idle'
  // 汇总补输入弹窗等待期间给出明确反馈，避免「点了运行没反应」的错觉。
  const awaitingInput = usePendingInputs((state) => Boolean(state.request))
  const isPaused = enginePhase === 'paused'
  const [showErrors, setShowErrors] = useState(true)
  const [showCreateDialog, setShowCreateDialog] = useState(false)
  const [showWorkspaceDialog, setShowWorkspaceDialog] = useState(false)

  // Ctrl+K 聚焦常驻搜索框
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        // 在输入框/文本编辑中不抢占 Ctrl+K，交给用户当前焦点
        const active = document.activeElement
        const typing =
          active instanceof HTMLElement &&
          (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)
        if (typing || e.defaultPrevented || e.isComposing) return
        // ModalShell 挂在 portal，不能仅通过焦点是否位于画布判断。
        if (document.querySelector('.composite-canvas-overlay, [aria-modal="true"]')) {
          e.preventDefault()
          return
        }
        const input = pageRef.current?.querySelector<HTMLInputElement>('.dock-search .search-input')
        if (!input) return
        e.preventDefault()
        input.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    let cancelled = false
    const queuePolicy = bindProjectQueuePolicy(projectId, window.api)
    void (async () => {
      await waitForBackgroundImageWrite(projectId)
      if (cancelled || useAppStore.getState().currentProject?.id !== projectId) return
      const [res] = await Promise.all([window.api.openProject(projectId), queuePolicy.ready])
      if (cancelled) return
      if (res.ok && res.data) {
        setFile(res.data)
        openProject(res.data.meta)
        // T04（F01）：上次关窗冲突写入的恢复副本 → 请用户裁决后才进入画布
        try {
          const rec = await window.api.hasRecoveryCopy({ id: projectId })
          if (!cancelled && rec.ok && rec.data) setRecoveryPrompt(true)
        } catch {
          // 检测失败不阻断打开
        }
      } else {
        setProjectOpenFailure({
          projectName: currentProject?.id === projectId ? currentProject.name : '所选项目',
          failedAt: Date.now()
        })
        setHome()
      }
      setLoading(false)
    })()
    return () => {
      cancelled = true
      queuePolicy.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  // T04：恢复副本裁决。「使用副本」经主进程正式落盘（推进版本、磁盘旧版进 .bak）；
  // 「丢弃副本」保留磁盘版本，两者都会移除副本文件。
  const isCurrent = (): boolean => useAppStore.getState().currentProject?.id === projectId
  const resolveRecovery = async (useRecovery: boolean): Promise<void> => {
    if (recoveryBusy || !isCurrent()) return
    setRecoveryBusy(useRecovery ? 'restore' : 'discard')
    try {
      if (useRecovery) {
        const restored = await window.api.restoreRecoveryCopy({ id: projectId })
        if (!isCurrent()) return
        if (!restored.ok || restored.data?.meta.id !== projectId) throw new Error('RESTORE_FAILED')
        setFile(restored.data)
        openProject(restored.data.meta)
      } else {
        const discarded = await window.api.discardRecoveryCopy({ id: projectId })
        if (!isCurrent()) return
        if (!discarded.ok || !discarded.data) throw new Error('DISCARD_FAILED')
      }
      setRecoveryPrompt(false)
    } catch {
      reportCanvasFailure(projectId, useRecovery ? 'restore-copy' : 'discard-copy')
      if (isCurrent())
        toast(useRecovery ? '恢复未完成，未丢弃恢复副本。请检查磁盘与写入权限后重试。' : '未能丢弃恢复副本，请重试。')
    } finally {
      setRecoveryBusy(null)
    }
  }

  const commitRename = async (): Promise<void> => {
    setRenaming(false)
    const name = nameDraft.trim()
    if (!name || currentProject?.id !== projectId || !isCurrent() || name === currentProject.name) return
    try {
      const res = await window.api.renameProject({ id: projectId, name })
      if (!isCurrent()) return
      if (!res.ok || res.data?.id !== projectId) {
        toast(res.ok ? '项目名称未保存，请检查项目是否存在。' : res.error.message)
        return
      }
      const renamed = res.data
      openProject(renamed)
      setFile((f) => (f?.meta.id === projectId ? { ...f, meta: { ...f.meta, name: renamed.name } } : f))
    } catch {
      // 正常失败回执由主进程记录；只补充未收到回执的异常阶段。
      reportCanvasFailure(projectId, 'rename-project')
      if (isCurrent()) toast('项目名称未保存，请稍后重试。')
    }
  }

  const createProject = async (name: string, workspaceProfile: WorkspaceProfile): Promise<void> => {
    await leaveCanvas(projectId, async () => {
      const result = await window.api.createProject({ name, workspaceProfile })
      if (!result.ok) throw new Error(result.error.message)
      return () => {
        setShowCreateDialog(false)
        openProject(result.data)
      }
    })
  }

  const saveWorkspaceProfile = async (
    _name: string,
    workspaceProfile: WorkspaceProfile
  ): Promise<void> => {
    const result = await window.api.saveWorkspaceProfile({ projectId, workspaceProfile })
    if (!result.ok) throw new Error(result.error.message)
    if (!isCurrent() || result.data?.id !== projectId) throw new Error('项目已切换，未更新当前画布')
    setFile((current) =>
      current
        ? {
            ...current,
            meta: result.data!,
            workspaceProfile
          }
        : current
    )
    openProject(result.data)
    setShowWorkspaceDialog(false)
  }

  if (loading) {
    return <div className="canvas-loading">打开项目中…</div>
  }
  // T04（F01）：上次关窗冲突留下的恢复副本——进入画布前请用户裁决。
  if (recoveryPrompt && file) {
    return (
      <div className="canvas-loading">
        <ModalShell
          size="m"
          title="检测到未保存副本"
          ariaLabel="检测到未保存副本"
          hideHeader
          closeOnEscape={false}
          closeOnOverlay={false}
          onClose={() => undefined}
          footer={
            <>
              <button
                type="button"
                className={modalBtn('primary')}
                disabled={recoveryBusy !== null}
                aria-describedby="recovery-copy-hint"
                onClick={() => void resolveRecovery(true)}
              >
                {recoveryBusy === 'restore' ? '恢复中…' : '使用恢复副本'}
              </button>
              <button
                type="button"
                className={modalBtn('secondary')}
                disabled={recoveryBusy !== null}
                aria-describedby="discard-copy-hint"
                onClick={() => void resolveRecovery(false)}
              >
                {recoveryBusy === 'discard' ? '正在保留磁盘版本…' : '保留磁盘版本'}
              </button>
            </>
          }
        >
          <h2 className="modal-shell-title">检测到上次关闭时的未保存副本</h2>
          <p className="modal-shell-hint">关闭前的内容与磁盘上的版本不一致，请选择要继续使用的版本。</p>
          <p className="modal-shell-hint" id="recovery-copy-hint">
            <strong>使用恢复副本：</strong>先备份磁盘版本，再保存上次关闭前的内容。
          </p>
          <p className="modal-shell-hint" id="discard-copy-hint">
            <strong>保留磁盘版本：</strong>将永久丢弃未保存的副本，无法撤销。
          </p>
        </ModalShell>
      </div>
    )
  }
  if (!file) {
    return <div className="canvas-loading">项目不存在</div>
  }

  return (
    <div ref={pageRef} className="canvas-page canvas-theme-dark" data-local-agent-project={projectId}>
      <div className="canvas-topbar">
        {/* 左侧：项目菜单（撤销/重做已移到画布右侧历史簇） */}
        <ProjectMenu
          project={currentProject ?? file.meta}
          onCreateProject={() => setShowCreateDialog(true)}
          onConfigureWorkspace={() => setShowWorkspaceDialog(true)}
        />

        {/* 中间：项目名称（绝对居中） */}
        <div className="topbar-center">
          {renaming ? (
            <input
              className="title-input"
              autoFocus
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void commitRename()
                if (e.key === 'Escape') setRenaming(false)
              }}
            />
          ) : (
            <Tooltip label="双击重命名">
              <span
                className="canvas-title editable"
                role="button"
                tabIndex={0}
                aria-label="项目名称，按 Enter 重命名"
                onDoubleClick={() => {
                  if (currentProject) {
                    setNameDraft(currentProject.name)
                    setRenaming(true)
                  }
                }}
                onKeyDown={(e) => {
                  if ((e.key === 'Enter' || e.key === ' ') && currentProject) {
                    e.preventDefault()
                    setNameDraft(currentProject.name)
                    setRenaming(true)
                  }
                }}
              >
                {currentProject?.name ?? file.meta.name}
              </span>
            </Tooltip>
          )}
        </div>

        {/* 右侧：进度 + 搜索 + 运行 + 个人中心 */}
        <span className="topbar-spacer" />

        {/* 运行/停止工作流 + 进度（执行引擎核心控件） */}
        <div className="engine-controls">
          <ResourceQueuePanel projectId={projectId} />
          {isRunning && (
            <div className="engine-progress" title={engineCurrent || '执行中…'}>
              <div className="engine-progress-bar">
                <div
                  className="engine-progress-fill"
                  style={{ width: `${engineTotal > 0 ? (engineDone / engineTotal) * 100 : 0}%` }}
                />
              </div>
              <span className="engine-progress-text">
                {engineDone}/{engineTotal} ·{' '}
                {enginePhase === 'stopping'
                  ? '停止中…'
                  : awaitingInput
                    ? '等待补充输入…'
                    : isPaused
                      ? '已暂停（将在当前项结束后停下）'
                      : engineCurrent || '执行中…'}
              </span>
            </div>
          )}
          {!isRunning && lastWait && (
            <span className="engine-progress-text" role="status" title={lastWait.label}>
              上次画布运行停在「{lastWait.label}」 · 已完成 {engineDone}/{engineTotal}
            </span>
          )}
          <CanvasTopHistory />
          {isRunning ? (
            <>
              <Tooltip label={isPaused ? '继续工作流' : '在当前原子任务结束后暂停'}>
                <button
                  className={`run-btn ${enginePhase === 'stopping' ? 'running' : ''}`}
                  disabled={enginePhase === 'stopping'}
                  onClick={() => (isPaused ? engineResume?.() : enginePause?.())}
                >
                  <Icon name={isPaused ? 'play' : 'pause'} size={14} /> {isPaused ? '继续' : '暂停'}
                </button>
              </Tooltip>
              <Tooltip label="停止工作流">
                <button className="run-btn running" onClick={() => engineStop?.()}>
                  <Icon name="close" size={14} /> 停止
                </button>
              </Tooltip>
            </>
          ) : (
            <Tooltip label="运行整个画布：顶层节点按依赖顺序逐个执行">
              <button
                className="run-btn"
                onClick={() => {
                  // 由用户发起新一轮运行时立即恢复错误面板；不在 effect 内同步 setState。
                  setShowErrors(true)
                  engineRun?.()
                }}
              >
                <Icon name="play" size={14} /> 运行
              </button>
            </Tooltip>
          )}
        </div>

        <div className="topbar-actions">
          <CanvasTransferMenu project={currentProject ?? file.meta} />
          {/* 回到主页：常驻顶栏快捷按钮 */}
          <TopbarIconButton
            className="topbar-shortcut"
            aria-label="回到主页"
            onClick={() => void returnToProjectList(projectId)}
          >
            <Icon name="home" size={16} />
          </TopbarIconButton>
        </div>
      </div>
      {engineErrors.length > 0 && showErrors && (
        <div className="engine-errors">
          <div className="engine-errors-head">
            <span>运行问题 · {issueSummary(engineErrors)}</span>
            <button
              className="engine-errors-clear"
              onClick={() => {
                useEngineStore.setState({ errors: [] })
                setShowErrors(false)
              }}
            >
              清空
            </button>
          </div>
          {engineErrors.map((e, i) => (
            <div key={i} className="engine-error-item">
              <span className={`error-phase-badge phase-${e.phase ?? 'unknown'}`}>
                {e.kind === 'blocked' ? '受阻' : e.kind === 'review' ? '待核对' : e.kind === 'skipped' ? '未执行' : e.phase === 'input'
                  ? '输入'
                  : e.phase === 'execution'
                    ? '执行'
                    : e.phase === 'output'
                      ? '输出'
                      : '错误'}
              </span>
              <span className="error-label">{e.label}</span>
              <span className="error-reason" title={e.reason}>
                {e.reason}
              </span>
              <span className="error-time">
                {new Date(e.timestamp).toLocaleTimeString('zh-CN', {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit'
                })}
              </span>
            </div>
          ))}
        </div>
      )}
      <CanvasEditor
        key={file.meta.id}
        project={currentProject?.id === file.meta.id ? currentProject : file.meta}
        initialSnapshot={file.tldrawSnapshot}
        workspaceProfile={file.workspaceProfile}
      />
      {showCreateDialog && (
        <ProjectCreateDialog
          title="新建项目"
          submitLabel="创建项目"
          onCancel={() => setShowCreateDialog(false)}
          onSubmit={createProject}
        />
      )}
      {showWorkspaceDialog && (
        <ProjectCreateDialog
          title="工作台节点设置"
          nameRequired={false}
          initialProfile={file.workspaceProfile}
          submitLabel="保存设置"
          onCancel={() => setShowWorkspaceDialog(false)}
          onSubmit={saveWorkspaceProfile}
        />
      )}
    </div>
  )
}
