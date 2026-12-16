import { useEffect, useState } from 'react'
import type { SkillCatalog } from '@shared/skill-catalog'
import { skillCatalogKey } from './skill-catalog-presentation'

export type SkillCatalogRead =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'legacy-host' }
  | { kind: 'ready'; catalog: SkillCatalog; moreError?: 'unavailable' | 'changed' }

interface SkillCatalogReceipt {
  key: string
  receivedOffset: number
  receivedAttempt: number
  result: SkillCatalogRead
}

const PAGE_SIZE = 128
const sourceErrors = (catalog: SkillCatalog): string =>
  catalog.errors
    .map(({ source, errorCode }) => source + ':' + errorCode)
    .sort()
    .join('|')

/** Read the inventory only; never acquire, transfer or refresh node authorization.
 * Project and refresh identity gate every receipt, including dependent pages. */
export function useSkillCatalog(
  projectId: string,
  enabled: boolean,
  revision = 0
): {
  read: SkillCatalogRead
  loadingMore: boolean
  loadMore: () => void
} {
  const key = JSON.stringify([projectId, revision])
  const [entry, setEntry] = useState<SkillCatalogReceipt>()
  const [page, setPage] = useState<{ key: string; offset: number; attempt: number }>()
  const offset = page?.key === key ? page.offset : 0
  const attempt = page?.key === key ? page.attempt : 0

  useEffect(() => {
    if (!enabled || !projectId) return
    let active = true
    const load = async (): Promise<void> => {
      let catalog: SkillCatalog | undefined
      const hasCatalogApi = typeof window.api?.listSkillCatalog === 'function'
      try {
        const reply = hasCatalogApi
          ? await window.api.listSkillCatalog({ projectId, offset, limit: PAGE_SIZE })
          : undefined
        if (reply?.ok) catalog = reply.data
      } catch {
        // Never expose transport error payloads from the local catalog.
      }
      if (!active) return
      setEntry((current) => {
        if (offset === 0)
          return {
            key,
            receivedOffset: 0,
            receivedAttempt: attempt,
            result: catalog
              ? { kind: 'ready', catalog }
              : hasCatalogApi
                ? { kind: 'unavailable' }
                : { kind: 'legacy-host' }
          }
        if (current?.key !== key || current.result.kind !== 'ready') return current
        const before = current.result.catalog
        const settle = (result: SkillCatalogRead): SkillCatalogReceipt => ({
          key,
          receivedOffset: offset,
          receivedAttempt: attempt,
          result
        })
        if (!catalog) return settle({ kind: 'ready', catalog: before, moreError: 'unavailable' })
        const existing = new Set(before.skills.map((item) => skillCatalogKey(item.pin)))
        if (
          catalog.total !== before.total ||
          sourceErrors(catalog) !== sourceErrors(before) ||
          catalog.skills.length === 0 ||
          before.skills.length !== offset ||
          offset + catalog.skills.length > catalog.total ||
          catalog.skills.some((item) => existing.has(skillCatalogKey(item.pin)))
        ) {
          // A later page can invalidate a formerly healthy source. Do not keep
          // showing its old cards/grants while asking for a clean refresh.
          const errors = new Map(before.errors.map((error) => [error.source, error]))
          for (const problem of catalog.errors) errors.set(problem.source, problem)
          return settle({
            kind: 'ready',
            catalog: {
              ...before,
              skills: before.skills.filter((item) => !errors.has(item.pin.source)),
              errors: [...errors.values()]
            },
            moreError: 'changed'
          })
        }
        return settle({
          kind: 'ready',
          catalog: { ...catalog, skills: [...before.skills, ...catalog.skills] }
        })
      })
    }
    void load()
    return () => {
      active = false
    }
  }, [key, projectId, enabled, offset, attempt])

  const current = projectId && entry?.key === key ? entry : undefined
  const read: SkillCatalogRead = current?.result ?? { kind: 'loading' }
  const loadingMore =
    offset !== 0 && (current?.receivedOffset !== offset || current?.receivedAttempt !== attempt)
  const loadMore = (): void => {
    if (!enabled || read.kind !== 'ready' || read.moreError === 'changed') return
    if (read.catalog.skills.length >= read.catalog.total) return
    setPage((previous) => ({
      key,
      offset: read.catalog.skills.length,
      attempt: previous?.key === key ? previous.attempt + 1 : 1
    }))
  }
  return { read, loadingMore, loadMore }
}
