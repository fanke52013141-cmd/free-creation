import { RunTimeline } from './RunTimeline'
// 画布右侧抽屉面板：资产中心 / 节点流 / 历史记录（LibTV 侧栏入口落地）
// 资产中心：项目级媒体库——导入/搜索/筛选/缩略图预览/点击拖到画布/删除
// 节点流：列出用户保存的单节点或多节点组合，并允许搜索、添加和删除。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useValue, type Editor, type TLShapeId } from 'tldraw'
import type { MediaAsset } from '@shared/types'
import type { CompositeCapabilitySummary } from '@shared/composite/types'
import type { NodeCardShape } from './NodeCardShape'
import {
  buildRunIndex,
  filterRunIndex,
  type IndexedNodeRun,
  type RunStatusFilter
} from '../engine/run-index'
import { guiWorkflowInputOptions } from '../stores/workflowInput'
import { runNodeManually } from '../engine/executor'
import { useGatewayStore } from '../stores/gateway'
import { useWorkflowStore, type WorkflowTemplate } from '../stores/workflow'
import { useAppStore } from '../stores/app'
import { useSaveCoordinator } from '../stores/save-coordinator'
import { addNodeLibraryEntry, insertPublishedNodeFlow, reviewLegacyTemplate, unmarkedTemplateEdges } from './node-library'
import { CompositeVersionDialog } from '../composite/CompositeVersionDialog'
import { CompositeCanvasEditor } from '../composite/CompositeCanvasEditor'
import { markUndoPoint } from './history'
import { migrateLegacyFlowTestInputs } from './flow-test-input-drafts'
import { showNodeBesidePanel } from './side-panel-location'
import { toast } from '../stores/toast'
import { useConfirmStore } from '../stores/confirm'
import { mapRunError, statusText, recordStatusText } from '../engine/error-mapping'
import {
  restoreSnapshotSafely,
  snapshotNodeCount,
  verifyRestoredSnapshot
} from './snapshot-restore'
import { DiagnosticsProducer, newProducerId, newSpanId, newTraceId } from '@shared/observability'
import { emitDiagnosticsEvent } from '../engine/diagnosticsReporter'
import { assertCanvasIdle } from './canvas-navigation'
import { invalidateNodeLifetimes } from '../engine/node-lifetime'
import { ownsSnapshot, useHistorySnapshots, useProjectHistory, type HistorySnapshot } from '../stores/history-snapshots'
import { Icon, type IconName } from '../components/Icon'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'
import { LibraryCardCover } from '../library/LibraryCardCover'
import { AppSelect } from '../components/AppSelect'
import { AssetsPanel } from './side-panel/AssetsPanel'
import { FlowOverviewPanel } from './FlowOverviewPanel'
import { useDragToCanvas } from './drag-to-canvas'
import {
  currentHumanInbox,
  humanInboxFromOverview,
  type HumanInboxItem
} from '@shared/agent-flow/human-inbox'
import { deriveFlowSteps } from './flow-overview-model'
import {
  createInboxOverviewPoller,
  type InboxOverviewSnapshot
} from './inbox-overview-poller'
import './task-inbox.css'

import type { SearchDestination } from './SearchPalette'

export type SidePanelTab = 'assets' | 'workflow' | 'history' | 'runs' | 'tasks' | 'flow'

interface CanvasSidePanelProps {
  tab: SidePanelTab | null
  searchDestination?: (SearchDestination & { selection: number }) | null
  projectId: string
  editor: Editor | null
  onClose: () => void
  onImport: () => void
  onDropMedia: (asset: MediaAsset, x: number, y: number) => void
}

const TAB_META: Record<SidePanelTab, { title: string; icon: IconName }> = {
  assets: { title: '资产中心', icon: 'assets' },
  workflow: { title: '节点流', icon: 'node-library' },
  history: { title: '历史记录', icon: 'history' },
  runs: { title: '运行中心', icon: 'play' },
  tasks: { title: '待你处理', icon: 'edit' },
  flow: { title: '流程总览', icon: 'state-machine' }
}

const COMPOSITE_PAGE_SIZE = 100

const RUN_CENTER_FILTERS: { key: RunStatusFilter; label: string }[] = [
  { key: 'all', label: '全部状态' },
  { key: 'running', label: '运行中' },
  { key: 'waiting-input', label: '等待人工' },
  { key: 'success', label: '成功' },
  { key: 'failed', label: '失败' },
  { key: 'blocked', label: '上游受阻' },
  { key: 'review', label: '结果待核对' },
  { key: 'skipped', label: statusText('skipped') },
  { key: 'cancelled', label: statusText('cancelled') }
]

const restoreDiagnostics = new DiagnosticsProducer({
  process: 'renderer',
  producerId: newProducerId('renderer')
})

