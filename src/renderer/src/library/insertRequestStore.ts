import { create } from 'zustand'

export interface InsertRequest {
  projectId: string
  resourceId: string
  revisionId: string
  componentIds: string[]
  pageId?: string
  dropScreen?: { x: number; y: number }
}
export const useResourceInsertRequest = create<{
  request: InsertRequest | null
  set: (request: InsertRequest | null) => void
}>((set) => ({
  request: null,
  set: (request) => set({ request })
}))
