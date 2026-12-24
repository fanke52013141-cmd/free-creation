import { LITE_IMAGE_EDITION } from '@shared/edition'
import { useEffect, useRef, useState } from 'react'
import type { Editor } from 'tldraw'
import { DiagnosticsProducer, newProducerId, newSpanId, newTraceId } from '@shared/observability'
import { emitDiagnosticsEvent } from '../../engine/diagnosticsReporter'
import type { MediaAsset, MediaKind } from '@shared/types'
import {
  buildMediaAssetIndex,
  filterMediaAssets,
  mediaSourceOptions,
  type IndexedMediaAsset,
  type MediaRunFilter,
  type MediaTimeFilter
} from '../../assets/media-index'
import { useProjectMedia, useMediaStore } from '../../stores/media'
import { Icon, type IconName } from '../../components/Icon'
import { AppSelect } from '../../components/AppSelect'
import { mediaUrl } from '../../nodes/registry'
import { saveImageContactSheet } from '../../assets/image-contact-sheet'
import { CONTACT_SHEET } from '@shared/image-contact-sheet'
import { useConfirmStore } from '../../stores/confirm'
import { useToastStore } from '../../stores/toast'
import { useDragToCanvas } from '../drag-to-canvas'
import type { NodeCardShape } from '../NodeCardShape'
import { LibraryResourcePicker } from '../../library/LibraryResourcePicker'

import type { SearchDestination } from '../SearchPalette'

interface AssetsPanelProps {
  searchDestination?: SearchDestination
  projectId: string
  editor: Editor | null
  onImport: () => void
  onDropMedia: (asset: MediaAsset, x: number, y: number) => void
}

const batchDiagnostics = new DiagnosticsProducer({
  process: 'renderer',
  producerId: newProducerId('renderer')
})

const ALL_TYPE_FILTERS: { key: MediaKind | 'all'; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'image', label: '图片' },
  { key: 'video', label: '视频' },
  { key: 'audio', label: '音频' },
  { key: 'file', label: '文件' }
]

const TYPE_FILTERS = LITE_IMAGE_EDITION
  ? ALL_TYPE_FILTERS.filter((item) => item.key !== 'audio' && item.key !== 'video')
  : ALL_TYPE_FILTERS

const RUN_STATUS_OPTIONS: { value: MediaRunFilter; label: string }[] = [
  { value: 'all', label: '全部状态' },
  { value: 'success', label: '成功' },
  { value: 'failed', label: '失败' },
  { value: 'running', label: '运行中' },
  { value: 'unavailable', label: '无运行记录' }
]

const TIME_OPTIONS: { value: MediaTimeFilter; label: string }[] = [
  { value: 'all', label: '全部时间' },
  { value: 'today', label: '今天' },
  { value: '7d', label: '最近 7 天' },
  { value: '30d', label: '最近 30 天' }
]

function formatCount(n: number): string {
  if (n < 1000) return String(n)
  if (n < 10000) return `${(n / 1000).toFixed(1)}k`
  return `${Math.round(n / 1000)}k`
}

// 按资产 id 确定性生成装饰波形，保证同一素材每次渲染一致，不读取真实音频。
function waveBars(id: string): number[] {
  let seed = 0
  for (let i = 0; i < id.length; i += 1) seed = (seed * 31 + id.charCodeAt(i)) >>> 0
  return Array.from({ length: 21 }, () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return 28 + (seed % 60)
  })
}

function kindIcon(kind: MediaKind): IconName {
  if (kind === 'image') return 'image'
  if (kind === 'video') return 'video'
  if (kind === 'audio') return 'audio'
  return 'document'
}

