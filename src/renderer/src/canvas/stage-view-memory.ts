import type { StageDraftSession } from './use-stage-workspace'
export type StageTab = 'input' | 'chat' | 'draft'
/** Non-domain viewport state. Entries are weakly owned by the project editor, never exported. */
export class StageViewMemory {
  readonly panes = new Map<string, { tab: StageTab; scroll: number; focus?: string }>()
  private current?: string
  private copy?: StageDraftSession
  get branchId(): string | undefined {
    return this.current
  }
  get unsaved(): StageDraftSession | undefined {
    return this.copy
  }
  select(id?: string): void {
    this.current = id
  }
  recover(session?: StageDraftSession): void {
    this.copy = session
  }
}
const byOwner = new WeakMap<object, Map<string, StageViewMemory>>()
export function readStageMemory(owner: object, key: string): StageViewMemory {
  let table = byOwner.get(owner)
  if (!table) {
    table = new Map()
    byOwner.set(owner, table)
  }
  let state = table.get(key)
  if (!state) {
    state = new StageViewMemory()
    table.set(key, state)
  }
  return state
}
