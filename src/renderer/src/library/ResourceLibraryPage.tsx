import { TopbarIconButton } from '../components/TopbarIconButton'
import { DiagnosticsProducer, newProducerId, newSpanId, newTraceId } from '@shared/observability'
import { emitDiagnosticsEvent } from '../engine/diagnosticsReporter'
import { GenerationLoadingOverlay } from '../canvas/GenerationLoadingOverlay'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { LIBRARY_FAVORITES_CATEGORY_ID } from '@shared/library/types'
import type { LibraryResourceDetail, LibraryResourceSummary, CreateLibraryResourceInput, PublishLibraryRevisionInput } from '@shared/library/types'
import type { LibraryCategory } from '@shared/library/blueprint'
import { Icon } from '../components/Icon'
import { AppSelect } from '../components/AppSelect'
import { consumeEscapeClaim } from '../components/escape-owner'
import { mediaUrl } from '../nodes/registry'
import { useConfirmStore } from '../stores/confirm'
import { useToastStore } from '../stores/toast'
import { LibraryCardCover } from './LibraryCardCover'
import { LibraryPreviewLightbox } from './LibraryPreviewLightbox'
import { LibraryResourceForm } from './LibraryResourceForm'
import { LibraryCategoryEditor } from './LibraryCategoryEditor'
import { libraryValueTypeLabel, libraryVersionLabel } from './value-type-labels'
import { recipeVariableLabel, recipeVariablePlaceholder } from './recipe-metadata'
import './library.css'

const batchDiagnostics = new DiagnosticsProducer({ process: 'renderer', producerId: newProducerId('renderer') })

const revisionDate = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23'
})

function formatRevisionDate(timestamp: number): string {
  return revisionDate.format(timestamp).replaceAll('/', '-')
}

function ResourceCard({ resource, onOpen, onPreview, onDragStart, selected, favoriteBusy, onToggleFavorite }: { resource: LibraryResourceSummary; onOpen: React.MouseEventHandler<HTMLButtonElement>; onPreview: (resource: LibraryResourceSummary) => void; selected?: boolean; onDragStart?: React.DragEventHandler<HTMLButtonElement>; favoriteBusy?: boolean; onToggleFavorite: (resource: LibraryResourceSummary) => void }): React.JSX.Element {
  const isFavorite = resource.isFavorite === true
  return (
    <div className={`library-resource-card-shell${isFavorite ? ' is-favorite' : ''}${selected !== undefined ? ' is-batch-mode' : ''}`}>
      <button
        type="button"
        className="library-resource-card"
        aria-pressed={selected}
        title={`${resource.title}\n单击查看详情`}
        draggable={Boolean(onDragStart)}
        onDragStart={onDragStart}
        onClick={onOpen}
      >
        {selected !== undefined && <span className="library-card-selection" aria-hidden="true">{selected ? '✓' : ''}</span>}
        {resource.iconKind && <LibraryCardCover icon={resource.iconKind} path={resource.iconKind === 'video' ? resource.videoPreviewPath : resource.coverPath} />}
        <div className="library-resource-card-body">
          <div className="library-resource-card-title"><strong>{resource.title}</strong></div>
        </div>
      </button>
      {selected === undefined && resource.coverPath && (
        <button
          type="button"
          className="library-card-preview"
          data-resource-id={resource.id}
          aria-label={`预览大图：${resource.title}`}
          title="预览大图"
          onPointerDown={(event) => event.stopPropagation()}
          onDragStart={(event) => { event.preventDefault(); event.stopPropagation() }}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            onPreview(resource)
          }}
        >
          <Icon name="eye" size={15} />
        </button>
      )}
      <button
        type="button"
        className="library-favorite-star"
        data-resource-id={resource.id}
        aria-label={`${isFavorite ? '取消收藏' : '收藏'}：${resource.title}`}
        aria-pressed={isFavorite}
        title={isFavorite ? '取消收藏' : '收藏'}
        disabled={Boolean(favoriteBusy)}
        onPointerDown={(event) => event.stopPropagation()}
        onDragStart={(event) => { event.preventDefault(); event.stopPropagation() }}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          if (!favoriteBusy) onToggleFavorite(resource)
        }}
      >
        <Icon name="star" size={15} fill={isFavorite ? 'currentColor' : 'none'} />
      </button>
    </div>
  )
}

function RecipePreview({ component, onCopy }: { component: LibraryResourceDetail['components'][number]; onCopy: (text: string) => void }): React.JSX.Element {
  const detected = [...(component.text ?? '').matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_-]{0,63})\s*\}\}/g)].map((match) => match[1])
  const configured = Array.isArray(component.metadata.variables)
    ? component.metadata.variables.filter((value): value is string => typeof value === 'string')
    : []
  const variables = [...new Set([...configured, ...detected])]
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(variables.map((name) => [name, ''])))
  const preview = (component.text ?? '').replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_-]{0,63})\s*\}\}/g, (_match, name: string) => values[name] || `{{${name}}}`)
  return (
    <div className="library-recipe-preview">
      <div className="library-recipe-inputs">
        {variables.map((name) => <label key={name}><span>{recipeVariableLabel(component.metadata, name)}</span><input value={values[name] ?? ''} onChange={(event) => { const value = event.currentTarget.value; setValues((current) => ({ ...current, [name]: value })) }} placeholder={recipeVariablePlaceholder(component.metadata, name)} /></label>)}
        {variables.length === 0 && <small>这个配方没有变量，可直接查看或复制模板。</small>}
      </div>
      <pre>{preview || '（空提示词模板）'}</pre>
      {Boolean(component.metadata.modelParameters) && typeof component.metadata.modelParameters === 'object' && (
        <details className="library-recipe-parameters"><summary>模型参数与参考用途</summary>
          <pre>{JSON.stringify(component.metadata.modelParameters, null, 2)}</pre>
          {Array.isArray(component.metadata.referenceRoles) && <small>参考组件：{component.metadata.referenceRoles.filter((role): role is string => typeof role === 'string').join('、') || '无'}</small>}
        </details>
      )}
      <button className="library-copy-text" onClick={() => onCopy(preview)}><Icon name="copy" size={13} />复制预览提示词</button>
    </div>
  )
}

