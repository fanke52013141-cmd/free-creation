import { LITE_EDITION, isEditionNodeTypeAllowed } from '@shared/edition'
import { componentSlotId, legacyCategory, type LibraryCategory } from '@shared/library/blueprint'
import type { LibraryResourceDetail } from '@shared/library/types'

/** Optional unsupported slots need not hide an otherwise useful category. */
export function categoryAvailableForNewResource(category: LibraryCategory): boolean {
  if (!LITE_EDITION) return true
  const slots = category.blueprint.slots
  return slots.some((slot) => isEditionNodeTypeAllowed(slot.nodeType)) &&
    !slots.some((slot) => slot.required && !isEditionNodeTypeAllowed(slot.nodeType))
}

/** Match materialization's stored category and component map; a card summary is insufficient. */
export function cannotReuseResourceInEdition(detail: LibraryResourceDetail): boolean {
  if (!LITE_EDITION) return false
  const category = detail.category ?? legacyCategory(detail.formPreset, detail.components)
  const slots = new Map(category.blueprint.slots.map((slot) => [slot.id, slot.nodeType]))
  return detail.components.some((component, index) => {
    const id = category.id.startsWith('legacy-') ? 'legacy-' + index : componentSlotId(component)
    const type = id ? slots.get(id) : undefined
    return !type || !isEditionNodeTypeAllowed(type)
  })
}