function formatTime(ts: number): string {
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`
}

// ── 节点流面板 ──
function nextVersionLabel(version: string | null): string {
  const major = Number.parseInt(version ?? '0', 10)
  return `${Number.isFinite(major) ? major + 1 : 1}.0`
}

function WorkflowPanel({
  editor,
  projectId,
  refreshKey,
  initialCapabilityId,
  onEditNodes,
  onEditInfo,
  onEditTemplateNodes
}: {
  editor: Editor | null
  projectId: string
  refreshKey: number
  initialCapabilityId?: string
  onEditNodes: (capability: CompositeCapabilitySummary) => void
  onEditInfo: (capability: CompositeCapabilitySummary) => void
  /** 流程模板类条目的「编辑节点」：与组合节点同一个全屏编辑页，保存即原位覆盖条目。 */
  onEditTemplateNodes: (template: WorkflowTemplate) => void
}): React.JSX.Element {
  const templates = useWorkflowStore((s) => s.templates)
  const templatesLoaded = useWorkflowStore((s) => s.loaded)
  const [templateFailed, setTemplateFailed] = useState(false)
  const compositeRequest = useRef({ generation: 0 })
  const [paging, setPaging] = useState(false)
  const wfLoad = useWorkflowStore((s) => s.load)
  const wfRemove = useWorkflowStore((s) => s.remove)
  const wfRename = useWorkflowStore((s) => s.rename)
  const [query, setQuery] = useState('')
  const [focusedCapabilityId, setFocusedCapabilityId] = useState(initialCapabilityId)
  const [compositePage, setCompositePage] = useState<{
    key: string
    items: CompositeCapabilitySummary[]
    nextOffset: number | null
    failed: boolean
  }>()
  const [renamingTemplate, setRenamingTemplate] = useState<WorkflowTemplate | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const needle = query.trim().toLocaleLowerCase()
  const visibleTemplates = focusedCapabilityId
    ? []
    : templates.filter((template) =>
        [template.name, ...template.nodes.flatMap((node) => [node.title, node.nodeType])].some(
          (value) => value.toLocaleLowerCase().includes(needle)
        )
      )
  const compositeQuery = focusedCapabilityId ?? query.trim()
  const compositeKey = JSON.stringify([refreshKey, projectId, focusedCapabilityId, compositeQuery])
  const activePage = compositePage?.key === compositeKey ? compositePage : undefined
  const visibleComposites = activePage?.items ?? []


  useEffect(() => {
    void wfLoad().catch((error) => {
      setTemplateFailed(true)
      toast(`加载节点流失败：${String(error)}`)
    })
  }, [wfLoad])

  const refreshComposites = useCallback((initialOffset = 0): void => {
    const gate = compositeRequest.current
    const request = ++gate.generation
    void (async () => {
      let offset = initialOffset
      let previousId: string | undefined
      try {
        while (request === gate.generation) {
          const result = await window.api.composite.search({
            query: compositeQuery || undefined, limit: COMPOSITE_PAGE_SIZE, offset
          })
          if (request !== gate.generation) return
          if (!result.ok) throw new Error()
          const nextOffset = result.data.length < COMPOSITE_PAGE_SIZE ||
            previousId === result.data[0]?.id ? null : offset + result.data.length
          const items = focusedCapabilityId
            ? result.data.filter((capability) => capability.id === focusedCapabilityId)
            : result.data
          if (focusedCapabilityId && !items.length && nextOffset !== null) {
            previousId = result.data[0]?.id
            offset = nextOffset
            continue
          }
          setCompositePage((previous) => {
            const list = initialOffset > 0 && previous?.key === compositeKey ? previous.items : []
            const byId = new Map([...list, ...items].map((item) => [item.id, item]))
            return {
              key: compositeKey, items: [...byId.values()], failed: false,
              nextOffset: focusedCapabilityId || (list.length > 0 && byId.size === list.length)
                ? null : nextOffset
            }
          })
          return
        }
      } catch {
        if (request !== gate.generation) return
        setCompositePage((previous) => ({
          key: compositeKey, items: previous?.key === compositeKey ? previous.items : [],
          nextOffset: initialOffset, failed: true
        }))
      } finally {
        if (request === gate.generation) setPaging(false)
      }
    })()
  }, [compositeKey, compositeQuery, focusedCapabilityId])

  useEffect(() => {
    const gate = compositeRequest.current
    const timer = window.setTimeout(() => refreshComposites(), 100)
    return () => {
      window.clearTimeout(timer)
      ++gate.generation
    }
  }, [refreshComposites])

  const handleDeleteComposite = async (
    capability: CompositeCapabilitySummary
  ): Promise<boolean> => {
    await useSaveCoordinator.getState().flush()
    if (useSaveCoordinator.getState().phase !== 'saved') {
      toast('当前画布尚未保存，请保存后再移除节点流。')
      return false
    }
    const references = await window.api.composite.references({ capabilityId: capability.id })
    if (!references.ok) {
      toast(`引用检查失败：${references.error.message}`)
      return false
    }
    const { projectInstances } = references.data
    const projectCount = new Set(projectInstances.map((instance) => instance.projectId)).size
    if (
      !(await useConfirmStore.getState().confirm({
        title: `删除节点流「${capability.name}」`,
        message: projectCount
          ? `将拆开 ${projectCount} 个项目里的 ${projectInstances.length} 个实例，保留节点与连线，再从库中移除。`
          : '将从库中移除。操作会检查所有项目中的实例。',
        confirmText: '删除',
        danger: true
      }))
    )
      return false
    await useSaveCoordinator.getState().flush()
    const listed = await window.api.listProjects()
    const current = listed.ok ? listed.data.find((project) => project.id === projectId) : undefined
    if (!current || useSaveCoordinator.getState().phase !== 'saved') {
      toast('当前项目的保存状态无法确认，请重试。')
      return false
    }
    const result = await window.api.composite.delete({
      capabilityId: capability.id, unpack: true, expectedGraphVersion: current.graphVersion
    })
    if (!result.ok) {
      toast(`删除失败：${result.error.message}`)
      return false
    }
    toast(`已删除节点流「${capability.name}」`)
    refreshComposites()
    return true
  }

  // 将节点流条目添加到画布：点击放在视口中心，拖拽则落在光标位置。
  const handleApply = async (tmpl: WorkflowTemplate, dropScreen?: { x: number; y: number }): Promise<void> => {
    if (!editor) return
    if (unmarkedTemplateEdges(tmpl).length) {
      const pageId = editor.getCurrentPageId()
      if (!(await reviewLegacyTemplate(tmpl)) || editor.isDisposed || pageId !== editor.getCurrentPageId()) return
    }
    const { skippedEdges, error } = addNodeLibraryEntry(editor, tmpl, true, dropScreen)
    if (error) return toast(error)
    toast(
      skippedEdges > 0
        ? `已从节点流添加「${tmpl.name}」，${skippedEdges} 条旧连线因端口不明确未恢复`
        : `已从节点流添加「${tmpl.name}」（${tmpl.nodes.length} 个节点）`
    )
  }

  // 复制节点流：以最新发布版本为基准登记一个新组合，名称加「副本」，不改动原流。
  const duplicateComposite = async (capability: CompositeCapabilitySummary): Promise<void> => {
    const version = capability.latestVersion
    if (!version) return toast('该节点流还没有已发布版本')
    const result = await window.api.composite.versionGet({ capabilityId: capability.id, version })
    if (!result.ok || !result.data) return toast('读取节点流版本失败')
    const baseId =
      capability.id
        .replace(/[^a-zA-Z0-9._-]/g, '-')
        .replace(/^[^a-zA-Z0-9]+/, '')
        .slice(0, 60) || 'composite'
    const manifest = {
      ...result.data.manifest,
      capabilityId: `${baseId}-copy-${crypto.randomUUID().slice(0, 8)}`,
      name: `${capability.name.slice(0, 116)}副本`,
      version: '1.0'
    }
    const validated = await window.api.composite.validate({ manifest })
    if (!validated.ok) return toast(validated.error.message)
    if (!validated.data.ok) {
      return toast(
        validated.data.issues.map((issue) => `[${issue.code}] ${issue.path}: ${issue.message}`).join('；')
      )
    }
    const draft = await window.api.composite.draftSave({ manifest })
    if (!draft.ok) return toast(draft.error.message)
    const published = await window.api.composite.publish({
      manifest,
      expectedRevision: draft.data.revision
    })
    if (!published.ok) return toast(published.error.message)
    refreshComposites()
    toast(`已复制节点流「${manifest.name}」`)
  }

  // 2026-11-23 用户裁决：节点流条目直接删除，不做二次确认；无论画布上有没有对应实例，
  // 画布上已创建的节点都不受影响（模板是流程蓝图，删除条目不动画布）。
  const handleRemoveTemplate = (tmpl: WorkflowTemplate): void => {
    void wfRemove(tmpl.id)
      .then(() => toast(`已删除「${tmpl.name}」`))
      .catch((error) => toast(`删除节点流条目失败：${String(error)}`))
  }

  // 2026-11-23 用户裁决：节点流条目卡片不提供「运行」入口——点击/拖拽卡片铺开到画布
  // 编辑才是本面板的用法；条目名称走「编辑名称」按钮（与外部 node.library.update 同一事务）。
  const handleRenameTemplate = async (tmpl: WorkflowTemplate, name: string): Promise<void> => {
    await wfRename(tmpl.id, name)
      .then(() => toast(`已重命名为「${name}」`))
      .catch((error) => toast(`重命名失败：${String(error)}`))
  }

  return (
    <>
      <div className="side-panel-body workflow-panel" ref={scrollRef}>
        <label className="assets-search-row">
          <Icon name="search" size={14} />
          <input
            className="assets-search"
            value={query}
            onChange={(event) => {
              setFocusedCapabilityId(undefined)
              setQuery(event.target.value)
            }}
            maxLength={200}
            placeholder="搜索节点流"
            aria-label="搜索节点流"
          />
        </label>
        {(templateFailed || activePage?.failed) ? (
          <p className="side-panel-empty" role="alert">部分节点流读取失败，请重试。</p>
        ) : visibleTemplates.length === 0 && visibleComposites.length === 0 && (
          <p className="side-panel-empty" role="status">
            {!templatesLoaded || !activePage
              ? '正在读取节点流…'
              : needle || focusedCapabilityId
                ? '没有匹配的节点流。'
                : '右键画布节点，选择“保存节点”即可复用。'}
          </p>
        )}
        {(visibleTemplates.length > 0 || visibleComposites.length > 0) && (
          <div className="assets-grid">
            {visibleComposites.map((capability) => (
              <CompositeCard
                key={`composite-${capability.id}`}
                capability={capability}
                onInsert={(dropScreen) => {
                  if (editor) void insertPublishedNodeFlow(editor, capability, dropScreen)
                }}
                onEditNodes={() => onEditNodes(capability)}
                onEditInfo={() => onEditInfo(capability)}
                onDuplicate={() => void duplicateComposite(capability)}
                onDelete={() => void handleDeleteComposite(capability)}
              />
            ))}
            {visibleTemplates.map((tmpl) => (
              <WorkflowCard
                key={tmpl.id}
                template={tmpl}
                onApply={(dropScreen) => handleApply(tmpl, dropScreen)}
                onEditNodes={async () => { if (!unmarkedTemplateEdges(tmpl).length || await reviewLegacyTemplate(tmpl)) onEditTemplateNodes(tmpl) }}
                onRename={() => setRenamingTemplate(tmpl)}
                onRemove={() => handleRemoveTemplate(tmpl)}
              />
            ))}
          </div>
        )}
        {activePage?.nextOffset != null && (
          <button type="button" className="btn-ghost small" disabled={paging}
            onClick={() => {
              setPaging(true)
              refreshComposites(activePage.nextOffset ?? 0)
            }}
          >
            {paging ? '正在读取…' : activePage.failed ? '重试读取节点流' : '加载更多节点流'}
          </button>
        )}
      </div>
      {renamingTemplate && (
        <WorkflowRenameDialog
          template={renamingTemplate}
          onClose={() => setRenamingTemplate(null)}
          onSubmit={(name) => {
            void handleRenameTemplate(renamingTemplate, name)
            setRenamingTemplate(null)
          }}
        />
      )}
    </>
  )
}

/** 组合能力卡片：与资产中心一致的悬浮纯图标动作；点击/拖拽到画布即插入固定版本实例。 */
function CompositeCard({
  capability,
  onInsert,
  onEditNodes,
  onEditInfo,
  onDuplicate,
  onDelete
}: {
  capability: CompositeCapabilitySummary
  onInsert: (dropScreen?: { x: number; y: number }) => void
  onEditNodes: () => void
  onEditInfo: () => void
  onDuplicate: () => void
  onDelete: () => void
}): React.JSX.Element {
  const { startDrag, handleClick } = useDragToCanvas()
  return (
    <article
      className="asset-card"
      title="点击添加到画布，或直接拖到画布"
      onPointerDown={(e) =>
        startDrag(e, { label: capability.name, icon: 'node-library' }, (x, y) => onInsert({ x, y }))
      }
      onClick={() => handleClick(() => onInsert())}
    >
      <LibraryCardCover icon="node-library" compact />
      <button
        type="button"
        className="composite-card-edit"
        title="铺开画布编辑内部节点：可添加任意节点、调整内容与连线"
        aria-label={`编辑节点 ${capability.name}`}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          onEditNodes()
        }}
      >
        <Icon name="edit" size={12} />
      </button>
      <button
        type="button"
        className="composite-card-settings"
        title="编辑名称"
        aria-label={`编辑名称 ${capability.name}`}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          onEditInfo()
        }}
      >
        <Icon name="settings" size={12} />
      </button>
      <button
        type="button"
        className="composite-card-copy"
        title="复制节点流（名称后加「副本」）"
        aria-label={`复制 ${capability.name}`}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          onDuplicate()
        }}
      >
        <Icon name="copy" size={12} />
      </button>
      <div className="asset-info">
        <span className="asset-name" title={capability.name}>
          {capability.name}
        </span>
      </div>
      <button
        type="button"
        className="asset-delete"
        title="拆开各项目的实例并移除节点流"
        aria-label={`删除 ${capability.name}`}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          onDelete()
        }}
      >
        <Icon name="trash" size={12} />
      </button>
    </article>
  )
}

/** 节点流卡片：与项目素材共用 .asset-card 材质；只显示名称，点击/拖拽铺开到画布编辑。 */
function WorkflowCard({
  template,
  onApply,
  onEditNodes,
  onRename,
  onRemove
}: {
  template: WorkflowTemplate
  onApply: (dropScreen?: { x: number; y: number }) => void
  onEditNodes: () => void
  onRename: () => void
  onRemove: () => void
}): React.JSX.Element {
  const { startDrag, handleClick } = useDragToCanvas()
  return (
    <article
      className="asset-card"
      title="点击铺开到画布编辑，或直接拖到画布"
      onPointerDown={(e) =>
        startDrag(e, { label: template.name, icon: 'node-library' }, (x, y) => onApply({ x, y }))
      }
      onClick={() => handleClick(() => onApply())}
    >
      <LibraryCardCover icon="node-library" compact />
      {/* 2026-11-23 用户裁决：卡片不再有「运行」按钮；动作与组合能力卡片一致——
          编辑节点（同一个全屏编辑页，保存即覆盖此条目）/编辑名称/删除。 */}
      <button
        type="button"
        className="composite-card-edit"
        title="编辑内部节点：在全屏编辑页里修改节点与连线，保存后覆盖此节点流"
        aria-label={`编辑节点 ${template.name}`}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          onEditNodes()
        }}
      >
        <Icon name="edit" size={12} />
      </button>
      <button
        type="button"
        className="composite-card-settings"
        title="编辑名称"
        aria-label={`编辑名称 ${template.name}`}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          onRename()
        }}
      >
        <Icon name="settings" size={12} />
      </button>
      <div className="asset-info">
        <span className="asset-name" title={template.name}>
          {template.name}
        </span>
      </div>
      <button
        type="button"
        className="asset-delete"
        title="删除节点流条目（画布上已创建的节点不受影响）"
        aria-label={`删除节点流条目 ${template.name}`}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation()
          onRemove()
        }}
      >
        <Icon name="trash" size={12} />
      </button>
    </article>
  )
}

/** 节点流条目改名弹窗（ModalShell 统一规范）：只改名称，内容与画布不受影响。 */
function WorkflowRenameDialog({
  template,
  onClose,
  onSubmit
}: {
  template: WorkflowTemplate
  onClose: () => void
  onSubmit: (name: string) => void
}): React.JSX.Element {
  const [name, setName] = useState(template.name)
  const inputRef = useRef<HTMLInputElement>(null)
  const trimmed = name.trim()
  return (
    <ModalShell
      size="s"
      title="编辑节点流名称"
      ariaLabel="编辑节点流名称"
      onClose={onClose}
      initialFocusRef={inputRef}
      footer={
        <>
          <button type="button" className={modalBtn('secondary')} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className={modalBtn('primary')}
            disabled={!trimmed || trimmed === template.name}
            onClick={() => onSubmit(trimmed)}
          >
            保存
          </button>
        </>
      }
    >
      <label className="library-form-field">
        <span>名称</span>
        <input
          ref={inputRef}
          maxLength={120}
          value={name}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            event.stopPropagation()
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            // 卸载弹窗会恢复原按钮焦点；禁止此 Enter 再触发“编辑名称”。
            event.preventDefault()
            if (!event.repeat && trimmed && trimmed !== template.name) onSubmit(trimmed)
          }}
          placeholder="输入新的节点流名称"
        />
      </label>
    </ModalShell>
  )
}

type RunFocus = { nodeId: string; runId: string } | null

function runInputSummary(run: IndexedNodeRun): string {
  const items = Object.entries(run.inputs).flatMap(([targetPort, sources]) =>
    sources.map((source) => `${source.portId} → ${targetPort}`)
  )
  return items.length > 0 ? items.join('、') : '无上游输入'
}

// ── 跨节点运行中心 ──
function RunsPanel({
  editor,
  projectId,
  entries,
  focus,
  onClearFocus
}: {
  editor: Editor | null
  projectId: string
  entries: IndexedNodeRun[]
  focus: RunFocus
  onClearFocus: () => void
}): React.JSX.Element {
  const providers = useGatewayStore((s) => s.providers)
  const [status, setStatus] = useState<RunStatusFilter>('all')
  const [keyword, setKeyword] = useState('')
  const [retrying, setRetrying] = useState<string | null>(null)
  const [timelineRunId, setTimelineRunId] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)

  const exportBundle = async (traceId: string): Promise<void> => {
    setExporting(true)
    try {
      const result = await window.api.exportDiagnosticsBundle({
        scope: { traceId },
        label: '流程诊断包（运行中心）'
      })
      if (result.ok) toast(`诊断包已导出（${result.data.totalEvents} 条事件）`)
      else if (result.error.code !== 'CANCELLED') toast(`导出失败：${result.error.message}`)
    } finally {
      setExporting(false)
    }
  }

  const visible = filterRunIndex(entries, {
    status,
    keyword,
    ...(focus ? { nodeId: focus.nodeId, runId: focus.runId } : {})
  })

  const locate = (run: IndexedNodeRun, panel: HTMLElement | null): void => {
    if (!editor) return toast('画布尚未就绪')
    const shape = editor.getShape(run.nodeId as TLShapeId)
    if (!shape || shape.type !== 'node-card') return toast('来源节点已删除或不可用')
    showNodeBesidePanel(editor, shape.id, panel)
    toast(`已定位到「${run.nodeTitle}」`)
  }

  const retry = async (run: IndexedNodeRun): Promise<void> => {
    if (!editor) return
    const shape = editor.getShape(run.nodeId as TLShapeId)
    if (!shape || shape.type !== 'node-card') return toast('来源节点已删除或不可用')
    setRetrying(run.runId)
    try {
      await runNodeManually(
        editor,
        projectId,
        providers,
        shape.id,
        undefined,
        undefined,
        undefined,
        guiWorkflowInputOptions
      )
    } finally {
      setRetrying(null)
    }
  }

  return (
    <div className="side-panel-body runs-panel">
      <div className="runs-toolbar">
        <label className="assets-search-row">
          <Icon name="search" size={14} />
          <input
            className="assets-search"
            placeholder="搜索运行"
            aria-label="搜索运行记录"
            title="搜索节点、运行 ID 或端口"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
          />
        </label>
        <AppSelect
          className="runs-filter-select"
          value={status}
          onChange={(event) => setStatus(event.target.value as RunStatusFilter)}
          onPointerDown={(event) => event.stopPropagation()}
          title="按运行状态筛选"
        >
          {RUN_CENTER_FILTERS.map((item) => (
            <option key={item.key} value={item.key}>
              {item.label}
            </option>
          ))}
        </AppSelect>
      </div>
      {focus && (
        <div className="runs-focus-note">
          正在查看来自资产的对应运行记录
          <button onClick={onClearFocus}>查看全部</button>
        </div>
      )}
      {(keyword.trim() || status !== 'all' || focus) && (
        <p className="runs-match-count" role="status">匹配 {visible.length} 条 / 共 {entries.length} 条</p>
      )}
      {visible.length === 0 && (
        <p className="side-panel-empty" role="status">
          {keyword.trim() || status !== 'all' || focus ? '没有符合条件的运行记录。' : '运行节点后，在这里查看进度和结果。'}
        </p>
      )}
      {visible.length > 0 && (
        <div className="runs-list">
          {visible.map((run) => {
            const rowId = `${run.nodeId}:${run.runId}`
            const expanded = timelineRunId === rowId
            return (
              <article className={`run-card ${run.status}`} key={rowId}>
                <div className="run-card-head">
                  <div>
                    <strong>{run.nodeTitle}</strong>
                    <small>
                      {run.nodeType} · {formatTime(run.startedAt)}
                      {run.isLatest ? ' · 最近' : ''}
                    </small>
                  </div>
                  <span className={`run-status ${run.waitingInput ? 'waiting-input' : run.status}`}>
                    {run.waitingInput ? '等待人工' : recordStatusText(run)}
                  </span>
                </div>
                <small className="run-id">{run.waitingInput?.runId ?? run.runId}</small>
                <p className="run-inputs">输入：{runInputSummary(run)}</p>
                {run.outputPorts && (
                  <p className="run-outputs">输出：{run.outputPorts.join('、') || '无'}</p>
                )}
                {(() => {
                  if (run.waitingInput) return (
                    <p className="run-inputs">步骤「{run.waitingInput.stepKey}」待提交。回到节点查看续跑方式。</p>
                  )
                  if (run.rootCauseIds?.length) return <p className="run-inputs">{run.error?.reason}</p>
                  if (run.requiresResultCheck && run.status !== 'running')
                    return <p className="run-error">原任务可能已经提交或计费。先核对供应商记录及本地素材；不会自动重跑。</p>
                  const guidance = mapRunError(run.status, run.error)
                  return guidance ? (
                    <div className="run-error">
                      <p>
                        {guidance.stage}：{guidance.reason}
                      </p>
                      <p className="run-error-action">{guidance.action}</p>
                    </div>
                  ) : null
                })()}
                <div className="run-card-actions">
                  {run.traceId && (
                    <>
                      <button
                        aria-expanded={expanded}
                        title="查看本次运行各阶段的诊断事件"
                        onClick={() => setTimelineRunId(expanded ? null : rowId)}
                      >
                        <Icon name="history" size={12} /> 运行详情
                      </button>
                      <button
                        disabled={exporting}
                        onClick={() => {
                          if (run.traceId) void exportBundle(run.traceId)
                        }}
                      >
                        <Icon name="download" size={12} />
                        {exporting ? '导出中…' : '导出诊断包'}
                      </button>
                    </>
                  )}
                  <button onClick={(event) => locate(run, event.currentTarget.closest('.side-panel'))}>
                    <Icon name="target" size={12} /> 回到节点
                  </button>
                </div>
                {run.status === 'failed' && !run.requiresResultCheck && run.isLatest && (
                  <div className="run-card-actions">
                    <button disabled={retrying !== null} onClick={() => void retry(run)}>
                      <Icon name="reset" size={12} />
                      {retrying === run.runId ? '重试中…' : '重试节点'}
                    </button>
                  </div>
                )}
                {expanded && run.traceId && <RunTimeline traceId={run.traceId} />}
              </article>
            )
          })}
        </div>
      )}
    </div>
  )
}

const historyDate = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23'
})

// ── 历史版本面板 ──
function HistoryPanel({
  projectId,
  editor
}: {
  projectId: string
  editor: Editor | null
}): React.JSX.Element {
  const snapshots = useProjectHistory(projectId)
  const loaded = useHistorySnapshots((s) => s.projectId === projectId && s.loaded)
  const [failedProject, setFailedProject] = useState<string | null>(null)
  const load = useHistorySnapshots((s) => s.load)
  const add = useHistorySnapshots((s) => s.add)
  const remove = useHistorySnapshots((s) => s.remove)
  const [restoring, setRestoring] = useState(false)
  const restoreBusy = useRef(false)
  const restoreContext = useRef({ projectId, editor, mounted: true })
  useLayoutEffect(() => {
    restoreContext.current = { projectId, editor, mounted: true }
    return () => {
      restoreContext.current.mounted = false
    }
  }, [projectId, editor])

  useEffect(() => {
    let current = true
    void load(projectId).catch((error) => {
      if (!current) return
      setFailedProject(projectId)
      toast(`加载历史版本失败：${String(error)}`)
    })
    return () => { current = false }
  }, [projectId, load])

  // 保存当前画布状态为版本快照
  const handleSave = async (): Promise<void> => {
    if (!editor || restoreBusy.current) return
    const snapshot = editor.store.getStoreSnapshot()
    let nodeCount = 0
    for (const s of editor.getCurrentPageShapes()) {
      if (s.type === 'node-card') nodeCount++
    }
    try {
      await add(projectId, snapshot, nodeCount, '')
      toast(`已保存版本（${nodeCount} 节点）`)
    } catch (error) {
      toast(`保存版本失败：${String(error)}`)
    }
  }

  // T05: validate and preview before mutation; protect edits made during any await.
  const handleRestore = async (snap: HistorySnapshot): Promise<void> => {
    if (!editor || restoreBusy.current) return
    if (!ownsSnapshot(projectId, snap)) return toast('历史版本已失效，请刷新后重试')
    restoreBusy.current = true
    setRestoring(true)
    const context = { projectId, traceId: newTraceId(), spanId: newSpanId() }
    const checkpointLabel = `恢复前检查点 · ${new Date().toLocaleTimeString('zh-CN')}`
    try {
      assertCanvasIdle(projectId)
      const current = editor.store.getStoreSnapshot()
      const originalContent = JSON.stringify(current)
      const result = await restoreSnapshotSafely({
        target: snap.snapshot,
        current,
        prepare: (snapshot) => editor.store.migrateSnapshot(snapshot as never),
        listAvailableMedia: async () => {
          const available = await window.api.listMedia(projectId)
          if (!available.ok) throw new Error('无法读取媒体列表')
          const files = await window.api.checkProjectMediaFiles(projectId)
          if (!files.ok) throw new Error('无法检查媒体文件')
          const missing = new Set(files.data.missingMediaIds)
          return new Set(
            available.data.filter((asset) => !missing.has(asset.id)).map((asset) => asset.id)
          )
        },
        confirm: ({ currentNodes, targetNodes, media }) =>
          useConfirmStore.getState().confirm({
            title: `恢复「${snap.label}」`,
            message: `当前 ${currentNodes} 个节点 → 此版本 ${targetNodes} 个节点。该版本引用 ${media.available.length + media.missing.length} 个媒体，其中 ${media.missing.length} 个不在当前媒体库中。${media.missing.length ? '恢复后缺失媒体无法显示。' : ''}确认后先保存恢复前检查点；恢复不会重新执行节点或重新生成素材。`,
            confirmText: media.missing.length ? '仍要恢复' : '备份并恢复',
            danger: true
          }),
        saveCheckpoint: async () => {
          assertCanvasIdle(projectId)
          if (!ownsSnapshot(projectId, snap)) throw new Error('历史版本已失效')
          await add(projectId, current, snapshotNodeCount(current), checkpointLabel)
        },
        isCurrent: () =>
          useAppStore.getState().currentProject?.id === projectId &&
          restoreContext.current.mounted &&
          restoreContext.current.projectId === projectId &&
          restoreContext.current.editor === editor,
        isUnchanged: () => {
          assertCanvasIdle(projectId)
          return JSON.stringify(editor.store.getStoreSnapshot()) === originalContent
        },
        apply: (snapshot) => {
          invalidateNodeLifetimes(editor)
          editor.store.loadStoreSnapshot(snapshot as never)
        },
        verify: (snapshot) => verifyRestoredSnapshot(snapshot, editor.store.getStoreSnapshot()),
        observe: (event, stage) => {
          const failure = event === 'failed' || event === 'rollback_failed'
          const record = restoreDiagnostics.build(
            `project.restore.${event}`,
            undefined,
            `历史版本恢复阶段：${stage}`,
            context,
            {
              ...(failure
                ? {
                    status: 'failed' as const,
                    normalizedError: {
                      code: 'RESTORE_FAILED',
                      category: 'storage',
                      retryable: false
                    }
                  }
                : event === 'completed'
                  ? { status: 'success' as const }
                  : event === 'cancelled'
                    ? { status: 'cancelled' as const }
                    : {})
            }
          )
          emitDiagnosticsEvent(record ? { ...record, phase: stage } : null)
        }
      })
      if (!restoreContext.current.mounted || restoreContext.current.projectId !== projectId) return
      if (result.kind === 'restored') {
        migrateLegacyFlowTestInputs(editor, projectId)
        markUndoPoint(editor, 'restore-snapshot')
        toast(`已回溯到「${snap.label}」；如需返回，可恢复「${checkpointLabel}」`, 5000)
      } else if (result.kind === 'cancelled') {
        toast(
          result.reason === 'content-changed'
            ? '等待恢复期间画布已有新修改，已停止恢复；请重新预览后操作'
            : '已取消恢复'
        )
      } else if (result.rollback === 'succeeded') {
        toast('版本恢复失败，已回到恢复前状态')
      } else if (result.rollback === 'failed') {
        toast(`恢复与回滚均失败；已保留「${checkpointLabel}」，请勿关闭项目`, 8000)
      } else {
        const reasons = {
          validation: '版本内容无法加载',
          'media-precheck': '无法读取媒体列表',
          confirmation: '恢复确认失败',
          checkpoint: '恢复前检查点保存失败',
          apply: '版本恢复失败'
        }
        toast(`${reasons[result.stage]}，已停止恢复，当前画布未改变`)
      }
    } finally {
      restoreBusy.current = false
      if (restoreContext.current.mounted) setRestoring(false)
    }
  }

  const handleRemove = async (snap: HistorySnapshot): Promise<void> => {
    if (restoreBusy.current) return
    if (
      !(await useConfirmStore.getState().confirm({
        title: `删除历史版本「${snap.label}」`,
        message: '删除后该版本快照不可恢复，当前画布不受影响。',
        confirmText: '删除',
        danger: true
      }))
    )
      return
    if (restoreBusy.current) return
    try {
      await remove(projectId, snap.id)
    } catch (error) {
      toast(`删除历史版本失败：${String(error)}`)
    }
  }

  return (
    <div className="side-panel-body history-panel">
      <div className="history-toolbar">
        <button
          className="history-save-btn"
          onClick={() => void handleSave()}
          disabled={!editor || restoring}
        >
          <Icon name="history" size={14} /> 保存版本
        </button>
      </div>
      {snapshots.length === 0 && (
        <p className="side-panel-empty" role="status">
          {loaded ? '点击“保存版本”，即可保留当前画布。'
            : failedProject === projectId ? '读取历史版本失败，请重新打开面板。' : '正在读取历史版本…'}
        </p>
      )}
      {snapshots.length > 0 && (
        <div className="history-list">
          {snapshots.map((snap, index) => (
            <div key={snap.id} className="history-card">
              <div className="history-card-info" title={snap.label}>
                <span className="history-card-label">{snapshots.length - index}.0 版本</span>
                {Number.isFinite(snap.timestamp) && Number.isFinite(new Date(snap.timestamp).getTime()) ? (
                  <time className="history-card-meta" dateTime={new Date(snap.timestamp).toISOString()}>
                    {historyDate.format(snap.timestamp).replaceAll('/', '-')}
                  </time>
                ) : <span className="history-card-meta">时间未知</span>}
              </div>
              <div className="history-card-actions">
                <button
                  className="history-action-btn"
                  title="回溯到此版本"
                  aria-label="回溯到此版本"
                  disabled={restoring || !editor}
                  onClick={() => void handleRestore(snap)}
                >
                  <Icon name="undo" size={16} />
                </button>
                <button
                  className="history-action-btn"
                  title="删除版本"
                  aria-label={`删除历史版本 ${snap.label}`}
                  disabled={restoring}
                  onClick={() => void handleRemove(snap)}
                >
                  <Icon name="trash" size={16} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function inboxCoordinatorIds(editor: Editor): string[] {
  const ids: string[] = []
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type !== 'node-card') continue
    const card = shape.props as { nodeType?: string; config?: string }
    if (card.nodeType !== 'agent') continue
    try {
      const config = JSON.parse(card.config ?? '{}') as { role?: string } | null
      if (config?.role === 'coordinator') ids.push(shape.id)
    } catch {
      /* 配置损坏的节点跳过，不阻断收件箱 */
    }
  }
  return ids
}

const EMPTY_INBOX_OVERVIEW: InboxOverviewSnapshot = {
  items: [], pending: false, staleCount: 0, hasStaleOverview: false
}

type InboxScope = { editor: Editor; projectId: string; pageId: string }

// O2：只读"待你处理"收件箱——聚合等待人工的节点，点击定位。不改变任何提交交互。
function TasksPanel({
  editor,
  items,
  overview
}: {
  editor: Editor | null
  items: HumanInboxItem[]
  overview: InboxOverviewSnapshot
}): React.JSX.Element {
  const [viewRole, setViewRole] = useState('')
  const alerts = items.filter((item) => item.kind === 'stalled')
  const groups = new Map<string, { name: string; items: HumanInboxItem[] }>()
  for (const item of items) {
    if (item.kind === 'stalled') continue
    const roleId = item.humanRole?.roleId ?? 'owner'
    const group = groups.get(roleId) ?? {
      name: roleId === 'owner' ? '我' : item.humanRole?.name ?? roleId,
      items: []
    }
    group.items.push(item)
    groups.set(roleId, group)
  }
  const selectedRole = groups.has(viewRole) ? viewRole : ''
  const locate = (item: HumanInboxItem, panel: HTMLElement | null): void => {
    if (!editor) return toast('画布尚未就绪')
    const shape = editor.getShape(item.nodeId as TLShapeId)
    if (!shape || shape.type !== 'node-card') return toast('来源节点已删除或不可用')
    showNodeBesidePanel(editor, shape.id, panel)
    toast(`已定位到「${item.title}」`)
  }
  const renderItem = (item: HumanInboxItem): React.JSX.Element => (
    <article className="run-card" key={item.nodeId} role={item.kind === 'stalled' ? 'status' : undefined}>
      <div className="run-card-head">
        <div>
          <strong>{item.title}</strong>
          <small>
            {item.kind === 'stalled'
              ? '流程停滞'
              : item.kind === 'human-task'
              ? '人工任务'
              : item.kind === 'coordinator'
                ? '主控 Agent'
                : item.kind === 'review'
                  ? '审核门控'
                  : item.kind === 'input'
                    ? '待补输入'
                    : '协作 Agent'}{' '}
            · {item.reason}
          </small>
        </div>
      </div>
      <div className="run-card-actions">
        <button onClick={(event) => locate(item, event.currentTarget.closest('.side-panel'))}>
          <Icon name="target" size={12} /> 回到节点
        </button>
      </div>
    </article>
  )
  return (
    <div className="side-panel-body runs-panel">
      {alerts.length > 0 && (
        <section className="runs-list" aria-label="流程">
          <strong>流程</strong>
          {alerts.map(renderItem)}
        </section>
      )}
      {overview.staleCount > 0 ? (
        <p className="inbox-read-status" role="status">
          {overview.hasStaleOverview
            ? '部分流程待办未刷新，已保留上次结果，正在重试。'
            : '暂未读到部分流程待办，正在重试。'}
        </p>
      ) : overview.pending ? (
        <p className="inbox-read-status" role="status">正在读取流程待办…</p>
      ) : items.length === 0 && (
        <p className="side-panel-empty" role="status">当前没有待处理事项。</p>
      )}
      {groups.size > 1 && (
        <div className="runs-toolbar inbox-role-filter">
          <span>查看角色</span>
          <AppSelect
            aria-label="查看角色"
            className="runs-filter-select"
            value={selectedRole}
            onChange={(event) => setViewRole(event.target.value)}
          >
            <option value="">全部角色</option>
            {[...groups].map(([roleId, group]) => (
              <option key={roleId} value={roleId}>{group.name}</option>
            ))}
          </AppSelect>
        </div>
      )}
      {selectedRole && (
        <p className="runs-match-count" role="status">
          匹配 {(groups.get(selectedRole)?.items.length ?? 0) + alerts.length} 项 / 共 {items.length} 项
        </p>
      )}
      {items.length > 0 &&
        [...groups]
          .filter(([roleId]) => !selectedRole || roleId === selectedRole)
          .map(([roleId, group]) => (
            <section className="runs-list" key={roleId} aria-label={group.name}>
              <strong>{group.name}</strong>
              {group.items.map(renderItem)}
            </section>
          ))}
    </div>
  )
}

export function CanvasSidePanel({
  tab,
  searchDestination,
  projectId,
  editor,
  onClose,
  onImport,
  onDropMedia
}: CanvasSidePanelProps): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [runFocus, setRunFocus] = useState<RunFocus>(null)
  // 全屏节点流编辑与名称弹窗的状态放在不随侧栏开关卸载的外层：
  // 打开契约面板等动作会收起侧栏（tab=null），编辑器必须继续存在。
  const [canvasEdit, setCanvasEdit] = useState<{
    capability: CompositeCapabilitySummary
    manifest: import('@shared/composite/manifest').CompositeManifest
    draftRevision: number | null
  } | null>(null)
  // 流程模板类条目也在同一个全屏编辑页里改（2026-11-23 用户裁决：节点流的编辑都用专门页面）。
  const [templateEdit, setTemplateEdit] = useState<WorkflowTemplate | null>(null)
  const [settingsDialog, setSettingsDialog] = useState<CompositeCapabilitySummary | null>(null)
  const [libraryRefreshKey, setLibraryRefreshKey] = useState(0)

  // 编辑节点：优先恢复未发布草稿；没有草稿时以最新发布版本为基准铺开画布。
  const openCanvasEdit = async (capability: CompositeCapabilitySummary): Promise<void> => {
    const latest = capability.latestVersion
    if (!latest) return toast('该节点流还没有已发布版本')
    const draft = await window.api.composite.draftGet(capability.id)
    if (!draft.ok) return toast('读取节点流草稿失败')
    if (draft.data) {
      const manifest = structuredClone(draft.data.manifest)
      manifest.version = nextVersionLabel(latest)
      setCanvasEdit({ capability, manifest, draftRevision: draft.data.revision })
      toast('已恢复上次保存的内容')
      return
    }
    const result = await window.api.composite.versionGet({
      capabilityId: capability.id,
      version: latest
    })
    if (!result.ok || !result.data) return toast('读取节点流版本失败')
    const manifest = structuredClone(result.data.manifest)
    // 已发布版本不可变：全屏编辑默认准备下一个主版本，保存/另存为新版本分离。
    manifest.version = nextVersionLabel(latest)
    setCanvasEdit({ capability, manifest, draftRevision: null })
  }
  const runEntries = useValue(
    'run center entries',
    () =>
      tab === 'runs' && editor
        ? buildRunIndex(
            editor
              .getCurrentPageShapes()
              .filter((shape): shape is NodeCardShape => shape.type === 'node-card')
          )
        : [],
    [tab, editor]
  )
  // 审核复审等状态来自主控运行事实，不写画布或改变任务权限。
  const inboxPageId = useValue(
    'inbox page',
    () => tab === 'tasks' && editor ? editor.getCurrentPageId() : null,
    [tab, editor]
  )
  const inboxScope = useMemo<InboxScope | null>(
    () => editor && projectId && inboxPageId ? { editor, projectId, pageId: inboxPageId } : null,
    [editor, projectId, inboxPageId]
  )
  const inboxCoordinatorKey = useValue(
    'inbox coordinator membership',
    () => inboxScope ? JSON.stringify(inboxCoordinatorIds(inboxScope.editor)) : '[]',
    [inboxScope]
  )
  const [inboxRead, setInboxRead] = useState<{
    scope: InboxScope
    snapshot: InboxOverviewSnapshot
  } | null>(null)
  const inboxRefresh = useRef<(() => void) | null>(null)

  useEffect(() => {
    if (!inboxScope || !window.api.flowRunOverview) return
    const { editor, projectId, pageId } = inboxScope
    const poller = createInboxOverviewPoller({
      activeIds: () => editor.getCurrentPageId() === pageId ? inboxCoordinatorIds(editor) : [],
      read: async (nodeId) => {
        const reply = await window.api.flowRunOverview({ projectId, nodeId })
        if (!reply.ok || reply.data.projectId !== projectId) return null
        const { overview } = reply.data
        if (overview === null) return []
        if (overview?.nodeId !== nodeId) return null
        return humanInboxFromOverview(overview, deriveFlowSteps(overview))
      },
      publish: (snapshot) => setInboxRead({ scope: inboxScope, snapshot }),
      hidden: () => document.hidden
    })
    inboxRefresh.current = poller.refresh
    window.addEventListener('canvas-agent-task-updated', poller.refresh)
    return () => {
      poller.dispose()
      inboxRefresh.current = null
      window.removeEventListener('canvas-agent-task-updated', poller.refresh)
    }
  }, [inboxScope])

  useEffect(() => {
    inboxRefresh.current?.()
  }, [inboxScope, inboxCoordinatorKey])

  const overviewInbox = inboxRead?.scope === inboxScope
    ? inboxRead.snapshot
    : inboxCoordinatorKey === '[]'
      ? EMPTY_INBOX_OVERVIEW
      : { ...EMPTY_INBOX_OVERVIEW, pending: true }
  const humanInbox = useValue(
    'human inbox items',
    () =>
      tab === 'tasks' && editor
        ? currentHumanInbox(
            editor
              .getCurrentPageShapes()
              .filter((shape): shape is NodeCardShape => shape.type === 'node-card'),
            overviewInbox.items
          )
        : [],
    [tab, editor, overviewInbox]
  )

  useEffect(() => {
    if (!tab) return
    const onKey = (e: KeyboardEvent): void => {
      // 全屏编辑期间 Escape 属于编辑器（取消选中/退出编辑态），不连带收起侧栏。
      if (canvasEdit || templateEdit || e.defaultPrevented || document.querySelector('.modal-shell-overlay')) return
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [tab, onClose, canvasEdit, templateEdit])

  const meta = tab ? TAB_META[tab] : null

  return (
    <>
      {tab && meta && (
        <div className={`side-panel side-panel--${tab}`} ref={ref}>
          <div className="side-panel-head">
            <span className="side-panel-icon">
              <Icon name={meta.icon} size={17} />
            </span>
            <strong className="side-panel-title">
              {meta.title}
              {tab === 'runs' && <span className="side-panel-count">（共 {runEntries.length} 条）</span>}
              {tab === 'tasks' && (humanInbox.length > 0 || (!overviewInbox.pending && !overviewInbox.staleCount)) &&
                <span className="side-panel-count">（共 {humanInbox.length} 项）</span>}
            </strong>
            <button className="side-panel-close" aria-label="关闭面板" onClick={onClose}>
              <Icon name="close" size={15} />
            </button>
          </div>
          {tab === 'assets' && (
            <AssetsPanel
              key={`${projectId}:${searchDestination?.selection ?? ''}`}
              searchDestination={
                searchDestination?.kind === 'workflow' ? undefined : (searchDestination ?? undefined)
              }
              projectId={projectId}
              editor={editor}
              onImport={onImport}
              onDropMedia={onDropMedia}
            />
          )}
          {tab === 'workflow' && (
            <WorkflowPanel
              key={searchDestination?.selection}
              initialCapabilityId={
                searchDestination?.kind === 'workflow' ? searchDestination.id : undefined
              }
              editor={editor}
              projectId={projectId}
              refreshKey={libraryRefreshKey}
              onEditNodes={(capability) => void openCanvasEdit(capability)}
              onEditInfo={(capability) => setSettingsDialog(capability)}
              onEditTemplateNodes={setTemplateEdit}
            />
          )}
          {tab === 'history' && <HistoryPanel projectId={projectId} editor={editor} />}
          {tab === 'runs' && (
            <RunsPanel
              editor={editor}
              projectId={projectId}
              entries={runEntries}
              focus={runFocus}
              onClearFocus={() => setRunFocus(null)}
            />
          )}
          {tab === 'tasks' && <TasksPanel editor={editor} items={humanInbox} overview={overviewInbox} />}
          {tab === 'flow' && <FlowOverviewPanel editor={editor} projectId={projectId} onClose={onClose} />}
        </div>
      )}
      {canvasEdit && (
        <CompositeCanvasEditor
          target={{
            kind: 'composite',
            capability: canvasEdit.capability,
            manifest: canvasEdit.manifest,
            draftRevision: canvasEdit.draftRevision
          }}
          projectId={projectId}
          onClose={() => setCanvasEdit(null)}
          onSaved={() => setLibraryRefreshKey((key) => key + 1)}
        />
      )}
      {templateEdit && (
        <CompositeCanvasEditor
          target={{ kind: 'template', template: templateEdit }}
          projectId={projectId}
          onClose={() => setTemplateEdit(null)}
          onSaved={() => setLibraryRefreshKey((key) => key + 1)}
        />
      )}
      {settingsDialog && (
        <CompositeVersionDialog
          capability={settingsDialog}
          onClose={() => setSettingsDialog(null)}
          onPublished={() => setLibraryRefreshKey((key) => key + 1)}
        />
      )}
    </>
  )
}
