import { normalizeShot } from './helpers'

/** A reusable template must not carry project media, but dropping an optional reference must
 * never silently turn an image edit into text-to-image. Keep only abstract binding slots. */
export function storyboardTemplateText(text: string, bindings: unknown): string {
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) return text
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch {
    return text
  }
  const rows = Array.isArray(root) ? root : (root as { shots?: unknown } | null)?.shots
  if (!Array.isArray(rows)) return text
  const byShot = bindings as Record<string, unknown>
  let changed = false
  const updatedRows = rows.map((raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
    const shot = raw as Record<string, unknown>
    const id = normalizeShot(shot).id.trim()
    if (!Object.hasOwn(byShot, id)) return raw
    const pins = byShot[id]
    if (!Array.isArray(pins) || !pins.length) return raw
    if (
      shot.assetIds !== undefined &&
      (!Array.isArray(shot.assetIds) || !shot.assetIds.every((x) => typeof x === 'string'))
    )
      return raw
    const required = [...((shot.assetIds as string[] | undefined) ?? [])]
    const remaining = new Set(required)
    for (const [index, pin] of pins.entries()) {
      if (pin && typeof pin.assetId === 'string' && remaining.delete(pin.assetId)) continue
      // Reference labels come from the allowed UI choices, never the media ID/path or a free-form name.
      const role = ['角色', '场景', '道具', '风格', '构图'].includes(pin?.role)
        ? pin.role
        : '参考图'
      const base = role + '-' + (index + 1)
      let key = base
      while (required.includes(key)) key += '-'
      required.push(key)
    }
    if (required.length === ((shot.assetIds as string[] | undefined)?.length ?? 0)) return raw
    changed = true
    return { ...shot, id, assetIds: required }
  })
  return changed
    ? JSON.stringify(
        Array.isArray(root) ? updatedRows : { ...(root as object), shots: updatedRows }
      )
    : text
}