export function AssetsPanel({
  projectId,
  searchDestination,
  editor,
  onImport,
  onDropMedia
}: AssetsPanelProps): React.JSX.Element {
  const assets = useProjectMedia(projectId)
  const loaded = useMediaStore((s) => s.projectId === projectId && s.loaded)
  const loadFailed = useMediaStore((s) => s.projectId === projectId && s.loadFailed)
  const keyword = useMediaStore((s) => s.keyword)
  const setKeyword = useMediaStore((s) => s.setKeyword)
  const sourceNodeId = useMediaStore((s) => s.sourceNodeId)
  const setSourceNodeId = useMediaStore((s) => s.setSourceNodeId)
  const runStatus = useMediaStore((s) => s.runStatus)
  const setRunStatus = useMediaStore((s) => s.setRunStatus)
  const timeRange = useMediaStore((s) => s.timeRange)
  const setTimeRange = useMediaStore((s) => s.setTimeRange)
  const load = useMediaStore((s) => s.load)
  const remove = useMediaStore((s) => s.remove)

  const [typeFilter, setTypeFilter] = useState<MediaKind | 'all'>('all')
  const [selectionMode, setSelectionMode] = useState(false)
  const [libraryMode, setLibraryMode] = useState(searchDestination?.kind === 'resource')
  const [focusedMediaId, setFocusedMediaId] = useState(
    searchDestination?.kind === 'media' ? searchDestination.id : undefined
  )
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [exporting, setExporting] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const deleteBusy = useRef(false)
  const sheetBusy = useRef(false)

  useEffect(() => {
    void load(projectId)
  }, [projectId, load])

  const shapes = editor
    ? editor
        .getCurrentPageShapes()
        .filter((shape): shape is NodeCardShape => shape.type === 'node-card')
    : []
  // 刷新失败后 store 仍保留旧数据供已打开的画布读取，面板不得再操作这份缓存。
  const ready = loaded && !loadFailed
  const indexed = buildMediaAssetIndex(ready ? assets : [], shapes)
  const sourceOptions = mediaSourceOptions(indexed)
  const filtered = filterMediaAssets(indexed, {
    filter: typeFilter,
    keyword,
    sourceNodeId,
    runStatus,
    timeRange
  })

  const counts: Record<string, number> = {
    all: indexed.length,
    image: 0,
    video: 0,
    audio: 0,
    file: 0
  }
  for (const item of indexed) counts[item.kind] += 1

  // 退出多选时在事件处理里清空已选，避免残留选中态（不使用 effect 触发级联渲染）。
  const toggleSelectionMode = (): void => {
    if (selectionMode) setSelectedIds(new Set())
    setSelectionMode((v) => !v)
  }

  const toggleSelect = (id: string): void => {
    setSelectedIds((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const visible = focusedMediaId ? indexed.filter((asset) => asset.id === focusedMediaId) : filtered
  const selectedAssets = visible.filter((item) => selectedIds.has(item.id))

  const filtersActive = typeFilter !== 'all' || !!keyword.trim() || sourceNodeId !== 'all' ||
    runStatus !== 'all' || timeRange !== 'all'
  const countSummary = `${TYPE_FILTERS.find((tab) => tab.key === typeFilter)?.label ?? '素材'}共 ${counts[typeFilter]} 项，匹配 ${visible.length} 项`
  const resetFilters = (): void => {
    clearSelection()
    setTypeFilter('all')
    setKeyword('')
    setSourceNodeId('all')
    setRunStatus('all')
    setTimeRange('all')
  }

  const clearSelection = (): void => {
    if (selectedIds.size) setSelectedIds(new Set())
  }

  // 确认对话框停留期间可能恰好发生异步刷新，不能沿用旧列表确认新数据。
  const listStillCurrent = (): boolean => {
    const state = useMediaStore.getState()
    const current = state.projectId === projectId && state.loaded && !state.loadFailed && state.assets === assets
    if (!current) useToastStore.getState().show('素材列表已变化，请重新选择。')
    return current
  }

  const handleDelete = async (asset: IndexedMediaAsset): Promise<void> => {
    const confirmed = await useConfirmStore.getState().confirm({
      title: `删除素材「${asset.name}」`,
      message: '删除后素材将从项目媒体库移除，引用它的节点会显示素材缺失，此操作不可撤销。',
      confirmText: '删除',
      danger: true
    })
    if (!confirmed || !listStillCurrent()) return
    const deleted = await remove(projectId, asset.id).catch(() => false)
    useToastStore.getState().show(deleted ? '素材已删除' : '删除素材失败')
  }

  const handleBatchDelete = async (): Promise<void> => {
    if (!selectedAssets.length || deleteBusy.current) return
    deleteBusy.current = true
    setDeleting(true)
    const context = { projectId, traceId: newTraceId(), spanId: newSpanId() }
    const count = selectedAssets.length
    try {
      const confirmed = await useConfirmStore.getState().confirm({
        title: `删除所选的 ${count} 个素材？`,
        message: '删除后，引用这些素材的节点会显示素材缺失，此操作不可撤销。',
        confirmText: '删除所选',
        danger: true
      })
      if (!confirmed || !listStillCurrent()) {
        emitDiagnosticsEvent(
          batchDiagnostics.build(
            'media.batch_delete_cancelled',
            undefined,
            '已取消批量删除素材',
            context,
            { status: 'cancelled', attributes: { count } }
          )
        )
        return
      }
      emitDiagnosticsEvent(
        batchDiagnostics.build(
          'media.batch_delete_started',
          undefined,
          '开始批量删除素材',
          context,
          { attributes: { count } }
        )
      )
      const deletedIds = new Set<string>()
      for (const asset of selectedAssets) {
        if (useMediaStore.getState().loadFailed) break
        if (await remove(projectId, asset.id).catch(() => false)) deletedIds.add(asset.id)
      }
      setSelectedIds((ids) => new Set([...ids].filter((id) => !deletedIds.has(id))))
      const deleted = deletedIds.size
      const failed = count - deleted
      emitDiagnosticsEvent(
        batchDiagnostics.build(
          failed ? 'media.batch_delete_failed' : 'media.batch_delete_completed',
          undefined,
          failed ? '有素材删除失败' : '批量删除素材完成',
          context,
          failed
            ? {
                status: 'failed',
                attributes: { count, deleted, failed },
                normalizedError: {
                  code: 'MEDIA_WRITE_FAILED',
                  category: 'media',
                  retryable: true
                }
              }
            : { status: 'success', attributes: { count, deleted, failed } }
        )
      )
      useToastStore
        .getState()
        .show(failed ? `已删除 ${deleted} 个，${failed} 个删除失败` : `已删除 ${deleted} 个素材`)
    } finally {
      deleteBusy.current = false
      setDeleting(false)
    }
  }

  const handleSaveToLibrary = async (asset: IndexedMediaAsset): Promise<void> => {
    const result = await window.api.captureLibraryMedia({
      projectId,
      mediaId: asset.id,
      title: asset.name ?? '未命名素材'
    })
    if (!result.ok) {
      useToastStore.getState().show(`保存到资源库失败：${result.error.message}`)
      return
    }
    useToastStore.getState().show(`已保存到资源库：${result.data.title}`)
  }

  const locateSource = (asset: IndexedMediaAsset): void => {
    if (!asset.source || !editor) {
      useToastStore.getState().show('该素材没有关联的来源节点')
      return
    }
    const shape = editor.getShape(asset.source.nodeId as never)
    if (!shape) {
      useToastStore.getState().show('来源节点已删除')
      return
    }
    editor.setSelectedShapes([shape.id])
    editor.zoomToSelection({ animation: { duration: 220 } })
  }

  const canSheet = selectedAssets.length > 0 && selectedAssets.length <= CONTACT_SHEET.maxItems &&
    selectedAssets.every((item) => item.kind === 'image')
  const handleContactSheet = async (): Promise<void> => {
    if (sheetBusy.current || exporting || deleting || !canSheet || !listStillCurrent()) return
    sheetBusy.current = true
    setExporting(true)
    try {
      const selectedMap = new Map(selectedAssets.map(a => [a.id, a]))
      const ordered = Array.from(selectedIds).flatMap(id => selectedMap.get(id) ?? [])
      await saveImageContactSheet(projectId, ordered, () => {
        const state = useMediaStore.getState()
        return state.projectId === projectId && !state.loadFailed && state.assets === assets
      })
      await useMediaStore.getState().refresh(projectId)
      useToastStore.getState().show('4K 编号看版已保存到项目素材')
    } catch (error) {
      useToastStore.getState().show(error instanceof Error ? error.message : '生成看版失败')
    } finally { sheetBusy.current = false; setExporting(false) }
  }

  const handleBatchExport = async (list: IndexedMediaAsset[]): Promise<void> => {
    if (!list.length) {
      useToastStore.getState().show('当前没有可导出的素材')
      return
    }
    setExporting(true)
    try {
      const result = await window.api.batchExportMedia(
        projectId,
        list.map((item) => item.id)
      )
      if (!result.ok) {
        if (result.error.code !== 'CANCELLED')
          useToastStore.getState().show(`导出失败：${result.error.message}`)
        return
      }
      if (result.data.exported > 0)
        useToastStore.getState().show(
          `已导出 ${result.data.exported} 个素材到：${result.data.targetDir}`
        )
    } finally {
      setExporting(false)
    }
  }

  return (
    <div
      className={`side-panel-body assets-panel${
        selectionMode && !libraryMode ? ' assets-panel-selection-mode' : ''
      }`}
    >
      <div className="assets-source-switch">
        <button
          type="button"
          className={!libraryMode ? 'active' : ''}
          onClick={() => setLibraryMode(false)}
        >
          项目素材
        </button>
        <button
          type="button"
          className={libraryMode ? 'active' : ''}
          onClick={() => setLibraryMode(true)}
        >
          资源库
        </button>
      </div>
      {libraryMode ? (
        <LibraryResourcePicker
          projectId={projectId}
          editor={editor}
          initialResourceId={searchDestination?.kind === 'resource' ? searchDestination.id : undefined}
        />
      ) : (
        <>
      <label className="assets-search-row">
        <Icon name="search" size={14} />
        <input
          className="assets-search"
          value={keyword}
          placeholder="搜索素材、来源或模型"
          onChange={(e) => {
            clearSelection()
            setKeyword(e.currentTarget.value)
          }}
        />
      </label>

      <div className="assets-toolbar">
        <button type="button" className="assets-toolbar-btn" onClick={onImport}>
          <Icon name="upload" size={14} />
          导入素材
        </button>
        <button
          type="button"
          className={`assets-toolbar-btn${selectionMode ? ' active' : ''}`}
          aria-pressed={selectionMode}
          disabled={deleting || !ready}
          onClick={toggleSelectionMode}
        >
          <Icon name="check" size={14} />
          批量操作
        </button>
        <button
          type="button"
          className="assets-toolbar-btn"
          disabled={exporting || deleting || visible.length === 0}
          title="导出当前筛选结果"
          onClick={() => void handleBatchExport(visible)}
        >
          <Icon name="download" size={14} />
          批量导出
        </button>
      </div>

      <div className="assets-filters">
        {TYPE_FILTERS.map((tab) => (
          <button
            key={tab.key}
            type="button"
            className={`asset-filter-tab${typeFilter === tab.key ? ' active' : ''}`}
            aria-pressed={typeFilter === tab.key}
            onClick={() => {
              if (tab.key !== typeFilter) clearSelection()
              setTypeFilter(tab.key)
            }}
          >
            {tab.label}
            <i className="asset-filter-count">{ready ? formatCount(counts[tab.key] ?? 0) : '—'}</i>
          </button>
        ))}
      </div>

      <div className="assets-advanced-filters">
        <AppSelect
          className="assets-filter-select"
          value={sourceNodeId}
          onChange={(e) => {
            clearSelection()
            setSourceNodeId(e.currentTarget.value)
          }}
          title="按来源节点筛选"
        >
          <option value="all" data-trigger-label="来源">
            全部来源
          </option>
          {sourceOptions.map((option) => (
            <option
              key={option.nodeId}
              value={option.nodeId}
              data-trigger-label={option.nodeTitle}
            >
              {option.nodeTitle}
            </option>
          ))}
        </AppSelect>
        <AppSelect
          className="assets-filter-select"
          value={runStatus}
          onChange={(e) => {
            clearSelection()
            setRunStatus(e.currentTarget.value as MediaRunFilter)
          }}
          title="按运行状态筛选"
        >
          {RUN_STATUS_OPTIONS.map((option) => (
            <option
              key={option.value}
              value={option.value}
              data-trigger-label={option.value === 'all' ? '状态' : option.label}
            >
              {option.label}
            </option>
          ))}
        </AppSelect>
        <AppSelect
          className="assets-filter-select"
          value={timeRange}
          onChange={(e) => {
            clearSelection()
            setTimeRange(e.currentTarget.value as MediaTimeFilter)
          }}
          title="按时间筛选"
        >
          {TIME_OPTIONS.map((option) => (
            <option
              key={option.value}
              value={option.value}
              data-trigger-label={
                option.value === 'all'
                  ? '时间'
                  : option.value === '7d'
                    ? '7 天'
                    : option.value === '30d'
                      ? '30 天'
                      : option.label
              }
            >
              {option.label}
            </option>
          ))}
        </AppSelect>
      </div>

      {selectionMode && (
        <div className="assets-batch-bar">
          <span className="assets-batch-count">已选 {selectedAssets.length} 个</span>
          {canSheet && <button type="button" className="assets-batch-btn"
            title="按点选顺序编号，仅生成看版副本，不修改原图"
            disabled={exporting || deleting} onClick={() => void handleContactSheet()}>
            生成 4K 编号看版
          </button>}
          <button
            type="button"
            className="assets-batch-btn"
            disabled={selectedAssets.length === 0 || exporting || deleting}
            onClick={() => void handleBatchExport(selectedAssets)}
          >
            <Icon name="download" size={12} />
            导出所选
          </button>
          <button
            type="button"
            className="assets-batch-btn"
            disabled={selectedAssets.length === 0 || exporting || deleting}
            onClick={() => void handleBatchDelete()}
          >
            <Icon name="trash" size={12} />
            {deleting ? '删除中…' : '删除所选'}
          </button>
          <button
            type="button"
            className="assets-batch-btn ghost"
            disabled={deleting || selectedAssets.length === 0}
            onClick={clearSelection}
          >
            清空选择
          </button>
        </div>
      )}

      {ready && filtersActive && !focusedMediaId && visible.length > 0 && (
        <small className="asset-match-count" role="status">{countSummary}</small>
      )}
      {focusedMediaId && (
        <button className="btn-ghost small" onClick={() => setFocusedMediaId(undefined)}>
          查看全部素材
        </button>
      )}
      {loadFailed ? (
        <div className="side-panel-empty" role="alert">
          <span>项目素材读取失败，请重试。</span>
          <button
            type="button"
            className="side-panel-secondary"
            onClick={() => {
              clearSelection()
              void load(projectId)
            }}
          >
            重试
          </button>
        </div>
      ) : ready && filtersActive && !focusedMediaId && visible.length === 0 ? (
        <div className="side-panel-empty">
          <span role="status">{countSummary}</span>
          <button type="button" className="side-panel-secondary" onClick={resetFilters}>清空筛选</button>
        </div>
      ) : visible.length === 0 && (
        <p className="side-panel-empty" role="status">
          {!loaded ? '正在读取项目素材…'
            : indexed.length > 0 || keyword.trim() || focusedMediaId || typeFilter !== 'all'
              ? '没有符合条件的素材。'
              : '还没有项目素材。导入或生成后会显示在这里。'}
        </p>
      )}
      {visible.length > 0 && (
        <div className="assets-grid">
          {visible.map((asset) => (
            <AssetCard
              key={asset.id}
              asset={asset}
              selectionMode={selectionMode}
              selected={selectedIds.has(asset.id)}
              onToggleSelect={() => {
                if (!deleting) toggleSelect(asset.id)
              }}
              onLocate={() => locateSource(asset)}
              onSaveLibrary={() => void handleSaveToLibrary(asset)}
              onDelete={() => void handleDelete(asset)}
              onDragDrop={(x, y) => onDropMedia(asset, x, y)}
            />
          ))}
        </div>
      )}
        </>
      )}
    </div>
  )
}

function AssetCard({
  asset,
  selectionMode,
  selected,
  onToggleSelect,
  onLocate,
  onSaveLibrary,
  onDelete,
  onDragDrop
}: {
  asset: IndexedMediaAsset
  selectionMode: boolean
  selected: boolean
  onToggleSelect: () => void
  onLocate: () => void
  onSaveLibrary: () => void
  onDelete: () => void
  onDragDrop: (x: number, y: number) => void
}): React.JSX.Element {
  const { startDrag } = useDragToCanvas()

  return (
    <article
      className={`asset-card project-asset-card${selected ? ' selected' : ''}`}
      onPointerDown={(e) => {
        if (selectionMode || (e.target instanceof Element && e.target.closest('button'))) return
        startDrag(
          e,
          {
            label: asset.name ?? '',
            ...(asset.kind === 'image' ? { image: mediaUrl(asset.path) } : { icon: kindIcon(asset.kind) })
          },
          onDragDrop
        )
      }}
      onClick={() => {
        if (selectionMode) onToggleSelect()
      }}
    >
      {selectionMode && (
        <button
          type="button"
          className={`asset-check${selected ? ' on' : ''}`}
          aria-label={selected ? '取消选择' : '选择素材'}
          onClick={(e) => {
            e.stopPropagation()
            onToggleSelect()
          }}
        >
          <Icon name="check" size={12} />
        </button>
      )}

      <div className={`asset-thumb kind-${asset.kind}`}
        title={asset.kind === 'video' && !selectionMode ? '视频 · 拖到画布使用' : undefined}>
        {asset.kind === 'image' && (
          <img src={mediaUrl(asset.path)} alt={asset.name} loading="lazy" draggable={false} />
        )}
        {asset.kind === 'video' && (
          <>
            {/* 视频不能用 <img>：指向 mp4 的图片请求必然裂图。用静音 video 抽首帧当封面。 */}
            <video
              src={`${mediaUrl(asset.path)}#t=0.1`}
              muted
              playsInline
              preload="metadata"
              aria-label={asset.name}
            />
            <span className="asset-video-kind">视频</span>
          </>
        )}
        {asset.kind === 'audio' && (
          <div className="asset-wave">
            {waveBars(asset.id).map((height, i) => (
              <i key={i} style={{ height: `${height}%` }} />
            ))}
          </div>
        )}
        {asset.kind === 'file' && (
          <span className="asset-thumb-icon">
            <Icon name="document" size={24} />
          </span>
        )}
      </div>

      <div className="asset-info">
        <span className="asset-name" title={asset.name}>
          {asset.name}
        </span>
      </div>

      {asset.source && <button
        type="button"
        className="asset-locate"
        aria-label="定位来源"
        onClick={(e) => {
          e.stopPropagation()
          onLocate()
        }}
      >
        <Icon name="target" size={12} />
      </button>}
      <button
        type="button"
        className="asset-library-save"
        aria-label="保存到资源库"
        onClick={(e) => {
          e.stopPropagation()
          onSaveLibrary()
        }}
      >
        <Icon name="assets" size={12} />
      </button>
      <button
        type="button"
        className="asset-delete"
        aria-label="删除素材"
        onClick={(e) => {
          e.stopPropagation()
          onDelete()
        }}
      >
        <Icon name="trash" size={12} />
      </button>
    </article>
  )
}
