import type { ProjectMeta } from './types'

export function projectDirectory<
  T extends Pick<ProjectMeta, 'id' | 'name' | 'createdAt' | 'updatedAt' | 'lastOperatedAt'>
>(projects: readonly T[], query: string, oldestOperationFirst = false): T[] {
  const needle = query.trim().normalize('NFKC').toLowerCase()
  const matches = projects.filter((project) =>
    project.name.normalize('NFKC').toLowerCase().includes(needle)
  )
  if (oldestOperationFirst) {
    matches.sort(
      (a, b) =>
        (a.lastOperatedAt ?? a.updatedAt) - (b.lastOperatedAt ?? b.updatedAt) ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id)
    )
  }
  return matches
}
