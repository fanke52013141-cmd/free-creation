/**
 * 图片宫格拆分的可持久化配置与纯计算函数。
 *
 * `scalePercent` 表示每格输出面积相对原格面积的百分比，而不是边长百分比：
 * 例如 90% 面积的线性缩放系数为 sqrt(0.9)。所有分格以各自单元格中心为锚点。
 */
export interface ImageSplitConfig {
  version: 1
  rows: number
  columns: number
  scalePercent: number
  /** Interior separators in source coordinates; omitted means equally spaced. */
  xCuts?: number[]
  yCuts?: number[]
}

export interface ImageSplitTile {
  index: number
  row: number
  column: number
  rect: { x: number; y: number; width: number; height: number }
}

export const MAX_IMAGE_SPLIT_TILES = 64

export const DEFAULT_IMAGE_SPLIT_CONFIG: ImageSplitConfig = {
  version: 1,
  rows: 3,
  columns: 3,
  scalePercent: 100
}

/**
 * 给定行数时列数的真实上限。输入框的 max 必须取这里而不是写死 64：解析会按「行数 ×
 * 列数 ≤ 64」下调列数，写死上限会让界面承诺一个引擎不接受的范围。
 */
export function maxImageSplitColumns(rows: number): number {
  return Math.max(1, Math.floor(MAX_IMAGE_SPLIT_TILES / Math.max(1, Math.round(rows))))
}

function integerInRange(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(MAX_IMAGE_SPLIT_TILES, Math.max(1, Math.round(value)))
    : fallback
}

function percentageInRange(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(100, Math.max(1, Number(value.toFixed(2))))
    : fallback
}

export function gridCuts(count: number, cuts?: readonly number[]): number[] {
  return cuts ? [...cuts] : Array.from({ length: count - 1 }, (_, i) => (i + 1) / count)
}

function validCuts(value: unknown, count: number): value is number[] {
  return Array.isArray(value) && count > 1 && value.length === count - 1 &&
    value.every((v, i, a) => typeof v === 'number' && Number.isFinite(v) &&
      v > (i ? a[i - 1] : 0) && v < 1)
}

/** 收敛外部 JSON；若行列乘积超上限，优先保持行数并下调列数。 */
export function parseImageSplitConfig(text: string): ImageSplitConfig {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>
    const rows = integerInRange(raw.rows, DEFAULT_IMAGE_SPLIT_CONFIG.rows)
    const requestedColumns = integerInRange(raw.columns, DEFAULT_IMAGE_SPLIT_CONFIG.columns)
    const columns = Math.min(requestedColumns, maxImageSplitColumns(rows))
    return {
      version: 1,
      rows,
      columns,
      ...(validCuts(raw.xCuts, columns) ? { xCuts: raw.xCuts } : {}),
      ...(validCuts(raw.yCuts, rows) ? { yCuts: raw.yCuts } : {}),
      scalePercent: percentageInRange(raw.scalePercent, DEFAULT_IMAGE_SPLIT_CONFIG.scalePercent)
    }
  } catch {
    return structuredClone(DEFAULT_IMAGE_SPLIT_CONFIG)
  }
}

export function serializeImageSplitConfig(config: ImageSplitConfig): string {
  return JSON.stringify(parseImageSplitConfig(JSON.stringify(config)))
}

export function imageSplitCount(config: ImageSplitConfig): number {
  const safe = parseImageSplitConfig(JSON.stringify(config))
  return safe.rows * safe.columns
}

/** 产生从左到右、从上到下稳定排序的归一化裁剪区域。 */
export function buildImageSplitTiles(config: ImageSplitConfig): ImageSplitTile[] {
  const safe = parseImageSplitConfig(JSON.stringify(config))
  const xs = [0, ...gridCuts(safe.columns, safe.xCuts), 1]
  const ys = [0, ...gridCuts(safe.rows, safe.yCuts), 1]
  const linearScale = Math.sqrt(safe.scalePercent / 100)
  return Array.from({ length: safe.rows * safe.columns }, (_, index) => {
    const rowIndex = Math.floor(index / safe.columns)
    const columnIndex = index % safe.columns
    const cellWidth = xs[columnIndex + 1] - xs[columnIndex]
    const cellHeight = ys[rowIndex + 1] - ys[rowIndex]
    const width = cellWidth * linearScale
    const height = cellHeight * linearScale
    const offsetX = (cellWidth - width) / 2
    const offsetY = (cellHeight - height) / 2
    return {
      index,
      row: rowIndex + 1,
      column: columnIndex + 1,
      rect: {
        x: xs[columnIndex] + offsetX,
        y: ys[rowIndex] + offsetY,
        width,
        height
      }
    }
  })
}

/** Integer half-open cell boundaries shared by desktop and browser. Unlike independently
 * rounding a normalized origin and size, every boundary belongs to exactly one cell. */
export function buildImageSplitPixelTiles(
  config: ImageSplitConfig,
  width: number,
  height: number
): Array<{ x: number; y: number; width: number; height: number }> {
  const { rows, columns, scalePercent, xCuts, yCuts } = parseImageSplitConfig(JSON.stringify(config))
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < columns ||
    height < rows
  ) {
    throw new Error('拆分行列数超过原图像素尺寸，请减少行数或列数')
  }
  const linear = Math.sqrt(scalePercent / 100)
  function bounds(count: number, pixels: number, cuts?: number[]): number[] {
    // The default path retains exact integer multiplication for historical equal grids.
    const edges = [0, ...(cuts ? cuts.map((v) => Math.floor(v * pixels))
      : Array.from({ length: count - 1 }, (_, i) => Math.floor(((i + 1) * pixels) / count))), pixels]
    if (edges.some((v, i) => i > 0 && v <= edges[i - 1])) {
      throw new Error('分割线间距不足一个原图像素，请拉开分割线')
    }
    return edges
  }
  const xs = bounds(columns, width, xCuts)
  const ys = bounds(rows, height, yCuts)
  function span(index: number, edges: number[]): readonly [number, number] {
    const start = edges[index]
    const end = edges[index + 1]
    const size = Math.max(1, Math.floor((end - start) * linear))
    return [start + Math.floor((end - start - size) / 2), size] as const
  }
  return Array.from({ length: rows * columns }, (_, i) => {
    const [x, widthPx] = span(i % columns, xs)
    const [y, heightPx] = span(Math.floor(i / columns), ys)
    return { x, y, width: widthPx, height: heightPx }
  })
}
