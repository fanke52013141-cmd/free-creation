import { TopbarIconButton } from '../components/TopbarIconButton'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProjectMeta } from '@shared/types'
import { useAppStore } from '../stores/app'
import { useGatewayStore } from '../stores/gateway'
import { useConfirmStore } from '../stores/confirm'
import { useToastStore } from '../stores/toast'
import { backgroundGenerationProjectName, hasDetachedGenerations } from '../engine/background-image-runs'
import { useResourceQueue } from '../engine/resource-queue'
import { useSaveCoordinator } from '../stores/save-coordinator'
import type { DiagnosticsEventInput } from '@shared/observability'
import { drainDiagnosticsEvents, emitDiagnosticsEvent } from '../engine/diagnosticsReporter'
import { Icon } from '../components/Icon'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'
import { ProjectCreateDialog } from '../components/ProjectCreateDialog'
import { ResourceLibraryPage } from '../library/ResourceLibraryPage'
import { buildExternalAgentBrief } from '../lib/external-agent-brief'
import freeCreationLogo from '../assets/free-creation-logo.png'
import './project-list-page.css'

function formatDate(ts: number): string {
  const date = new Date(ts)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export function ProjectListPage(): React.JSX.Element {
  const tasks = useResourceQueue((state) => state.tasks)
  const projectTasks = new Map<string, { running: number; waiting: number }>()
  for (const task of tasks) {
    if (!backgroundGenerationProjectName(task.projectId, task.ownerNodeId)) continue
    const counts = projectTasks.get(task.projectId) ?? { running: 0, waiting: 0 }
    if (task.status === 'running') counts.running++
    else counts.waiting++
    projectTasks.set(task.projectId, counts)
  }
  const generationStatus = (id: string): string | undefined => {
    const counts = projectTasks.get(id)
    if (!counts) return undefined
    return [counts.running && `生成中 ${counts.running}`, counts.waiting && `排队中 ${counts.waiting}`]
      .filter(Boolean).join(' · ')
  }
  const [projects, setProjects] = useState<ProjectMeta[]>([])
  const [listState, setListState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const listRequest = useRef(0)
  const [creating, setCreating] = useState(false)
  const [showLibrary, setShowLibrary] = useState(false)
  const [cloning, setCloning] = useState<ProjectMeta | null>(null)
  const [cloneName, setCloneName] = useState('')
  const [cloneBusy, setCloneBusy] = useState(false)
  const cloneInputRef = useRef<HTMLInputElement>(null)
  const [cloneError, setCloneError] = useState('')
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [exportingDiagnostics, setExportingDiagnostics] = useState(false)
  const openProject = useAppStore((s) => s.openProject)
  const openModelSettings = useGatewayStore((s) => s.openSettings)
  const projectOpenFailure = useAppStore((s) => s.projectOpenFailure)
  const clearProjectOpenFailure = useAppStore((s) => s.clearProjectOpenFailure)

  // ── 主页顶栏「重载」按钮（固定放「新建项目」左侧） ──
  // 改完渲染层代码后一键生效，免去关闭重启。2026-11-30 用户裁决：打包版同样显示
  // （本地单用户工具，不再区分「仅开发会话」）；只有浏览器验收页没有 preload
  // （window.api 缺失）时才不渲染。开发会话先探测 dev server，打包版直接重载。
  const devReloadAvailable = Boolean(window.api)
  const [devReloading, setDevReloading] = useState(false)
  const [agentGuideCopied, setAgentGuideCopied] = useState(false)
  const agentGuideTimerRef = useRef<number | null>(null)
  useEffect(
    () => () => {
      if (agentGuideTimerRef.current !== null) window.clearTimeout(agentGuideTimerRef.current)
    },
    []
  )
  const copyExternalAgentGuide = useCallback(async (): Promise<void> => {
    const brief = buildExternalAgentBrief(projects.map((p) => ({ id: p.id, name: p.name })))
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(brief)
      } else {
        throw new Error('clipboard unavailable')
      }
    } catch {
      const textarea = document.createElement('textarea')
      textarea.value = brief
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      let copied = false
      try {
        copied = document.execCommand('copy')
      } catch {
        // 无剪贴板权限的窗口也可能禁止兼容复制。
      } finally {
        textarea.remove()
      }
      if (!copied) {
        setAgentGuideCopied(false)
        useToastStore.getState().show('复制失败，请检查剪贴板权限后重试')
        return
      }
    }
    setAgentGuideCopied(true)
    if (agentGuideTimerRef.current !== null) window.clearTimeout(agentGuideTimerRef.current)
    agentGuideTimerRef.current = window.setTimeout(() => setAgentGuideCopied(false), 2000)
    useToastStore
      .getState()
      .show('已复制外部 Agent 对接说明，可直接粘贴给 Claude / Cursor / Antigravity 等外部 Agent')
  }, [projects])
  const reloadRendererUi = useCallback((): void => {
    if (devReloading) return
    // Reload destroys the renderer that owns detached runs. Recheck after the async
    // probe/drain too: a different project could have opened in the meantime.
    const safeToReload = (): boolean => {
      if (useAppStore.getState().view !== 'home') return false
      if (!hasDetachedGenerations()) return true
      useToastStore.getState().show('后台生成尚未结束，暂时不能重载界面')
      return false
    }
    const reloadIfSafe = (): void => {
      if (safeToReload()) window.location.reload()
      else setDevReloading(false)
    }
    if (!safeToReload()) return
    setDevReloading(true)
    // 主页通常没有未落盘改动；防御性冲刷一次保存协调器（无脏数据时是空操作）。
    useSaveCoordinator.getState().flush()
    const reloadStartEvent: DiagnosticsEventInput = {
      event: 'dev.renderer_reload',
      level: 'info',
      phase: 'start',
      message: '主页开发工具触发界面重载'
    }
    emitDiagnosticsEvent(reloadStartEvent)
    // 打包版：页面来自本地文件，没有 dev server 可探测；冲刷诊断后直接重载。
    if (!import.meta.env.DEV) {
      void Promise.race([
        drainDiagnosticsEvents(),
        new Promise<'timeout'>((resolve) => {
          window.setTimeout(() => resolve('timeout'), 1500)
        })
      ]).then(reloadIfSafe)
      return
    }
    // 健康探测：dev server 已死（孤儿窗口）时不白屏刷新，给出诚实提示。
    const probeTimeout = new Promise<'timeout'>((resolve) => {
      window.setTimeout(() => resolve('timeout'), 3000)
    })
    const probe = window
      .fetch(window.location.href, { method: 'HEAD', cache: 'no-store' })
      .then((response): 'ok' | 'unreachable' => (response.ok ? 'ok' : 'unreachable'))
      .catch((): 'unreachable' => 'unreachable')
    void Promise.race([probe, probeTimeout])
      .then(async (result) => {
        if (result !== 'ok') {
          setDevReloading(false)
          const reloadFailedEvent: DiagnosticsEventInput = {
            event: 'dev.renderer_reload',
            level: 'warn',
            phase: 'failed',
            message: `开发服务不可达（${result}），未执行重载`
          }
          emitDiagnosticsEvent(reloadFailedEvent)
          useToastStore.getState().show('开发会话已结束，请重新运行 npm run dev 后再试')
          return
        }
        // 重载会丢弃缓冲中的诊断事件，先冲刷（带 1.5s 上限，transport 死了也照常重载）。
        await Promise.race([
          drainDiagnosticsEvents(),
          new Promise<'timeout'>((resolve) => {
            window.setTimeout(() => resolve('timeout'), 1500)
          })
        ])
        reloadIfSafe()
      })
      .catch(() => {
        setDevReloading(false)
        useToastStore.getState().show('重载失败，请重新运行 npm run dev')
      })
  }, [devReloading])

  const readProjects = useCallback(async (): Promise<void> => {
    const request = ++listRequest.current
    const res = await window.api.listProjects().catch(() => null)
    if (request !== listRequest.current) return
    setProjects(res?.ok ? [...res.data].sort((a, b) => b.updatedAt - a.updatedAt) : [])
    setListState(res?.ok ? 'ready' : 'failed')
  }, [])

  const refresh = (): Promise<void> => {
    setListState('loading')
    return readProjects()
  }

  useEffect(() => {
    void readProjects()
    return () => {
      listRequest.current += 1
    }
  }, [readProjects])

  const handleCreate = async (
    name: string,
    workspaceProfile: import('@shared/workspace-profile').WorkspaceProfile
  ): Promise<void> => {
    const res = await window.api.createProject({ name, workspaceProfile })
    if (res.ok) {
      setCreating(false)
      openProject(res.data)
      return
    }
    throw new Error(res.error.message)
  }

  const handleClone = async (): Promise<void> => {
    if (!cloning || !cloneName.trim()) return
    setCloneBusy(true)
    setCloneError('')
    try {
      const res = await window.api.cloneProject({ sourceId: cloning.id, name: cloneName.trim() })
      if (!res.ok) throw new Error(res.error.message)
      setCloning(null)
      setCloneName('')
      await refresh()
      useToastStore.getState().show(`已复制项目「${res.data.name}」`)
    } catch (error) {
      setCloneError(error instanceof Error ? error.message : String(error))
    } finally {
      setCloneBusy(false)
    }
  }

  const handleDelete = async (id: string, projectName: string): Promise<void> => {
    if (
      !(await useConfirmStore.getState().confirm({
        title: `删除项目「${projectName}」`,
        message: '项目、画布及全部项目素材将永久删除，无法恢复。',
        confirmText: '彻底删除',
        danger: true
      }))
    )
      return
    try {
      const res = await window.api.deleteProject(id)
      if (!res.ok || !res.data) {
        useToastStore.getState().show(res.ok ? '项目不存在或已删除' : res.error.message)
        return
      }
      await refresh()
    } catch (error) {
      useToastStore.getState().show(error instanceof Error ? error.message : '删除失败，请重试')
    }
  }

  const handleRename = async (): Promise<void> => {
    if (!renamingId) return
    // 失焦提交是默认路径；空名视为取消，不报错。
    if (!renameValue.trim()) {
      setRenamingId(null)
      return
    }
    const res = await window.api.renameProject({ id: renamingId, name: renameValue.trim() })
    if (res.ok) {
      setRenamingId(null)
      void refresh()
      return
    }
    useToastStore.getState().show(`重命名失败：${res.error.message}`)
  }

  const handleOpen = (p: ProjectMeta): void => {
    openProject(p)
  }

  const exportOpenFailureDiagnostics = async (): Promise<void> => {
    if (!projectOpenFailure) return
    setExportingDiagnostics(true)
    try {
      const result = await window.api.exportDiagnosticsBundle({
        scope: { since: Math.max(0, projectOpenFailure.failedAt - 60_000), until: Date.now() },
        label: '项目打开失败'
      })
      if (result.ok) {
        useToastStore.getState().show(`诊断包已导出（${result.data.totalEvents} 条事件）`)
      } else if (result.error.code !== 'CANCELLED') {
        useToastStore.getState().show(`导出诊断包失败：${result.error.message}`)
      }
    } finally {
      setExportingDiagnostics(false)
    }
  }

  const handleExport = async (p: ProjectMeta): Promise<void> => {
    const res = await window.api.exportProject({ id: p.id, name: p.name })
    if (!res.ok) {
      if (res.error.code !== 'CANCELLED')
        useToastStore.getState().show(`导出失败：${res.error.message}`)
      return
    }
    // 导出包不完整必须告警：缺失媒体在导入端会成为悬挂引用（R-33）。
    if (res.data.missingMediaCount > 0) {
      useToastStore
        .getState()
        .show(`导出完成，但有 ${res.data.missingMediaCount} 个媒体文件缺失`, 5000)
      return
    }
    useToastStore.getState().show(`已导出到 ${res.data.path}`)
  }

  const handleImport = async (): Promise<void> => {
    const res = await window.api.importProject()
    if (!res.ok) {
      if (res.error.code !== 'CANCELLED')
        useToastStore.getState().show(`导入失败：${res.error.message}`)
      return
    }
    useToastStore.getState().show(`已导入项目「${res.data.name}」`)
    void refresh()
  }

  if (showLibrary) return <ResourceLibraryPage onBack={() => setShowLibrary(false)} />

  return (
    <div className="project-home">
      <header className="project-home-topbar">
        <div className="project-home-brand" aria-label="Free Creation">
          <img src={freeCreationLogo} alt="" />
          <h1>Free Creation</h1>
        </div>
        <div className="project-home-topbar-actions">
          {/* 2026-11-06 用户裁决：与画布顶栏一致——除新建项目保留品牌主按钮外，
              资源库 / 模型设置 / 导入项目都用纯图标按钮。 */}
          <div className="project-home-tool-group" role="group" aria-label="项目工具">
            <TopbarIconButton
              type="button"
              className="project-home-tool-btn"
              aria-label="资源库"
              onClick={() => setShowLibrary(true)}
            >
              <Icon name="assets" size={16} />
            </TopbarIconButton>
            <TopbarIconButton
              type="button"
              className="project-home-tool-btn"
              aria-label="模型设置"
              onClick={openModelSettings}
            >
              <Icon name="settings" size={16} />
            </TopbarIconButton>
            <TopbarIconButton
              type="button"
              className="project-home-tool-btn"
              aria-label="导入项目"
              onClick={() => void handleImport()}
            >
              <Icon name="download" size={16} />
            </TopbarIconButton>
            <TopbarIconButton
              type="button"
              className="project-home-tool-btn project-home-agent-guide"
              aria-label="复制 Agent 对接说明"
              disabled={listState !== 'ready'}
              onClick={() => void copyExternalAgentGuide()}
            >
              <Icon name={agentGuideCopied ? 'check' : 'agent'} size={16} />
            </TopbarIconButton>
            {/* 2026-11-28 用户裁决：开发重载按钮与左侧 Agent 按钮保持一致的纯图标样式。 */}
            {devReloadAvailable && (
              <TopbarIconButton
                type="button"
                className="project-home-tool-btn project-home-dev-reload"
                aria-label={devReloading ? '重载中…' : '重载界面'}
                onClick={reloadRendererUi}
                disabled={devReloading}
              >
                <Icon name="refresh" size={16} />
              </TopbarIconButton>
            )}
          </div>
          <button
            type="button"
            className="project-home-button project-home-button-primary"
            onClick={() => setCreating(true)}
          >
            <Icon name="add" size={15} /> 新建项目
          </button>
        </div>
      </header>
      <div className="project-home-content">

        {projectOpenFailure && (
          <section
            className="project-open-failure"
            role="alert"
            aria-labelledby="project-open-failure-title"
          >
            <div>
              <h2 id="project-open-failure-title">无法打开“{projectOpenFailure.projectName}”</h2>
              <p>项目文件和备份都无法读取。原文件已保留，没有被覆盖。你可以导出诊断包供排查。</p>
            </div>
            <div className="project-open-failure-actions">
              <button
                type="button"
                className="project-home-button project-home-button-quiet"
                disabled={exportingDiagnostics}
                onClick={() => void exportOpenFailureDiagnostics()}
              >
                {exportingDiagnostics ? '导出中…' : '导出诊断包'}
              </button>
              <button
                type="button"
                className="project-home-button project-home-button-quiet"
                aria-label="关闭项目打开失败提示"
                onClick={clearProjectOpenFailure}
              >
                关闭提示
              </button>
            </div>
          </section>
        )}

        {creating && (
          <ProjectCreateDialog
            title="新建项目"
            submitLabel="创建项目"
            onCancel={() => setCreating(false)}
            onSubmit={handleCreate}
          />
        )}

        {cloning && (
          <ModalShell
            size="s"
            title="复制项目"
            onClose={() => !cloneBusy && setCloning(null)}
            closeOnEscape={!cloneBusy}
            closeOnOverlay={!cloneBusy}
            initialFocusRef={cloneInputRef}
            footer={
              <>
                <button
                  type="button"
                  className={modalBtn('secondary')}
                  disabled={cloneBusy}
                  onClick={() => setCloning(null)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  form="project-clone-form"
                  className={modalBtn('primary')}
                  disabled={cloneBusy || !cloneName.trim()}
                >
                  {cloneBusy ? '复制中…' : '创建副本'}
                </button>
              </>
            }
          >
            <form
              id="project-clone-form"
              onSubmit={(event) => {
                event.preventDefault()
                void handleClone()
              }}
            >
              <p className="modal-shell-hint" style={{ margin: '0 0 14px' }}>
                复制画布、项目配置和全部项目素材，副本可以独立修改。
              </p>
              <label className="modal-field">
                <span>副本名称</span>
                <input
                  ref={cloneInputRef}
                  maxLength={120}
                  value={cloneName}
                  onChange={(event) => setCloneName(event.currentTarget.value)}
                />
              </label>
              {cloneError && (
                <div className="modal-error" role="alert" style={{ marginTop: 12 }}>
                  复制失败：{cloneError}
                </div>
              )}
            </form>
          </ModalShell>
        )}

        <main className="project-home-workspace" aria-busy={listState === 'loading'}>
          {listState === 'loading' && (
            <div className="project-home-empty" role="status">正在读取项目…</div>
          )}
          {listState === 'failed' && (
            <section className="project-open-failure" role="alert">
              <p>无法读取项目列表，请重试。</p>
              <button
                type="button"
                className="project-home-button project-home-button-quiet"
                onClick={() => void refresh()}
              >
                重新加载
              </button>
            </section>
          )}
          <div className="project-home-grid">
            {listState === 'ready' && projects.map((p) => (
              <article
                key={p.id}
                className="project-home-card"
                onPointerMove={(event) => {
                  // 与画布节点一致：柔光跟随指针；只写 CSS 变量，不触发 React 重渲染。
                  const rect = event.currentTarget.getBoundingClientRect()
                  event.currentTarget.style.setProperty(
                    '--project-card-mx',
                    `${((event.clientX - rect.left) / rect.width) * 100}%`
                  )
                  event.currentTarget.style.setProperty(
                    '--project-card-my',
                    `${((event.clientY - rect.top) / rect.height) * 100}%`
                  )
                }}
              >
                {renamingId === p.id ? (
                  <div className="project-home-card-open">
                    <input
                      autoFocus
                      className="project-home-name-input"
                      aria-label={`重命名项目 ${p.name}`}
                      value={renameValue}
                      onChange={(e) => setRenameValue(e.target.value)}
                      onBlur={() => void handleRename()}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') e.currentTarget.blur()
                        if (e.key === 'Escape') setRenamingId(null)
                      }}
                    />
                    <span className="project-home-time">{formatDate(p.updatedAt)}</span>
                  </div>
                ) : (
                  <button
                    className="project-home-card-open"
                    aria-label={`打开项目 ${p.name}`}
                    aria-describedby={projectTasks.has(p.id) ? `project-activity-${p.id}` : undefined}
                    onClick={() => handleOpen(p)}
                  >
                    <span className="project-home-name">{p.name}</span>
                    <span className="project-home-time" id={`project-activity-${p.id}`}>
                      {generationStatus(p.id) ?? formatDate(p.updatedAt)}
                    </span>
                  </button>
                )}
                <div className="project-home-card-actions">
                  <button
                    className="project-home-icon-button"
                    title="导出"
                    aria-label={`导出项目 ${p.name}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      void handleExport(p)
                    }}
                  >
                    <Icon name="download" size={15} />
                  </button>
                  <button
                    className="project-home-icon-button"
                    title="复制项目"
                    aria-label={`复制项目 ${p.name}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      setCloning(p)
                      setCloneName(`${p.name} · 副本`)
                    }}
                  >
                    <Icon name="copy" size={15} />
                  </button>
                  <button
                    className="project-home-icon-button"
                    title="重命名"
                    aria-label={`重命名项目 ${p.name}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      setRenamingId(p.id)
                      setRenameValue(p.name)
                    }}
                  >
                    <Icon name="edit" size={15} />
                  </button>
                  <button
                    className="project-home-icon-button project-home-icon-button-danger"
                    title="删除"
                    aria-label={`删除项目 ${p.name}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      void handleDelete(p.id, p.name)
                    }}
                  >
                    <Icon name="trash" size={15} />
                  </button>
                </div>
              </article>
            ))}
          </div>
        </main>
      </div>
    </div>
  )
}
