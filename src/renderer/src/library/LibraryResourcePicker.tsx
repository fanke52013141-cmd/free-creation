import { useEffect, useRef, useState } from 'react'
import type { Editor } from 'tldraw'
import type { LibraryResourceSummary } from '@shared/library/types'
import { Icon } from '../components/Icon'
import { LibraryCardCover } from './LibraryCardCover'
import { cannotReuseResourceInEdition } from './library-edition-availability'
import { useConfirmStore } from '../stores/confirm'
import { useToastStore } from '../stores/toast'
import { insertLibraryResourceById } from './insertResource'
import { useDragToCanvas } from '../canvas/drag-to-canvas'

interface LibraryResourcePickerProps {
  initialResourceId?: string
  projectId: string
  editor: Editor | null
}

const SEARCH_DEBOUNCE_MS = 160
const SEARCH_LIMIT = 100

const resourceDate = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
})

export function LibraryResourcePicker({
  projectId,
  initialResourceId,
  editor
}: LibraryResourcePickerProps): React.JSX.Element {
  return <PickerResults key={initialResourceId ?? ''} projectId={projectId} editor={editor} initialResourceId={initialResourceId} />
}

function PickerResults({ projectId, initialResourceId, editor }: LibraryResourcePickerProps): React.JSX.Element {
  const [query, setQuery] = useState({ keyword: '', resourceId: initialResourceId })
  const [result, setResult] = useState<{
    query: typeof query
    items: LibraryResourceSummary[]
    blockedReuseId?: string
    nextCursor?: string | null
    consumed?: ReadonlySet<string>
    loadingMore?: boolean
    moreError?: boolean
    error?: string
  } | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const actionBusy = useRef(false)
  const paging = useRef<typeof query | null>(null)

  // 用请求对象而不是输入文字关联结果；A → B → A 的旧响应也不能恢复可点击卡片。
  const current = result?.query === query ? result : null
  useEffect(() => {
    let cancelled = false
    const search = async (): Promise<void> => {
      try {
        if (query.resourceId) {
          const response = await window.api.getLibraryResource({ resourceId: query.resourceId })
          if (cancelled) return
          if (!response.ok) throw new Error(response.error.message)
          setResult({
            query,
            items: response.data ? [response.data] : [],
            ...(response.data && cannotReuseResourceInEdition(response.data)
              ? { blockedReuseId: response.data.id } : {})
          })
        } else {
          const response = await window.api.searchLibrary({
            query: query.keyword.trim() || undefined,
            limit: SEARCH_LIMIT
          })
          if (cancelled) return
          if (!response.ok) throw new Error(response.error.message)
          setResult({ query, items: response.data.items, nextCursor: response.data.nextCursor })
        }
      } catch {
        if (!cancelled) setResult({ query, items: [], error: '资源读取失败，请重试。' })
      }
    }
    const timer = window.setTimeout(() => { void search() }, SEARCH_DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [query])

  const loadMore = async (): Promise<void> => {
    const cursor = current?.nextCursor
    if (!cursor || current.loadingMore || paging.current === query || actionBusy.current) return
    paging.current = query
    setResult({ ...current, moreError: false, loadingMore: true })
    try {
      const response = await window.api.searchLibrary({
        query: query.keyword.trim() || undefined,
        cursor,
        limit: SEARCH_LIMIT
      })
      if (!response.ok) throw new Error(response.error.message)
      const { nextCursor } = response.data
      if (nextCursor && (nextCursor === cursor || current.consumed?.has(nextCursor)))
        throw new Error('无效的资源分页')
      setResult((stored) => {
        // 只向发起翻页的同一次查询追加；重复的边界项保留原顺序。
        if (stored?.query !== query || stored.nextCursor !== cursor) return stored
        const items = new Map(stored.items.map((item) => [item.id, item]))
        for (const item of response.data.items) items.set(item.id, item)
        return { query, items: [...items.values()], nextCursor, consumed: new Set(stored.consumed).add(cursor) }
      })
    } catch {
      setResult((stored) => stored?.query === query && stored.nextCursor === cursor
        ? { ...stored, loadingMore: false, moreError: true } : stored)
    } finally {
      if (paging.current === query) paging.current = null
    }
  }

  // 点击添加：整份资源加入；拖拽添加时携带光标落点。
  const addResource = async (
    resource: LibraryResourceSummary,
    dropScreen?: { x: number; y: number }
  ): Promise<void> => {
    if (actionBusy.current) return
    if (!editor) {
      useToastStore.getState().show('画布尚未就绪，无法添加资源')
      return
    }
    actionBusy.current = true
    setBusyId(resource.id)
    try {
      await insertLibraryResourceById(editor, projectId, resource.id, dropScreen)
    } catch (error) {
      useToastStore.getState().show(
        `添加失败：${error instanceof Error ? error.message : String(error)}`
      )
    } finally {
      actionBusy.current = false
      setBusyId(null)
    }
  }

  // 与资源库页一致：删除是硬删除，必须二次确认。
  const handleDelete = async (resource: LibraryResourceSummary): Promise<void> => {
    if (actionBusy.current || paging.current === query) return
    actionBusy.current = true
    try {
      const confirmed = await useConfirmStore.getState().confirm({
        title: `删除资源「${resource.title}」？`,
        message: '会同时删除该资源的全部版本与内容，删除后无法恢复。',
        confirmText: '删除',
        cancelText: '取消',
        danger: true
      })
      if (!confirmed) return
      setBusyId(resource.id)
      const result = await window.api.deleteLibraryResource({ resourceId: resource.id })
      if (!result.ok) throw new Error(result.error.message)
      // 删除会移动下一页偏移；有后页时重新读取，避免跳过边界资源。
      if (current?.nextCursor) setQuery((q) => ({ ...q }))
      else setResult((stored) => stored ? {
        ...stored, items: stored.items.filter((item) => item.id !== resource.id)
      } : stored)
      useToastStore.getState().show(`已删除资源「${resource.title}」`)
    } catch (error) {
      useToastStore.getState().show(
        `删除失败：${error instanceof Error ? error.message : String(error)}`
      )
    } finally {
      actionBusy.current = false
      setBusyId(null)
    }
  }

  return (
    <div className="library-picker">
      <label className="assets-search-row">
        <Icon name="search" size={14} />
        <input
          className="assets-search"
          value={query.keyword}
          placeholder="搜索资源库"
          onChange={(event) => {
            setQuery({ resourceId: undefined, keyword: event.currentTarget.value })
          }}
        />
      </label>

      {!current ? (
        <div className="side-panel-empty" role="status">正在加载资源…</div>
      ) : current.error ? (
        <div className="side-panel-empty" role="alert">
          <span>{current.error}</span>
          <button className="side-panel-secondary" onClick={() => setQuery({ ...query })}>重试</button>
        </div>
      ) : current.items.length > 0 ? (
        <div
          className="assets-grid"
          aria-busy={current.loadingMore}
          onScroll={(event) => {
            const grid = event.currentTarget
            if (!current.moreError && grid.scrollTop + grid.clientHeight >= grid.scrollHeight - 90)
              void loadMore()
          }}
        >
          {current.items.map((resource) => (
            <LibraryCard
              key={resource.id}
              resource={resource}
              busy={busyId !== null}
              paging={!!current.loadingMore}
              reuseBlocked={current.blockedReuseId === resource.id}
              onAdd={() => void addResource(resource)}
              onDrop={(x, y) => void addResource(resource, { x, y })}
              onDelete={() => void handleDelete(resource)}
            />
          ))}
          {current.nextCursor && (
            <div className="library-picker-more" role={current.moreError ? 'alert' : 'status'}>
              {current.moreError && <span>加载下一页失败。</span>}
              <button
                type="button"
                className="side-panel-secondary"
                disabled={current.loadingMore || busyId !== null}
                onClick={() => void loadMore()}
              >
                {current.loadingMore ? '正在加载…' : current.moreError ? '重试' : '加载更多'}
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="side-panel-empty" role="status">
          {query.resourceId ? '所选资源已不存在，请重新搜索。' :
            query.keyword.trim() ? '没有匹配的资源，请修改关键词。' : '资源库暂无内容，请在主页资源库新建或导入。'}
        </div>
      )}
    </div>
  )
}

function LibraryCard({
  resource,
  busy,
  paging,
  reuseBlocked,
  onAdd,
  onDrop,
  onDelete
}: {
  resource: LibraryResourceSummary
  busy: boolean
  paging: boolean
  reuseBlocked: boolean
  onAdd: () => void
  onDrop: (x: number, y: number) => void
  onDelete: () => void
}): React.JSX.Element {
  const { startDrag, handleClick } = useDragToCanvas()
  const timestamp = resourceDate.format(resource.updatedAt).replaceAll('/', '-')

  return (
    <article className="asset-card" aria-busy={busy}>
      <button
        type="button"
        className="library-picker-add"
        aria-label={`加入资源「${resource.title}」`}
        disabled={busy || reuseBlocked}
        onPointerDown={(e) =>
          !busy && !reuseBlocked && startDrag(e, { label: resource.title, icon: resource.iconKind ?? 'assets' }, onDrop)
        }
        onClick={(event) => {
          if (!busy && !reuseBlocked) {
            if (event.detail === 0) onAdd()
            else handleClick(onAdd)
          }
        }}
      >
        {resource.iconKind && <LibraryCardCover icon={resource.iconKind} path={resource.iconKind === 'video' ? resource.videoPreviewPath : resource.coverPath} compact />}
        <span className="asset-info">
          <span className="asset-name" title={resource.title}>
            {resource.title}
          </span>
          {reuseBlocked ? (
            <span className="asset-meta">当前版本不支持加入画布</span>
          ) : (
            <time className="asset-meta" title={timestamp} aria-label={timestamp} dateTime={new Date(resource.updatedAt).toISOString()}>
              {timestamp.slice(5, 10)}
            </time>
          )}
        </span>
      </button>

      <button
        type="button"
        className="asset-delete"
        aria-label="删除资源"
        disabled={busy || paging}
        onPointerDown={(event) => event.stopPropagation()}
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
