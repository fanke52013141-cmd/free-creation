import { useEffect, useState } from 'react'
import type { Editor } from 'tldraw'
import type { LibraryResourceSummary } from '@shared/library/types'
import { Icon } from '../components/Icon'
import { LibraryCardCover } from './LibraryCardCover'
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
    error?: string
  } | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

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
          setResult({ query, items: response.data ? [response.data] : [] })
        } else {
          const response = await window.api.searchLibrary({
            query: query.keyword.trim() || undefined,
            limit: SEARCH_LIMIT
          })
          if (cancelled) return
          if (!response.ok) throw new Error(response.error.message)
          setResult({ query, items: response.data.items })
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

  // 点击添加：整份资源加入；拖拽添加时携带光标落点。
  const addResource = async (
    resource: LibraryResourceSummary,
    dropScreen?: { x: number; y: number }
  ): Promise<void> => {
    if (!editor) {
      useToastStore.getState().show('画布尚未就绪，无法添加资源')
      return
    }
    setBusyId(resource.id)
    try {
      await insertLibraryResourceById(editor, projectId, resource.id, dropScreen)
    } catch (error) {
      useToastStore.getState().show(
        `添加失败：${error instanceof Error ? error.message : String(error)}`
      )
    } finally {
      setBusyId(null)
    }
  }

  // 与资源库页一致：删除是硬删除，必须二次确认。
  const handleDelete = async (resource: LibraryResourceSummary): Promise<void> => {
    const confirmed = await useConfirmStore.getState().confirm({
      title: `删除资源「${resource.title}」？`,
      message: '会同时删除该资源的全部版本与内容，删除后无法恢复。',
      confirmText: '删除',
      cancelText: '取消',
      danger: true
    })
    if (!confirmed) return
    setBusyId(resource.id)
    try {
      const result = await window.api.deleteLibraryResource({ resourceId: resource.id })
      if (!result.ok) throw new Error(result.error.message)
      setResult((stored) => stored ? {
        ...stored, items: stored.items.filter((item) => item.id !== resource.id)
      } : stored)
      useToastStore.getState().show(`已删除资源「${resource.title}」`)
    } catch (error) {
      useToastStore.getState().show(
        `删除失败：${error instanceof Error ? error.message : String(error)}`
      )
    } finally {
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
        <div className="assets-grid">
          {current.items.map((resource) => (
            <LibraryCard
              key={resource.id}
              resource={resource}
              busy={busyId !== null}
              onAdd={() => void addResource(resource)}
              onDrop={(x, y) => void addResource(resource, { x, y })}
              onDelete={() => void handleDelete(resource)}
            />
          ))}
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
  onAdd,
  onDrop,
  onDelete
}: {
  resource: LibraryResourceSummary
  busy: boolean
  onAdd: () => void
  onDrop: (x: number, y: number) => void
  onDelete: () => void
}): React.JSX.Element {
  const { startDrag, handleClick } = useDragToCanvas()
  const timestamp = resourceDate.format(resource.updatedAt).replaceAll('/', '-')

  return (
    <article
      className="asset-card"
      aria-busy={busy}
      onPointerDown={(e) =>
        !busy && startDrag(
          e,
          {
            label: resource.title,
            icon: resource.iconKind ?? 'assets'
          },
          onDrop
        )
      }
      onClick={() => !busy && handleClick(onAdd)}
    >
      {resource.iconKind && <LibraryCardCover icon={resource.iconKind} path={resource.iconKind === 'video' ? resource.videoPreviewPath : resource.coverPath} compact />}

      <div className="asset-info">
        <span className="asset-name" title={resource.title}>
          {resource.title}
        </span>
        <time className="asset-meta" title={timestamp} aria-label={timestamp} dateTime={new Date(resource.updatedAt).toISOString()}>
          {timestamp.slice(5, 10)}
        </time>
      </div>

      <button
        type="button"
        className="asset-delete"
        aria-label="删除资源"
        disabled={busy}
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
