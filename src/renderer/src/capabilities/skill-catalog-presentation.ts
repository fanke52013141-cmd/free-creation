import type { SkillCatalogEntry, SkillCatalogPin } from '@shared/skill-catalog'

export const SKILL_SOURCE_LABELS = {
  flow: 'Flow 技能',
  pi: 'Pi 项目技能'
} as const

export function skillCatalogKey(pin: SkillCatalogPin): string {
  return JSON.stringify([pin.source, pin.id, pin.version, pin.contentHash])
}

export function skillCatalogSourceConflicts(
  entries: readonly SkillCatalogEntry[]
): ReadonlySet<string> {
  const tags = new Map<string, Set<SkillCatalogPin['source']>>()
  const normalized = (value: string): string => value.normalize('NFKC').trim().toLowerCase()
  const identities = (row: SkillCatalogEntry): string[] => [
    'name:' + normalized(row.name),
    'id:' + row.pin.id
  ]
  for (const row of entries) {
    for (const id of identities(row)) {
      const owners = tags.get(id) ?? new Set()
      owners.add(row.pin.source)
      tags.set(id, owners)
    }
  }
  return new Set(
    entries
      .filter((row) => identities(row).some((id) => (tags.get(id)?.size ?? 0) > 1))
      .map((row) => skillCatalogKey(row.pin))
  )
}
