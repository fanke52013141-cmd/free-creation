// 外部修改重载的三方合并（Canvas Studio 本地数据安全）。
//
// 竞态背景：渲染进程的自动保存有 800ms 防抖。外部写入（Agent/CLI/MCP）触发
// external-change 重载时，最近 800ms 内创建的节点/连线尚未落盘——直接加载磁盘
// 快照会把这些新增工作流元素整个吞掉（2026-09-06 桌面审查实锤）。
//
// With a common baseline only local differences are reapplied. Independent
// deletions are preserved. True conflicts keep the disk version and require a
// durable checkpoint of the current local document before the caller applies it.
import { stableInputJson } from '@shared/engine/input-fingerprint'

// camera/selection 等 session 记录不在 document 快照内，由调用方在重载后自行恢复。
export interface StoreSnapshotLike {
  store: Record<string, unknown>
}

export function isDocumentRecordKey(key: string): boolean {
  return key.startsWith('shape:') || key.startsWith('binding:') || key.startsWith('asset:')
}

/**
 * 把本地 document 快照中「磁盘上没有」的记录并入磁盘快照，返回合并结果。
 * 两个入参都不会被修改；任一快照缺 store 字段时原样返回磁盘快照。
 */
export function mergeUnsavedLocalRecords(
  diskSnapshot: StoreSnapshotLike,
  localSnapshot: StoreSnapshotLike,
  baseline?: StoreSnapshotLike,
  summary?: { changed: number; conflicts: number }
): StoreSnapshotLike {
  const diskStore = diskSnapshot.store
  const localStore = localSnapshot.store
  if (!diskStore || !localStore) return diskSnapshot

  const merged: Record<string, unknown> = { ...diskStore }
  const base = baseline?.store
  const same = (a: unknown, b: unknown): boolean => a === b || stableInputJson(a) === stableInputJson(b)
  for (const key of new Set([...Object.keys(localStore), ...Object.keys(base ?? {})])) {
    if (!isDocumentRecordKey(key)) continue
    const value = localStore[key]
    if (!base) {
      if (key in merged) continue // Legacy initial recovery: only restore new records.
    } else {
      if (same(value, base[key]) || same(value, diskStore[key])) continue
      if (!same(diskStore[key], base[key])) {
        if (summary) summary.conflicts++
        continue
      }
    }
    if (value === undefined) delete merged[key]
    else merged[key] = value
    if (summary) summary.changed++
  }
  return { ...diskSnapshot, store: merged }
}

/** 统计本地快照中会被补回的 document 记录数（供 toast 提示与测试）。 */
export function countRestorableRecords(
  diskSnapshot: StoreSnapshotLike,
  localSnapshot: StoreSnapshotLike
): number {
  const diskStore = diskSnapshot.store
  const localStore = localSnapshot.store
  if (!diskStore || !localStore) return 0
  return Object.keys(localStore).filter((key) => isDocumentRecordKey(key) && !(key in diskStore))
    .length
}
