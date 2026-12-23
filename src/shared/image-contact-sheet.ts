/** A review copy, not a generator: never write to any input asset. */
export const CONTACT_SHEET = { width: 3840, height: 2160, maxItems: 64 } as const

type SheetRect = { x: number; y: number; width: number; height: number }
type SheetCell = SheetRect & { label: string }

export function contactSheetLayout(count: number): SheetCell[] {
  if (!Number.isInteger(count) || count < 1 || count > CONTACT_SHEET.maxItems)
    throw new Error('看版需要 1 至 64 张图片')
  const cols = Math.ceil(Math.sqrt(count))
  const rows = Math.ceil(count / cols)
  const { width, height } = CONTACT_SHEET
  return Array.from({ length: count }, (_, idx) => {
    const c = idx % cols,
      r = Math.floor(idx / cols)
    const x = Math.floor((c * width) / cols),
      y = Math.floor((r * height) / rows)
    return {
      x,
      y,
      width: Math.floor(((c + 1) * width) / cols) - x,
      height: Math.floor(((r + 1) * height) / rows) - y,
      label: 'S' + String(idx + 1).padStart(2, '0')
    }
  })
}

export function fitContactImage(
  cell: SheetCell,
  w: number,
  h: number
): SheetRect {
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0)
    throw new Error('无法读取图片尺寸')
  const scale = Math.min(cell.width / w, cell.height / h)
  const width = Math.max(1, Math.round(w * scale)),
    height = Math.max(1, Math.round(h * scale))
  return {
    x: cell.x + Math.floor((cell.width - width) / 2),
    y: cell.y + Math.floor((cell.height - height) / 2),
    width,
    height
  }
}
