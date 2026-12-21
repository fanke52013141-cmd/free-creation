import { z } from 'zod'
import { nodeId } from './ops/common'

export const MAX_CANVAS_SELECTION = 256
export const canvasSelectionReceipt = z
  .object({
    items: z
      .array(z.object({ kind: z.enum(['node', 'group', 'backdrop']), id: nodeId }).strict())
      .max(MAX_CANVAS_SELECTION),
    ignoredCount: z.number().int().min(0).max(MAX_CANVAS_SELECTION)
  })
  .strict()

type SelectionReceipt = z.infer<typeof canvasSelectionReceipt>

/** Read direct selection only. Never resolve children, copy shape props, or enumerate the entire page. */
export function readCanvasSelection<Id extends string>(
  ids: readonly Id[],
  getShape: (id: Id) => { type: string } | undefined
): SelectionReceipt | null {
  if (ids.length > MAX_CANVAS_SELECTION) return null
  const items: SelectionReceipt['items'] = []
  for (const id of ids) {
    const type = getShape(id)?.type
    const kind =
      type === 'node-card' ? 'node' : type === 'group' || type === 'backdrop' ? type : null
    if (kind && nodeId.safeParse(id).success) items.push({ kind, id })
  }
  return { items, ignoredCount: ids.length - items.length }
}
