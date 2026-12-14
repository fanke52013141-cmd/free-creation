// 媒体资产 store：资产中心的数据源（加载/删除/增量更新）
// 导入和生成操作完成后可调用 refresh() 增量刷新列表
import { create } from 'zustand'
import { useAppStore } from './app'
import type { MediaAsset } from '@shared/types'
import {
  filterMediaAssets,
  type IndexedMediaAsset,
  type MediaRunFilter,
  type MediaTimeFilter
} from '../assets/media-index'

const EMPTY_MEDIA: MediaAsset[] = []
let mediaRequest = 0
interface MediaState {
  projectId: string | null
  assets: MediaAsset[]
  loaded: boolean
  loadFailed: boolean
  /** 按类型筛选：all / image / video / audio / file */
  filter: MediaAsset['kind'] | 'all'
  /** 搜索关键词（匹配名称、来源信息、媒体类型与文件格式） */
  keyword: string
  /** 来源节点筛选；值始终为稳定 nodeId。 */
  sourceNodeId: string | 'all'
  /** 节点最近一次运行状态筛选。 */
  runStatus: MediaRunFilter
  /** 资产创建时间范围筛选。 */
  timeRange: MediaTimeFilter
  load: (projectId: string) => Promise<void>
  refresh: (projectId: string) => Promise<void>
  remove: (projectId: string, mediaId: string) => Promise<boolean>
  setFilter: (filter: MediaAsset['kind'] | 'all') => void
  setKeyword: (kw: string) => void
  setSourceNodeId: (nodeId: string | 'all') => void
  setRunStatus: (status: MediaRunFilter) => void
  setTimeRange: (range: MediaTimeFilter) => void
}

export const useMediaStore = create<MediaState>((set, get) => ({
  projectId: null,
  assets: [],
  loaded: false,
  loadFailed: false,
  filter: 'all',
  keyword: '',
  sourceNodeId: 'all',
  runStatus: 'all',
  timeRange: 'all',
  load: async (projectId) => {
    const current = useAppStore.getState().currentProject?.id
    if (current && current !== projectId) return
    if (get().projectId !== projectId)
      set({ projectId, assets: [], loaded: false, loadFailed: false, sourceNodeId: 'all', keyword: '' })
    await get().refresh(projectId)
  },
  refresh: async (projectId) => {
    const active = useAppStore.getState().currentProject?.id
    if (active && active !== projectId) return
    if (get().projectId !== projectId) {
      if (!active && get().projectId) return
      set({ projectId, assets: [], loaded: false, loadFailed: false, sourceNodeId: 'all', keyword: '' })
    }
    const seq = ++mediaRequest
    let res: Awaited<ReturnType<typeof window.api.listMedia>> | null
    try {
      res = await window.api.listMedia(projectId)
    } catch {
      // A disconnected bridge and a rejected read both belong to the original request.
      res = null
    }
    if (
      seq !== mediaRequest ||
      get().projectId !== projectId ||
      useAppStore.getState().currentProject?.id !== active
    )
      return
    if (res?.ok) set({ assets: res.data, loaded: true, loadFailed: false })
    else set({ loadFailed: true })
  },
  remove: async (projectId, mediaId) => {
    // A confirmation can outlive its panel. Do not delete an item from a detached list.
    if (
      useAppStore.getState().currentProject?.id !== projectId ||
      get().projectId !== projectId ||
      !get().assets.some((asset) => asset.id === mediaId)
    )
      return false
    const res = await window.api.deleteMedia(mediaId, projectId)
    if (!res.ok || !res.data) return false
    if (get().projectId === projectId) {
      ++mediaRequest
      set({ assets: get().assets.filter((a) => a.id !== mediaId) })
    }
    return true
  },
  setFilter: (filter) => set({ filter }),
  setKeyword: (keyword) => set({ keyword }),
  setSourceNodeId: (sourceNodeId) => set({ sourceNodeId }),
  setRunStatus: (runStatus) => set({ runStatus }),
  setTimeRange: (timeRange) => set({ timeRange })
}))

export function useProjectMedia(projectId: string): MediaAsset[] {
  return useMediaStore((state) => (state.projectId === projectId ? state.assets : EMPTY_MEDIA))
}

// Drop the previous document synchronously, including when an import finishes after navigation.
useAppStore.subscribe((state, before) => {
  const projectId = state.currentProject?.id ?? null
  if (projectId === before.currentProject?.id) return
  ++mediaRequest
  useMediaStore.setState({ projectId, assets: [], loaded: false, loadFailed: false, sourceNodeId: 'all', keyword: '' })
})

/** 过滤后的资产列表（类型、来源、运行状态、时间与安全关键词）。 */
export function filteredAssets(
  state: Pick<MediaState, 'filter' | 'keyword' | 'sourceNodeId' | 'runStatus' | 'timeRange'> & {
    assets: IndexedMediaAsset[]
  }
): IndexedMediaAsset[] {
  return filterMediaAssets(state.assets, state)
}