function ComponentPreview({ component, onCopy }: { component: LibraryResourceDetail['components'][number]; onCopy: (text: string) => void }): React.JSX.Element {
  if (component.valueType === 'recipe') {
    return <article className="library-component-preview"><RecipePreview component={component} onCopy={onCopy} /></article>
  }
  return (
    <article className="library-component-preview">
      {component.valueType === 'image' && component.blobPath ? (
        <img className="library-preview-image" src={mediaUrl(component.blobPath)} alt={component.role} />
      ) : component.valueType === 'audio' && component.blobPath ? (
        <audio controls src={mediaUrl(component.blobPath)} />
      ) : component.valueType === 'video' && component.blobPath ? (
        <video controls src={mediaUrl(component.blobPath)} />
      ) : component.text !== undefined ? (
        <pre className="library-preview-text">{component.text || '（空内容）'}</pre>
      ) : (
        <div className="library-preview-file"><Icon name="document" size={17} /><span>{component.fileName ?? '资源文件'}</span></div>
      )}
      {component.text !== undefined && component.text && <button className="library-copy-text" onClick={() => onCopy(component.text ?? '')}><Icon name="copy" size={13} />复制文本</button>}
      {component.fileName && (component.text !== undefined || (component.blobPath && ['image', 'audio', 'video'].includes(component.valueType))) && <small className="library-component-file-name">{component.fileName}</small>}
    </article>
  )
}

interface LibraryFilter {
  categoryId: string
  query: string
  favoriteOnly: boolean
  refreshVersion: number
}

interface LibraryPage {
  filter: LibraryFilter
  version: number
  nextCursor: string | null
  consumed: ReadonlySet<string>
}

