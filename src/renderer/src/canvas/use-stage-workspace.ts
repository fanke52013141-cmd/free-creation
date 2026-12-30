import { useSyncExternalStore } from 'react'

export interface WorkspaceTurn {
  requestId?: string
  originBranchId?: string
  seq: number
  role: 'user' | 'assistant' | 'note'
  text: string
  status: string
}
export interface DraftRecord {
  branchId: string
  revision: number
  name: string
  draft: string
  input: string
  mode: 'selection' | 'continuous'
  turns: readonly WorkspaceTurn[]
  archived: boolean
}
export type LocalEdits = Partial<Pick<DraftRecord, 'draft' | 'input'>>
export type DraftPatch = LocalEdits &
  Partial<Pick<DraftRecord, 'mode' | 'name'>> & { note?: string }
export interface WriteIntent {
  branchId: string
  expectedRevision: number
  operationId: string
  patch: DraftPatch
}
type SaveStatus = 'saved' | 'dirty' | 'saving' | 'unsaved' | 'conflict'
export interface DraftSnapshot extends DraftRecord {
  status: SaveStatus
  problem?: string
}
export function shouldSubmitComposer(
  key: string,
  shift: boolean,
  composing: boolean,
  keyCode: number
): boolean {
  return key === 'Enter' && !shift && !composing && keyCode !== 229
}
export const operationId = (): string => crypto.randomUUID()
/**
 * A session represents exactly ONE host scope and branch. A save in flight may only
 * change this session. Host receipts—not a timeout, unmount or input blur—decide save state.
 * Never put private drafts in localStorage, analytics or ordinary canvas outputs.
 */
export class StageDraftSession {
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  readonly snapshot = (): DraftSnapshot => this.view
  private listeners = new Set<() => void>()
  private view: DraftSnapshot
  private confirmed: DraftRecord
  private pending: LocalEdits = {}
  private uncertain?: WriteIntent
  private writing?: Promise<boolean>
  private timer?: ReturnType<typeof setTimeout>
  constructor(
    record: DraftRecord,
    private readonly save: (input: WriteIntent) => Promise<DraftRecord>
  ) {
    this.confirmed = record
    this.view = { ...record, status: 'saved' }
  }
  private emit(view: DraftSnapshot): void {
    this.view = view
    for (const listener of this.listeners) listener()
  }
  edit(patch: LocalEdits): void {
    if (this.view.archived) return
    this.pending = { ...this.pending, ...patch }
    const blocked = this.view.status === 'conflict' || this.view.status === 'unsaved'
    this.emit({ ...this.view, ...patch, status: blocked ? this.view.status : 'dirty' })
    clearTimeout(this.timer)
    if (!blocked)
      this.timer = setTimeout(() => {
        void this.flush()
      }, 400)
  }
  private async drain(): Promise<boolean> {
    while (this.uncertain || Object.keys(this.pending).length) {
      const intent = this.uncertain ?? {
        branchId: this.confirmed.branchId,
        expectedRevision: this.confirmed.revision,
        operationId: operationId(),
        patch: this.pending
      }
      if (!this.uncertain) this.pending = {}
      this.uncertain = intent
      this.emit({ ...this.view, status: 'saving', problem: undefined })
      try {
        const receipt = await this.save(intent)
        if (
          receipt.branchId !== intent.branchId ||
          receipt.revision !== intent.expectedRevision + 1
        )
          throw Error('存稿回执不匹配，请核对原方向。')
        this.confirmed = receipt
        this.uncertain = undefined
        this.emit({
          ...receipt,
          ...this.pending,
          status: Object.keys(this.pending).length ? 'dirty' : 'saved'
        })
      } catch (error) {
        const code = (error as { code?: string })?.code ?? ''
        this.emit({
          ...this.view,
          status: /CONFLICT|REVISION|STALE/i.test(code) ? 'conflict' : 'unsaved',
          problem: error instanceof Error ? error.message : '存稿失败，请重试。'
        })
        return false
      }
    }
    return true
  }
  flush(): Promise<boolean> {
    clearTimeout(this.timer)
    if (this.writing) return this.writing
    if (this.view.status === 'conflict' || this.view.status === 'unsaved')
      return Promise.resolve(false)
    this.writing = this.drain().finally(() => {
      this.writing = undefined
    })
    return this.writing
  }
  retry(): Promise<boolean> {
    if (this.view.status !== 'unsaved') return this.flush()
    this.emit({ ...this.view, status: 'dirty' })
    return this.flush()
  }
  dispose(): void {
    clearTimeout(this.timer)
    this.listeners.clear()
  }
}
export function useStageWorkspace(session: StageDraftSession): DraftSnapshot {
  return useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot)
}