export function ResourceLibraryPage({ onBack }: { onBack: () => void }): React.JSX.Element {
  const [resources, setResources] = useState<LibraryResourceSummary[]>([])
  const [categories, setCategories] = useState<LibraryCategory[]>([])
  const [categoryState, setCategoryState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const categoryRequest = useRef(0)
  const [categoryId, setCategoryId] = useState('')
  const [query, setQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchWidth, setSearchWidth] = useState(0)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const searchSlotRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLElement>(null)
  const [categoryEditor, setCategoryEditor] = useState<{ initial?: LibraryCategory } | null>(null)
  const [favoriteOnly, setFavoriteOnly] = useState(false)
  const [favoriteBusyIds, setFavoriteBusyIds] = useState<ReadonlySet<string>>(new Set())
  const [preview, setPreview] = useState<{ filter: LibraryFilter; index: number } | null>(null)
  const [page, setPage] = useState<LibraryPage | null>(null)
  const [refreshVersion, setRefreshVersion] = useState(0)
  const [readFailure, setReadFailure] = useState<{ filter: LibraryFilter; message: string; more: boolean } | null>(null)
  const retryPage = useRef<(() => void) | null>(null)
  const tabsRef = useRef<HTMLDivElement>(null)
  // 从 Radix 选项进入分类编辑器时，原选项已经卸载。关闭后将焦点还给选择器。
  useEffect(() => {
    if (!categoryEditor?.initial) return
    const trigger = tabsRef.current?.closest('nav')?.querySelector<HTMLButtonElement>('.library-edit-category-select')
    return () => {
      if (trigger?.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [categoryEditor])
  useLayoutEffect(() => {
    const tabs = tabsRef.current
    if (!tabs) return
    const reveal = (): void => {
      tabs.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    const observer = new ResizeObserver(reveal)
    observer.observe(tabs)
    reveal()
    return () => observer.disconnect()
  }, [categoryId, categories])
  // 切换 A → B → A 时，先前 A 的卡片不能在新结果返回前重新激活。
  const filter = useMemo(() => ({ categoryId, query, favoriteOnly, refreshVersion }), [categoryId, query, favoriteOnly, refreshVersion])
  const failure = readFailure?.filter === filter ? readFailure : null
  // 预览绑定打开时的筛选条件：切换分类/收藏/关键词后旧预览自动失效，无须额外 effect 复位。
  const previewIndex = preview && preview.filter === filter ? preview.index : null
  const batchReady = page?.filter === filter && (!failure || failure.more)
  const nextCursor = page?.nextCursor
  // 风格库只保留两种画框：影视横卡占一个基础行，海报竖卡占两个基础行；
  // 全部、我的收藏、未分类是混合来源，按图片真实横竖形态落位；
  // 手绘风格库原图以 1:1 方图为主，使用统一方形画框图鉴墙避免拉伸与大面积模糊留边。
  const gridLayout = useMemo<'mixed' | 'poster' | 'still' | 'swatch'>(() => {
    if (!categoryId || categoryId === LIBRARY_FAVORITES_CATEGORY_ID || categoryId === 'legacy') return 'mixed'
    const categoryName = categories.find((item) => item.id === categoryId)?.name ?? ''
    if (/画风图鉴|手绘风格库/.test(categoryName)) return 'swatch'
    if (/海报|平面|杂志|封面/.test(categoryName)) return 'poster'
    if (/电影|动画|视觉|影像/.test(categoryName)) return 'still'
    return 'mixed'
  }, [categoryId, categories])
  // 顶部搜索默认收起为图标；点击后字段向左展开，左边缘与筛选行「仅看收藏」左对齐。
  const measureSearchWidth = useCallback((): void => {
    const slot = searchSlotRef.current
    const header = headerRef.current
    const favorite = header?.parentElement?.querySelector<HTMLElement>('.library-favorite-only') ?? null
    if (!slot || !header || !favorite) return
    const slotRect = slot.getBoundingClientRect()
    const favRect = favorite.getBoundingClientRect()
    const titleRight = header.querySelector('.library-header-label')?.getBoundingClientRect().right ?? 0
    const desired = slotRect.right - favRect.left
    const maxWidth = Math.max(200, slotRect.right - titleRight - 24)
    setSearchWidth(Math.round(Math.max(200, Math.min(desired, maxWidth))))
  }, [])
  useEffect(() => {
    if (!searchOpen) return
    const remeasure = (): void => measureSearchWidth()
    window.addEventListener('resize', remeasure)
    const actions = headerRef.current?.parentElement?.querySelector('.library-row-actions')
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(remeasure)
    if (actions) observer?.observe(actions)
    return () => {
      window.removeEventListener('resize', remeasure)
      observer?.disconnect()
    }
  }, [searchOpen, measureSearchWidth])
  const filterRef = useRef(filter)
  const requestVersion = useRef(0)
  useLayoutEffect(() => {
    filterRef.current = filter
    requestVersion.current += 1
  }, [filter])
  const [batchMode, setBatchMode] = useState(false)
  const [batchIds, setBatchIds] = useState(new Set<string>())
  const [batchBusy, setBatchBusy] = useState(false)
  const [transfer, setTransfer] = useState<'import' | 'export' | null>(null)
  const transferLock = useRef(false)
  const batchAnchor = useRef<string | null>(null)
  const clearBatchSelection = (): void => {
    batchAnchor.current = null
    setBatchIds(new Set())
  }
  const allSelected = resources.length > 0 && resources.every((item) => batchIds.has(item.id))
  const selectCard = (id: string, range: boolean): void => {
    const start = resources.findIndex((item) => item.id === batchAnchor.current)
    const end = resources.findIndex((item) => item.id === id)
    if (!range || start < 0) batchAnchor.current = id
    setBatchIds((current) => {
      const next = new Set(current)
      if (range && start >= 0) {
        resources.slice(Math.min(start, end), Math.max(start, end) + 1).forEach((item) => next.add(item.id))
      } else if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedRevisionId, setSelectedRevisionId] = useState<string | undefined>()
  const [detail, setDetail] = useState<LibraryResourceDetail | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [detailRetry, setDetailRetry] = useState(0)
  const drawerRef = useRef<HTMLElement>(null)
  const triggerRef = useRef<HTMLElement | null>(null)
  const openDetail = (resourceId: string, revisionId: string): void => {
    setDetail(null)
    setDetailError('')
    setSelectedId(resourceId)
    setSelectedRevisionId(revisionId)
  }
  // 详情抽屉保留现有布局；上层编辑器及二次确认各自接管焦点。
  useLayoutEffect(() => {
    if (!selectedId) {
      if (triggerRef.current?.isConnected) triggerRef.current.focus({ preventScroll: true })
      else tabsRef.current?.querySelector<HTMLButtonElement>('button.active')?.focus({ preventScroll: true })
      triggerRef.current = null
      return
    }
    if (!formOpen) drawerRef.current?.querySelector<HTMLElement>('.library-icon-button')?.focus()
  }, [selectedId, formOpen])
  const browserRef = useRef<HTMLElement | null>(null)
  const gridRef = useRef<HTMLDivElement | null>(null)
  const loadMoreRef = useRef<HTMLDivElement | null>(null)

  // 固定基础行高仅用于「全部 / 收藏 / 未分类」等横竖混排流：横卡占 1 行、竖卡占 2 行。
  // 海报、影视、方图图鉴都是单一画框比例，CSS 直接按宽高比自然排布，避免测量时序/异常窗口尺寸把封面压塌。
  useLayoutEffect(() => {
    const grid = gridRef.current
    if (!grid || resources.length === 0 || gridLayout !== 'mixed') return

    let frame = 0
    const measure = (): void => {
      const card = grid.querySelector<HTMLElement>('.library-resource-card')
      const cover = card?.querySelector<HTMLElement>('.library-resource-cover')
      const body = card?.querySelector<HTMLElement>('.library-resource-card-body')
      if (!card || !cover || !body) return

      const cardStyle = window.getComputedStyle(card)
      const borderHeight = Number.parseFloat(cardStyle.borderTopWidth) + Number.parseFloat(cardStyle.borderBottomWidth)
      const coverWidth = cover.clientWidth
      if (coverWidth <= 0) return

      const rowHeight = Math.ceil((coverWidth * 9) / 16 + body.offsetHeight + borderHeight)
      grid.style.setProperty('--library-row-height', `${rowHeight}px`)
    }

    measure()
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(measure)
    })
    observer.observe(grid)
    const firstCard = grid.querySelector<HTMLElement>('.library-resource-card')
    if (firstCard) observer.observe(firstCard)
    if (document.fonts) void document.fonts.ready.then(measure)

    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [resources.length, gridLayout, categoryId, selectedId, batchMode])

  // 离开本页只撤下本页仍在展示的消息，不清掉其他任务之后发出的通知。
  const lastNotice = useRef<ReturnType<typeof setTimeout> | null>(null)
  const notify = (message: string): void => {
    if (!browserRef.current?.isConnected) return
    useToastStore.getState().show(message)
    lastNotice.current = useToastStore.getState().timer
  }
  const dismissNotice = useCallback(() => {
    const toast = useToastStore.getState()
    if (toast.timer && toast.timer === lastNotice.current) toast.clear()
  }, [])
  useLayoutEffect(() => dismissNotice, [dismissNotice])
  const detailLoading = Boolean(selectedId) && (!detail || detail.id !== selectedId || detail.selectedRevisionId !== selectedRevisionId)
  const loadPageData = useCallback(async (): Promise<void> => {
    const sequence = ++categoryRequest.current
    setCategoryState('loading')
    try {
      const result = await window.api.listLibraryCategories()
      if (sequence !== categoryRequest.current) return
      if (result.ok) {
        setCategories(result.data)
        setCategoryState('ready')
      } else setCategoryState('failed')
    } catch {
      if (sequence === categoryRequest.current) setCategoryState('failed')
    }
  }, [])

  const loadResources = useCallback(async (previous?: LibraryPage): Promise<boolean> => {
    if (filterRef.current !== filter || (previous && previous.version !== requestVersion.current))
      return false
    const version = previous?.version ?? ++requestVersion.current
    const cursor = previous?.nextCursor ?? undefined
    setReadFailure(null)
    const result = await window.api.searchLibrary({
      query, categoryId: categoryId || undefined, favoriteOnly: favoriteOnly || undefined, cursor, limit: 48
    }).catch(() => null)
    if (requestVersion.current !== version) return false
    if (!result?.ok) {
      setReadFailure({
        filter, more: Boolean(previous),
        message: result ? `资源库读取失败：${result.error.message}` : '资源库读取失败，请重试'
      })
      return false
    }

    // 跨页可能收到相同资源（例如列表在滚动时更新）。保留原顺序，摘要取最近结果。
    const items = result.data.items.filter((item) => !item.archivedAt && (!(categoryId === LIBRARY_FAVORITES_CATEGORY_ID || favoriteOnly) || item.isFavorite))
    setResources((current) => {
      const byId = new Map((previous ? current : []).map((item) => [item.id, item]))
      for (const item of items) byId.set(item.id, item)
      return [...byId.values()]
    })
    const consumed = new Set(previous?.consumed)
    if (cursor) consumed.add(cursor)
    const next = result.data.nextCursor
    setPage({ filter, version, consumed, nextCursor: next && !consumed.has(next) ? next : null })
    return true
  }, [categoryId, query, favoriteOnly, filter])

  const toggleFavorite = async (target: LibraryResourceSummary): Promise<void> => {
    if (favoriteBusyIds.has(target.id)) return
    const nextFavorite = !target.isFavorite
    setFavoriteBusyIds((current) => new Set(current).add(target.id))
    try {
      const result = await window.api.setLibraryResourceFavorite({ resourceId: target.id, favorite: nextFavorite })
      if (!result.ok) {
        notify(`收藏状态更新失败：${result.error.message}`)
        return
      }
      setDetail((current) => current && current.id === target.id ? { ...current, isFavorite: nextFavorite } : current)
      const insideFavoriteFilter = categoryId === LIBRARY_FAVORITES_CATEGORY_ID || favoriteOnly
      if (insideFavoriteFilter && !nextFavorite) {
        // 在收藏筛选视图里取消收藏：重新拉取第一页，保证 OFFSET 分页与卡片移除一致。
        void loadResources()
      } else {
        setResources((current) => current.map((item) => item.id === target.id ? { ...item, isFavorite: nextFavorite } : item))
      }
    } catch {
      notify('收藏状态更新失败，请重试')
    } finally {
      setFavoriteBusyIds((current) => {
        const next = new Set(current)
        next.delete(target.id)
        return next
      })
    }
  }

  // 只在新页提交后检查下一页；Promise 结束时 DOM 和游标可能仍停在前一页。
  useEffect(() => {
    const container = browserRef.current
    if (!container || !page?.nextCursor || page.filter !== filter) return
    let busy = false
    const maybeLoadMore = (): void => {
      const sentinel = loadMoreRef.current
      if (busy || !sentinel || sentinel.getBoundingClientRect().top > container.clientHeight + 480) return
      busy = true
      void loadResources(page).then((committed) => {
        // 失败时等下一次真实滚动重试，不在 finally 中自旋。
        if (!committed) busy = false
      })
    }
    retryPage.current = maybeLoadMore
    container.addEventListener('scroll', maybeLoadMore, { passive: true })
    maybeLoadMore()
    return () => {
      retryPage.current = null
      container.removeEventListener('scroll', maybeLoadMore)
    }
  }, [filter, page, loadResources])

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadPageData() }, 0)
    return () => window.clearTimeout(timer)
  }, [loadPageData])
  useEffect(() => {
    const timer = window.setTimeout(() => { void loadResources() }, 180)
    return () => window.clearTimeout(timer)
  }, [loadResources])

  useEffect(() => {
    if (!selectedId) return
    let cancelled = false
    void window.api.getLibraryResource({ resourceId: selectedId, revisionId: selectedRevisionId }).then((result) => {
      if (cancelled) return
      if (!result.ok) setDetailError(`读取资源详情失败：${result.error.message}`)
      else if (!result.data || result.data.id !== selectedId || result.data.selectedRevisionId !== selectedRevisionId)
        setDetailError('所选资源或版本已不存在，请关闭后重新选择。')
      else setDetail(result.data)
    }).catch(() => {
      if (!cancelled) setDetailError('读取资源详情失败，请重试。')
    })
    return () => { cancelled = true }
  }, [selectedId, selectedRevisionId, detailRetry])

  const saveResource = async (input: CreateLibraryResourceInput | PublishLibraryRevisionInput): Promise<void> => {
    const isRevision = 'resourceId' in input
    const result = isRevision
      ? await window.api.publishLibraryRevision(input as PublishLibraryRevisionInput)
      : await window.api.createLibraryResource(input as CreateLibraryResourceInput)
    if (!result.ok) throw new Error(result.error.message)
    setFormOpen(false)
    setCategoryId(result.data.category?.id ?? 'legacy')
    openDetail(result.data.id, result.data.latestRevisionId)
    await loadResources()
    await loadPageData()
    notify(isRevision ? `已保存「${result.data.title}」为 ${libraryVersionLabel(result.data.revisionNumber)}` : `已保存资源「${result.data.title}」`)
  }

  /** 2026-11-06 用户裁决：资源库不做归档，确认后彻底删除（含全部版本）。 */
  const deleteResource = async (): Promise<void> => {
    if (!detail) return
    const confirmed = await useConfirmStore.getState().confirm({
      title: `删除资源「${detail.title}」？`,
      message: '会同时删除该资源的全部版本与内容，删除后无法恢复。',
      confirmText: '删除',
      cancelText: '取消',
      danger: true
    })
    if (!confirmed) return
    const result = await window.api.deleteLibraryResource({ resourceId: detail.id })
    if (!result.ok) return notify(`删除失败：${result.error.message}`)
    setDetail(null)
    setSelectedId(null)
    await loadResources()
    notify(`已删除资源「${detail.title}」`)
  }

  const runBatch = async (action: 'delete' | 'export'): Promise<void> => {
    const ids = [...batchIds]
    if (!ids.length || batchBusy || transferLock.current || !batchReady) return
    setBatchBusy(true)
    try {
      if (action === 'export') {
        await transferLibrary('export', ids)
        return
      }
      const confirmed = await useConfirmStore.getState().confirm({
        title: `删除所选的 ${ids.length} 项资源？`,
        message: '会同时删除这些资源的全部版本与内容，删除后无法恢复。',
        confirmText: '删除所选',
        danger: true
      })
      const context = { traceId: newTraceId(), spanId: newSpanId() }
      const count = ids.length
      if (!confirmed) {
        emitDiagnosticsEvent(batchDiagnostics.build('library.batch_delete_cancelled', undefined, '已取消批量删除资源', context, { status: 'cancelled', attributes: { count } }))
        return
      }
      emitDiagnosticsEvent(batchDiagnostics.build('library.batch_delete_started', undefined, '开始批量删除资源', context, { attributes: { count } }))
      const deleted = new Set<string>()
      for (const resourceId of ids) {
        const result = await window.api.deleteLibraryResource({ resourceId }).catch(() => null)
        if (result?.ok && result.data) deleted.add(resourceId)
      }
      setBatchIds((current) => new Set([...current].filter((id) => !deleted.has(id))))
      setResources((current) => current.filter((item) => !deleted.has(item.id)))
      batchAnchor.current = null
      const failed = count - deleted.size
      emitDiagnosticsEvent(batchDiagnostics.build(
        failed ? 'library.batch_delete_failed' : 'library.batch_delete_completed',
        undefined, failed ? '部分资源删除失败' : '批量删除资源完成', context,
        { status: failed ? 'failed' : 'success', attributes: { count, deleted: deleted.size, failed } }
      ))
      if (filterRef.current === filter) await loadResources()
      notify(failed ? `已删除 ${deleted.size} 项，${failed} 项删除失败` : `已删除 ${deleted.size} 项资源`)
    } catch {
      notify(action === 'export' ? '导出资源失败' : '无法刷新资源列表')
    } finally {
      setBatchBusy(false)
    }
  }

  const copyText = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      notify('文本已复制')
    } catch {
      notify('无法访问剪贴板，请手动选择文本复制')
    }
  }

  const transferLibrary = async (direction: 'import' | 'export', resourceIds?: string[]): Promise<void> => {
    if (transferLock.current || (batchBusy && !resourceIds)) return
    transferLock.current = true
    dismissNotice()
    setTransfer(direction)
    try {
      if (direction === 'import') {
        const result = await window.api.importLibrary()
        if (!result.ok) {
          if (result.error.code !== 'CANCELLED') notify(`导入失败：${result.error.message}`)
          return
        }
        await loadPageData()
        clearBatchSelection()
        setRefreshVersion((version) => version + 1)
        notify(`已导入 ${result.data.imported} 项资源`)
      } else {
        const result = await window.api.exportLibrary({ resourceIds })
        if (!result.ok) {
          if (result.error.code !== 'CANCELLED') notify(`导出失败：${result.error.message}`)
          return
        }
        notify(`资产包已导出到 ${result.data.path}`)
      }
    } catch {
      notify(direction === 'import' ? '导入失败，请重试。' : '导出失败，请重试。')
    } finally {
      transferLock.current = false
      setTransfer(null)
    }
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return
      const shortcut = (event.metaKey || event.ctrlKey) && ['n'].includes(event.key.toLowerCase())
      if (categoryEditor || formOpen || document.querySelector('.modal-shell-overlay')) {
        if (shortcut) event.preventDefault()
        return
      }
      // 大图预览是详情之上的临时层；Esc 只关闭预览，保留背后的详情分栏。
      if (previewIndex !== null) return
      if (selectedId) {
        if (shortcut) event.preventDefault()
        if (event.key === 'Tab') {
          const controls = drawerRef.current?.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), audio[controls], video[controls], summary'
          )
          if (!controls?.length) return
          const first = controls[0]
          const last = controls[controls.length - 1]
          if (!drawerRef.current?.contains(document.activeElement) ||
              document.activeElement === (event.shiftKey ? first : last)) {
            event.preventDefault()
            const target = event.shiftKey ? last : first
            target.focus()
          }
        }
        if (event.key !== 'Escape') return
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        measureSearchWidth()
        setSearchOpen(true)
        window.setTimeout(() => searchInputRef.current?.focus(), 0)
      } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'n') {
        event.preventDefault()
        setSelectedId(null)
        setFormOpen(true)
      } else if (event.key === 'Escape') {
        // 内层浮层（AppSelect 下拉、菜单）打开时，Esc 属于它：先让它关闭，
        // 不能在这里把编辑器/页面一起关掉（与 ModalShell 的优先级一致）。
        // Radix 会在 document 层先卸载浮层，所以这里用捕获阶段留下的归属标记判断。
        if (consumeEscapeClaim()) return
        if (searchOpen && headerRef.current?.contains(document.activeElement)) {
          setQuery('')
          setSearchOpen(false)
          return
        }
        if (selectedId) setSelectedId(null)
        else onBack()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [categoryEditor, formOpen, measureSearchWidth, onBack, previewIndex, searchOpen, selectedId])

  return (
    <div className="resource-library-page">
      <header ref={headerRef} className="library-page-header">
        <div className="library-header-context">
          <span className="library-header-label"><Icon name="assets" size={15} />资源库</span>
        </div>
        <div className="library-page-actions">
          <div ref={searchSlotRef} className="library-search-slot">
            <TopbarIconButton
              type="button"
              className={`library-search-trigger${query.trim() ? ' is-active' : ''}`}
              aria-label="搜索资源"
              aria-expanded={searchOpen}
              title="搜索资源（Ctrl+K）"
              onClick={() => {
                if (searchOpen) {
                  searchInputRef.current?.focus()
                  return
                }
                measureSearchWidth()
                setSearchOpen(true)
                window.setTimeout(() => searchInputRef.current?.focus(), 0)
              }}
            >
              <Icon name="search" size={16} />
            </TopbarIconButton>
            {searchOpen && (
              <div
                className="library-search-field"
                style={{ width: searchWidth ? `${searchWidth}px` : undefined }}
                onMouseDown={(event) => {
                  if (event.target === event.currentTarget) {
                    event.preventDefault()
                    searchInputRef.current?.focus()
                  }
                }}
              >
                <Icon name="search" size={14} />
                <input
                  ref={searchInputRef}
                  aria-label="搜索资源"
                  placeholder={categoryId ? '搜索当前分类' : '搜索全部资源'}
                  value={query}
                  onChange={(event) => { clearBatchSelection(); setQuery(event.currentTarget.value) }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      event.stopPropagation()
                      // Esc 一次收干净：清空关键词并收起字段，避免留下看不见的筛选条件。
                      setQuery('')
                      setSearchOpen(false)
                    }
                  }}
                  onBlur={(event) => {
                    const next = event.relatedTarget as Node | null
                    if (!event.currentTarget.value.trim() && !event.currentTarget.closest('.library-search-slot')?.contains(next)) {
                      setSearchOpen(false)
                    }
                  }}
                />
                {query && (
                  <button
                    type="button"
                    className="library-search-clear"
                    aria-label="清空搜索"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => { setQuery(''); searchInputRef.current?.focus() }}
                  >
                    <Icon name="close" size={12} />
                  </button>
                )}
              </div>
            )}
          </div>
          <div className="library-tool-group" role="group" aria-label="资源库工具">
            {transfer && <span className="library-batch-status" role="status">{transfer === 'import' ? '导入中…' : '导出中…'}</span>}
            <TopbarIconButton type="button" className="library-tool-btn" aria-label="导入资产包" disabled={!!transfer || batchBusy} onClick={() => void transferLibrary('import')}><Icon name="upload" size={16} /></TopbarIconButton>
            <TopbarIconButton type="button" className="library-tool-btn" aria-label="导出资产包" disabled={!!transfer || batchBusy} onClick={() => void transferLibrary('export')}><Icon name="download" size={16} /></TopbarIconButton>
          </div>
          {/* 2026-11-06 用户反馈：进入资源库后找不到返回入口——在系统窗口按钮左侧再放一个固定返回图标。 */}
          <TopbarIconButton type="button" className="library-home-btn" aria-label="返回项目列表" onClick={onBack}>
            <Icon name="home" size={16} />
          </TopbarIconButton>
        </div>
      </header>

      <nav className="library-filter-row" aria-label="资源分类">
        {categoryState === 'loading' && <span className="library-batch-status" role="status">正在读取分类…</span>}
        {categoryState === 'failed' && (
          <div className="library-category-retry" role="alert">
            分类读取失败
            <button type="button" className="library-secondary" onClick={() => void loadPageData()}>重试分类</button>
          </div>
        )}
        <div className="library-category-tabs-wrap">
          <div
            ref={tabsRef}
            className="library-category-tabs"
            onPointerDown={(event) => {
              if (event.button !== 0) return
              const el = event.currentTarget
              const startX = event.clientX
              const startScrollLeft = el.scrollLeft
              let dragged = false
              const onMove = (moveEvent: PointerEvent): void => {
                const dx = moveEvent.clientX - startX
                if (!dragged && Math.abs(dx) > 4) {
                  dragged = true
                  el.classList.add('is-dragging')
                }
                if (dragged) el.scrollLeft = startScrollLeft - dx
              }
              const onUp = (): void => {
                window.removeEventListener('pointermove', onMove)
                window.removeEventListener('pointerup', onUp)
                el.classList.remove('is-dragging')
                if (dragged) {
                  const suppressClick = (clickEvent: MouseEvent): void => {
                    clickEvent.preventDefault()
                    clickEvent.stopPropagation()
                  }
                  el.addEventListener('click', suppressClick, { capture: true, once: true })
                  window.setTimeout(() => el.removeEventListener('click', suppressClick, { capture: true }), 0)
                }
              }
              window.addEventListener('pointermove', onMove)
              window.addEventListener('pointerup', onUp)
            }}
            onWheel={(event) => {
              if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
                event.currentTarget.scrollLeft += event.deltaY
              }
            }}
          >
            <button className={!categoryId ? 'active' : ''} onClick={() => { clearBatchSelection(); setCategoryId('') }}>全部</button>
            <button className={categoryId === LIBRARY_FAVORITES_CATEGORY_ID ? 'active' : ''} onClick={() => { clearBatchSelection(); setCategoryId(LIBRARY_FAVORITES_CATEGORY_ID) }}>我的收藏</button>
            <button className={categoryId === 'legacy' ? 'active' : ''} onClick={() => { clearBatchSelection(); setCategoryId('legacy') }}>未分类</button>
            {categories.map((category) => (
              <button
                key={category.id}
                className={categoryId === category.id ? 'active' : ''}
                disabled={categoryState !== 'ready'}
                onClick={() => { clearBatchSelection(); setCategoryId(category.id) }}
                title={`浏览分类：${category.name}`}
              >
                {category.name}
              </button>
            ))}
          </div>
        </div>

        <div className="library-row-actions">
          <label className={`library-favorite-only${favoriteOnly ? ' is-checked' : ''}`} title="只展示已收藏的资源">
            <input type="checkbox" checked={favoriteOnly} onChange={(event) => { clearBatchSelection(); setFavoriteOnly(event.currentTarget.checked) }} />
            <span>仅看收藏</span>
          </label>
          <button type="button" className="library-secondary" disabled={batchBusy || !!transfer} aria-pressed={batchMode} onClick={() => { clearBatchSelection(); setBatchMode(!batchMode) }}>
            {batchMode ? '退出批量管理' : '批量管理'}
          </button>
          {batchMode ? (
            <>
              <span className="library-batch-status" role="status">已选 {batchIds.size} 项</span>
              <button type="button" className="library-secondary" disabled={!batchIds.size || batchBusy || !!transfer || !batchReady} onClick={() => void runBatch('export')}>批量导出</button>
              <button type="button" className="library-secondary library-batch-delete" disabled={!batchIds.size || batchBusy || !!transfer || !batchReady} onClick={() => void runBatch('delete')}>批量删除</button>
              <button type="button" className="library-secondary" disabled={!resources.length || batchBusy || !batchReady} onClick={() => {
                batchAnchor.current = null
                setBatchIds(allSelected ? new Set() : new Set(resources.map((item) => item.id)))
              }}>{allSelected ? '取消全选' : nextCursor ? '全选已加载' : '全选'}</button>
            </>
          ) : (
            <>
              <button type="button" className="library-header-text-btn" disabled={categoryState !== 'ready'} onClick={() => setCategoryEditor({})}>
                <Icon name="add" size={13} />新建分类
              </button>
              <AppSelect
                className="library-edit-category-select"
                disabled={categoryState !== 'ready' || !categories.length}
                value=""
                aria-label="编辑分类"
                onChange={(event) => {
                  const category = categories.find((item) => item.id === event.target.value)
                  if (category) setCategoryEditor({ initial: category })
                }}
              >
                <option value="">编辑分类</option>
                {categories.map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                  </option>
                ))}
              </AppSelect>
              <button className="library-primary" onClick={() => { setSelectedId(null); setFormOpen(true) }}><span className="library-primary-icon"><Icon name="add" size={14} /></span>新建资源</button>
            </>
          )}
        </div>
      </nav>
      <div className="library-workspace">
          <main ref={browserRef} className="library-resource-browser">
            {!batchReady && (
              <div className="library-empty-state" role={failure ? 'alert' : 'status'}>
                {failure ? <>
                  <p>{failure.message}</p>
                  <button className="library-secondary" onClick={() => setRefreshVersion((value) => value + 1)}>重新加载</button>
                </> : <p>正在加载资源…</p>}
              </div>
            )}
            {batchReady && !resources.length && !nextCursor && (
              <div className="library-empty-state" role="status">
                <h2>{query.trim() ? '没有匹配的资源' : favoriteOnly || categoryId === LIBRARY_FAVORITES_CATEGORY_ID ? '还没有收藏的资源' : categoryId ? '该分类还没有资源' : '资源库暂无内容'}</h2>
                {(query.trim() || favoriteOnly || categoryId === LIBRARY_FAVORITES_CATEGORY_ID || categoryId) && (
                  <p>{query.trim() ? '请修改关键词或清空搜索。' : favoriteOnly || categoryId === LIBRARY_FAVORITES_CATEGORY_ID ? '将鼠标移到资源封面上，点击右上角星标即可收藏。' : '可切换分类，或新建资源。'}</p>
                )}
              </div>
            )}
            {batchReady && resources.length > 0 && (
              <div ref={gridRef} className={`library-resource-grid layout-${gridLayout}`}>
                {resources.map((resource, index) => <ResourceCard
                  key={resource.id}
                  resource={resource}
                  selected={batchMode ? batchIds.has(resource.id) : undefined}
                  favoriteBusy={favoriteBusyIds.has(resource.id)}
                  onToggleFavorite={(target) => void toggleFavorite(target)}
                  onPreview={(target) => {
                    const targetIndex = resources.findIndex((item) => item.id === target.id)
                    setPreview({ filter, index: targetIndex >= 0 ? targetIndex : index })
                  }}
                  onOpen={(event) => {
                    if (batchMode) {
                      if (!batchBusy && batchReady) selectCard(resource.id, event.shiftKey)
                      return
                    }
                    triggerRef.current = event.currentTarget
                    openDetail(resource.id, resource.latestRevisionId)
                  }}
                  onDragStart={batchMode ? undefined : (event) => event.dataTransfer.setData('application/x-canvas-library-resource', resource.id)}
                />)}
              </div>
            )}
            {batchReady && nextCursor && (
              <div ref={loadMoreRef} className="library-load-more" role={failure ? 'alert' : 'status'}>
                {failure ? <><span>{failure.message}</span><button className="library-secondary" onClick={() => retryPage.current?.()}>重试</button></> : '正在加载更多…'}
              </div>
            )}
          </main>
        </div>
      {selectedId && (
        <div className="library-detail-mask" onMouseDown={(event) => event.target === event.currentTarget && setSelectedId(null)}>
          <aside ref={drawerRef} className="library-detail-panel" role="dialog" aria-modal="true" aria-label="资源详情">
            <header className="library-detail-header">
              <h2 className="library-detail-header-title" title={detail?.selectedTitle}>{detailLoading ? '资源详情' : detail?.selectedTitle ?? '资源详情'}</h2>
              <button className="library-icon-button" aria-label="关闭详情" onClick={() => setSelectedId(null)}><Icon name="close" size={17} /></button>
            </header>
            {detailError ? (
              <div className="library-empty-state" role="alert">
                <p>{detailError}</p>
                <button className="library-secondary" onClick={() => {
                  setDetailError('')
                  setDetailRetry((value) => value + 1)
                  drawerRef.current?.querySelector<HTMLElement>('.library-icon-button')?.focus()
                }}>重试</button>
              </div>
            ) : detailLoading || !detail ? <GenerationLoadingOverlay title="正在读取资源" compact /> : (
              <>
                <div className="library-detail-scroll">
                  <div className="library-detail-section">
                    <div className="library-detail-section-title">
                      <h3>资源内容</h3>
                      {detail.selectedDescription && (
                        <button type="button" className="library-copy-text library-copy-prompt" onClick={() => void copyText(detail.selectedDescription ?? '')}>
                          <Icon name="copy" size={13} />复制
                        </button>
                      )}
                    </div>
                    {detail.selectedDescription && <p className="library-detail-description">{detail.selectedDescription}</p>}
                    <div className="library-detail-tags">{detail.tags.map((tag) => <span key={tag}>{tag}</span>)}</div>
                    {detail.components.map((component) => (
                      <div className="library-detail-component-row" key={component.id}>
                        <div className="library-detail-component-head">
                          <span>{component.role}</span>
                          <small>{libraryValueTypeLabel(component.valueType)}</small>
                        </div>
                        <ComponentPreview component={component} onCopy={(text) => void copyText(text)} />
                      </div>
                    ))}
                  </div>
                  <div className="library-detail-section">
                    <div className="library-detail-section-title"><h3>版本记录</h3></div>
                    <div className="library-version-history" role="group" aria-label="资源版本历史">
                      {detail.revisions.map((revision) => {
                        const selected = revision.id === detail.selectedRevisionId
                        return <button type="button" aria-pressed={selected} key={revision.id} className={`library-version-entry${selected ? ' selected' : ''}`} onClick={() => { if (!selected) openDetail(detail.id, revision.id) }}>
                          <span className="library-version-entry-marker" />
                          <span className="library-version-entry-body">
                            <span className="library-version-entry-title">
                              <strong>{libraryVersionLabel(revision.revisionNumber)}</strong>
                              <time className="library-version-date" dateTime={new Date(revision.createdAt).toISOString()}>{formatRevisionDate(revision.createdAt)}</time>
                            </span>
                            {revision.changeNote && <span className="library-version-entry-note">{revision.changeNote}</span>}
                          </span>
                        </button>
                      })}
                    </div>
                  </div>
                </div>
                <footer className="library-detail-actions">
                  <button className="library-detail-delete" onClick={() => void deleteResource()} title="删除资源">
                    <Icon name="trash" size={14} />删除资源
                  </button>
                  <button className="library-primary" onClick={() => setFormOpen(true)}>
                    <Icon name="edit" size={14} />
                    {detail.selectedRevisionId === detail.latestRevisionId
                      ? '编辑资源'
                      : `以 ${libraryVersionLabel(detail.selectedRevisionNumber)} 为基础新建版本`}
                  </button>
                </footer>
              </>
            )}
          </aside>
        </div>
      )}

      {previewIndex !== null && (
        <LibraryPreviewLightbox
          items={resources}
          index={Math.min(previewIndex, resources.length - 1)}
          onClose={() => setPreview(null)}
          onIndexChange={(next) => setPreview((current) => (current ? { ...current, index: next } : current))}
        />
      )}

      {formOpen && <LibraryResourceForm categories={categories} categoryState={categoryState} onRetryCategories={loadPageData} detail={selectedId ? detail ?? undefined : undefined} onCancel={() => setFormOpen(false)} onSave={saveResource} />}
      {categoryEditor && <LibraryCategoryEditor initial={categoryEditor.initial} onClose={() => setCategoryEditor(null)} onSaved={(category) => {
        setCategoryEditor(null)
        setCategories((current) => [...current.filter((item) => item.id !== category.id), category].sort((a, b) => a.name.localeCompare(b.name)))
        notify(`分类「${category.name}」已保存`)
      }} onDeleted={(id, result) => {
        setCategoryEditor(null)
        setCategories((current) => current.filter((item) => item.id !== id))
        setSelectedId(null)
        clearBatchSelection()
        if (categoryId === id) setCategoryId('')
        else void loadResources()
        notify(result.cleanupFailed
          ? `已删除分类和 ${result.deletedCount} 项资源，${result.cleanupFailed} 个文件清理失败。`
          : `已删除分类和 ${result.deletedCount} 项资源。`)
      }} />}
    </div>
  )
}
