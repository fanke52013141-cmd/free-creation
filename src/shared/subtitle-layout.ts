// 字幕样式、自动断行排版与跨端绘制（浏览器 Canvas / 主进程 @napi-rs/canvas 共用唯一真值）。
//
// 硬约束：
// 1. 纯 TypeScript，不依赖 DOM 或 Node；文本宽度通过注入 measureText 计算。
// 2. 所有尺寸（fontSize / strokeWidth / bgRadius / padding）均以 1080p 高度为基准，
//    渲染时按 height / 1080 等比缩放，确保横屏 16:9 / 竖屏 9:16 视觉比例一致。
// 3. 预览与导出调用同一份 layoutSubtitleBlock + drawSubtitleBlock，保证像素级所见即所得。

export interface TimelineSubtitleStyle {
  /** 字体族名称（内置免费商用字体 / 系统字体 / 导入的本地字体）。 */
  fontFamily: string
  /** 1080p 高度基准字号（px，范围 16–160）。 */
  fontSize: number
  fontWeight: 'normal' | 'bold'
  /** 主字色（HEX）。 */
  color: string
  /** 描边色（HEX）。 */
  strokeColor: string
  /** 1080p 基准描边宽度（px，0 表示无描边）。 */
  strokeWidth: number
  /** 是否开启半透明底框。 */
  bgEnabled: boolean
  bgColor: string
  /** 底框不透明度 0..1。 */
  bgOpacity: number
  /** 1080p 基准底框圆角（px）。 */
  bgRadius: number
  /** 归一化水平中心位置（0 左侧 .. 1 右侧，默认 0.5 水平居中）。 */
  positionX?: number
  /** 归一化垂直中心位置（0 顶部 .. 1 底部，默认 0.86 底部安全区）。 */
  positionY: number
  /** 最大单行宽度占画布宽度比例（0.4..0.95，默认 0.86）。 */
  maxWidthRatio: number
  /** 行高倍数（1.0..2.0，默认 1.28）。 */
  lineHeight: number
  align: 'left' | 'center' | 'right'
}

export const DEFAULT_SUBTITLE_STYLE: TimelineSubtitleStyle = {
  fontFamily: 'NotoSansSC Bold, Microsoft YaHei, PingFang SC, sans-serif',
  fontSize: 48,
  fontWeight: 'bold',
  color: '#FFFFFF',
  strokeColor: '#000000',
  strokeWidth: 4,
  bgEnabled: false,
  bgColor: '#000000',
  bgOpacity: 0.58,
  bgRadius: 10,
  positionX: 0.5,
  positionY: 0.86,
  maxWidthRatio: 0.86,
  lineHeight: 1.28,
  align: 'center'
}

export interface SubtitleStylePreset {
  id: string
  label: string
  patch: Partial<TimelineSubtitleStyle>
}

export const SUBTITLE_STYLE_PRESETS: readonly SubtitleStylePreset[] = [
  {
    id: 'classic-white',
    label: '经典白字黑边',
    patch: {
      color: '#FFFFFF',
      strokeColor: '#000000',
      strokeWidth: 4,
      bgEnabled: false,
      fontWeight: 'bold'
    }
  },
  {
    id: 'cinema-yellow',
    label: '电影黄字黑边',
    patch: {
      color: '#FFE066',
      strokeColor: '#000000',
      strokeWidth: 4,
      bgEnabled: false,
      fontWeight: 'bold'
    }
  },
  {
    id: 'dark-pill',
    label: '黑底圆角白字',
    patch: {
      color: '#FFFFFF',
      strokeColor: '#000000',
      strokeWidth: 0,
      bgEnabled: true,
      bgColor: '#000000',
      bgOpacity: 0.68,
      bgRadius: 12,
      fontWeight: 'bold'
    }
  },
  {
    id: 'light-pill',
    label: '浅底黑字胶囊',
    patch: {
      color: '#111827',
      strokeColor: '#FFFFFF',
      strokeWidth: 0,
      bgEnabled: true,
      bgColor: '#FFFFFF',
      bgOpacity: 0.88,
      bgRadius: 14,
      fontWeight: 'bold'
    }
  }
] as const

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value))

const isHexColor = (value: unknown): value is string =>
  typeof value === 'string' && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(value.trim())

/** 归一化任意外部输入为合法 TimelineSubtitleStyle。 */
export function normalizeSubtitleStyle(
  raw: unknown,
  base: TimelineSubtitleStyle = DEFAULT_SUBTITLE_STYLE
): TimelineSubtitleStyle {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...base }
  const input = raw as Record<string, unknown>
  const num = (key: string, fallback: number, min: number, max: number): number => {
    const v = input[key]
    return typeof v === 'number' && Number.isFinite(v) ? clamp(v, min, max) : fallback
  }
  const fontFamily =
    typeof input.fontFamily === 'string' && input.fontFamily.trim()
      ? input.fontFamily.trim().slice(0, 160)
      : base.fontFamily
  const fontWeight =
    input.fontWeight === 'normal' || input.fontWeight === 'bold'
      ? input.fontWeight
      : base.fontWeight
  const align =
    input.align === 'left' || input.align === 'center' || input.align === 'right'
      ? input.align
      : base.align
  return {
    fontFamily,
    fontSize: Math.round(num('fontSize', base.fontSize, 16, 160)),
    fontWeight,
    color: isHexColor(input.color) ? input.color.trim() : base.color,
    strokeColor: isHexColor(input.strokeColor) ? input.strokeColor.trim() : base.strokeColor,
    strokeWidth: Number(num('strokeWidth', base.strokeWidth, 0, 24).toFixed(1)),
    bgEnabled: typeof input.bgEnabled === 'boolean' ? input.bgEnabled : base.bgEnabled,
    bgColor: isHexColor(input.bgColor) ? input.bgColor.trim() : base.bgColor,
    bgOpacity: Number(num('bgOpacity', base.bgOpacity, 0, 1).toFixed(2)),
    bgRadius: Math.round(num('bgRadius', base.bgRadius, 0, 48)),
    positionX: Number(num('positionX', base.positionX ?? 0.5, 0.02, 0.98).toFixed(4)),
    positionY: Number(num('positionY', base.positionY, 0.02, 0.98).toFixed(4)),
    maxWidthRatio: Number(num('maxWidthRatio', base.maxWidthRatio, 0.25, 0.96).toFixed(4)),
    lineHeight: Number(num('lineHeight', base.lineHeight, 1.0, 2.0).toFixed(2)),
    align
  }
}

/** 行首禁则标点（不能出现在一行的开头）。 */
const NO_LINE_START = new Set([
  '，', '。', '！', '？', '、', '；', '：', '）', '》', '」', '』', '】', '”', '’', '…', '—',
  ',', '.', '!', '?', ';', ':', ')', ']', '}'
])

/** 行尾禁则标点（不能孤立留在行尾）。 */
const NO_LINE_END = new Set(['（', '《', '「', '『', '【', '“', '‘', '(', '[', '{'])

/**
 * 把一段文本切分为不可拆分的排版原子（中文逐字，英文/数字保持完整单词，保留必要空格）。
 */
function tokenizeForWrap(paragraph: string): string[] {
  const tokens: string[] = []
  let i = 0
  while (i < paragraph.length) {
    const ch = paragraph[i]
    // 连续空白折叠为单个空格
    if (/\s/.test(ch)) {
      while (i < paragraph.length && /\s/.test(paragraph[i])) i += 1
      if (tokens.length > 0) tokens.push(' ')
      continue
    }
    // 英文/数字/连字符/撇号保持完整单词
    if (/[A-Za-z0-9]/.test(ch)) {
      let end = i + 1
      while (end < paragraph.length && /[A-Za-z0-9''\-_.]/.test(paragraph[end])) end += 1
      tokens.push(paragraph.slice(i, end))
      i = end
      continue
    }
    tokens.push(ch)
    i += 1
  }
  while (tokens.length > 0 && tokens[tokens.length - 1] === ' ') tokens.pop()
  return tokens
}

/** 贪心折行（遵守避头尾标点）。 */
function greedyWrap(
  tokens: string[],
  maxWidth: number,
  measure: (text: string) => number
): string[] {
  const lines: string[] = []
  let current = ''
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!current && token === ' ') continue
    const candidate = current + token
    if (!current || measure(candidate) <= maxWidth) {
      current = candidate
      continue
    }
    // 避行首标点：如果当前 token 是行首禁则标点，尽量附在上一行末尾
    if (NO_LINE_START.has(token) && current.length > 0) {
      lines.push(current.trimEnd() + token)
      current = ''
      continue
    }
    // 避行尾标点：如果上一行末尾是左引号/左括号，把它带到下一行
    const lastChar = current[current.length - 1]
    if (lastChar && NO_LINE_END.has(lastChar) && current.length > 1) {
      lines.push(current.slice(0, -1).trimEnd())
      current = lastChar + (token === ' ' ? '' : token)
      continue
    }
    lines.push(current.trimEnd())
    current = token === ' ' ? '' : token
  }
  if (current.trim()) lines.push(current.trimEnd())
  return lines
}

/**
 * 中英文自动断行 + 平衡折行：
 * 若贪心折行得到 N >= 2 行且末行明显过短（< 理想均宽的 45%），
 * 以收窄后的目标宽重排，避免「第一行 18 字、第二行孤零零 1 个字」。
 */
export function wrapSubtitleText(
  text: string,
  maxWidth: number,
  measure: (text: string) => number
): string[] {
  const safeMax = Math.max(40, maxWidth)
  const paragraphs = text.replace(/\r\n/g, '\n').split('\n')
  const result: string[] = []
  for (const para of paragraphs) {
    const trimmed = para.trim()
    if (!trimmed) continue
    const tokens = tokenizeForWrap(trimmed)
    const greedy = greedyWrap(tokens, safeMax, measure)
    if (greedy.length < 2) {
      result.push(...greedy)
      continue
    }
    const totalWidth = measure(trimmed)
    const targetLines = greedy.length
    const idealWidth = Math.min(safeMax, (totalWidth / targetLines) * 1.12)
    const lastWidth = measure(greedy[greedy.length - 1])
    if (lastWidth < idealWidth * 0.45 && idealWidth < safeMax * 0.92) {
      const balanced = greedyWrap(tokens, idealWidth, measure)
      if (balanced.length === targetLines) {
        result.push(...balanced)
        continue
      }
    }
    result.push(...greedy)
  }
  return result
}

export interface SubtitleLayoutLine {
  text: string
  width: number
  x: number
  y: number
}

export interface SubtitleLayoutResult {
  fontCss: string
  fontSizePx: number
  strokeWidthPx: number
  lineHeightPx: number
  lines: SubtitleLayoutLine[]
  box: { x: number; y: number; width: number; height: number; radius: number }
}

/**
 * 构造 CSS / Canvas 2D 字体声明串（预览与 @napi-rs/canvas 共用）。
 */
const GENERIC_FONT_FAMILIES = new Set([
  'sans-serif',
  'serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace'
])

/** 为包含空格或特殊字符的字体族自动加双引号，确保 Canvas 2D / @napi-rs/canvas 准确命中。 */
function formatFontFamilyList(raw: string): string {
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      if ((part.startsWith('"') && part.endsWith('"')) || (part.startsWith("'") && part.endsWith("'"))) {
        return part
      }
      if (GENERIC_FONT_FAMILIES.has(part.toLowerCase())) return part
      return /[\s()]/.test(part) ? `"${part.replace(/"/g, '\\"')}"` : part
    })
    .join(', ')
}

/**
 * 拼装 Canvas 2D `ctx.font` 字符串。
 */
export function subtitleFontCss(style: TimelineSubtitleStyle, fontSizePx: number): string {
  const weight = style.fontWeight === 'bold' ? '700' : '400'
  return `${weight} ${Math.max(8, Math.round(fontSizePx))}px ${formatFontFamilyList(style.fontFamily)}`
}

/**
 * 计算单条字幕在目标画布上的精确排版几何（预览与导出唯一真值）。
 */
export function layoutSubtitleBlock(
  text: string,
  style: TimelineSubtitleStyle,
  canvasWidth: number,
  canvasHeight: number,
  measureText: (text: string, fontCss: string) => number
): SubtitleLayoutResult | null {
  const cleaned = text.trim()
  if (!cleaned || canvasWidth <= 0 || canvasHeight <= 0) return null

  const scale = canvasHeight / 1080
  const fontSizePx = Math.max(12, style.fontSize * scale)
  const strokeWidthPx = Math.max(0, style.strokeWidth * scale)
  const lineHeightPx = fontSizePx * style.lineHeight
  const fontCss = subtitleFontCss(style, fontSizePx)
  const maxWidth = canvasWidth * style.maxWidthRatio
  const measure = (s: string): number => measureText(s, fontCss)

  const wrapped = wrapSubtitleText(cleaned, maxWidth, measure)
  if (wrapped.length === 0) return null

  const lineWidths = wrapped.map((line) => measure(line))
  const maxLineWidth = Math.max(...lineWidths, 1)
  const padX = Math.round(fontSizePx * 0.42)
  const padY = Math.round(fontSizePx * 0.24)
  const blockHeight = wrapped.length * lineHeightPx
  const boxWidth = Math.min(canvasWidth * 0.96, maxLineWidth + padX * 2)
  const boxHeight = blockHeight + padY * 2

  const marginX = (canvasWidth - maxWidth) / 2
  const posX =
    typeof style.positionX === 'number' && Number.isFinite(style.positionX)
      ? clamp(style.positionX, 0.02, 0.98)
      : 0.5
  const centerX = canvasWidth * posX
  let boxX: number
  if (style.align === 'left') {
    boxX = clamp(marginX - padX + (centerX - canvasWidth / 2), 8, Math.max(8, canvasWidth - boxWidth - 8))
  } else if (style.align === 'right') {
    boxX = clamp(
      canvasWidth - marginX - maxLineWidth - padX + (centerX - canvasWidth / 2),
      8,
      Math.max(8, canvasWidth - boxWidth - 8)
    )
  } else {
    boxX = clamp(centerX - boxWidth / 2, 8, Math.max(8, canvasWidth - boxWidth - 8))
  }

  // 以 positionY 为垂直中心，夹紧在画布安全范围内
  const centerY = canvasHeight * style.positionY
  const boxY = clamp(centerY - boxHeight / 2, 8, Math.max(8, canvasHeight - boxHeight - 8))

  const lines: SubtitleLayoutLine[] = wrapped.map((line, index) => {
    const width = lineWidths[index]
    let x: number
    if (style.align === 'left') {
      x = boxX + padX
    } else if (style.align === 'right') {
      x = boxX + boxWidth - padX - width
    } else {
      x = boxX + (boxWidth - width) / 2
    }
    const y = boxY + padY + index * lineHeightPx + lineHeightPx / 2
    return { text: line, width, x, y }
  })

  return {
    fontCss,
    fontSizePx,
    strokeWidthPx,
    lineHeightPx,
    lines,
    box: {
      x: Math.round(boxX),
      y: Math.round(boxY),
      width: Math.round(boxWidth),
      height: Math.round(boxHeight),
      radius: Math.round(style.bgRadius * scale)
    }
  }
}

/** 最小 2D Canvas 绘图上下文子集（同时兼容浏览器 CanvasRenderingContext2D 与 @napi-rs/canvas）。 */
export interface SubtitleCanvas2D {
  font: string
  fillStyle: string
  strokeStyle: string
  lineWidth: number
  lineJoin: string
  textAlign: string
  textBaseline: string
  globalAlpha: number
  measureText(text: string): { width: number }
  beginPath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void
  closePath(): void
  fill(): void
  fillText(text: string, x: number, y: number): void
  strokeText(text: string, x: number, y: number): void
  save(): void
  restore(): void
}

function fillRoundedRect(
  ctx: SubtitleCanvas2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.lineTo(x + w - radius, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius)
  ctx.lineTo(x + w, y + h - radius)
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h)
  ctx.lineTo(x + radius, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius)
  ctx.lineTo(x, y + radius)
  ctx.quadraticCurveTo(x, y, x + radius, y)
  ctx.closePath()
  ctx.fill()
}

/**
 * 将单条字幕绘制到任意 2D Canvas 上（预览与主进程导出共用）。
 */
export function drawSubtitleOnCanvas(
  ctx: SubtitleCanvas2D,
  text: string,
  style: TimelineSubtitleStyle,
  canvasWidth: number,
  canvasHeight: number
): SubtitleLayoutResult | null {
  const layout = layoutSubtitleBlock(text, style, canvasWidth, canvasHeight, (s, fontCss) => {
    ctx.font = fontCss
    return ctx.measureText(s).width
  })
  if (!layout) return null

  ctx.save()
  if (style.bgEnabled && style.bgOpacity > 0) {
    ctx.globalAlpha = style.bgOpacity
    ctx.fillStyle = style.bgColor
    fillRoundedRect(
      ctx,
      layout.box.x,
      layout.box.y,
      layout.box.width,
      layout.box.height,
      layout.box.radius
    )
    ctx.globalAlpha = 1
  }

  ctx.font = layout.fontCss
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'

  for (const line of layout.lines) {
    if (layout.strokeWidthPx > 0) {
      ctx.strokeStyle = style.strokeColor
      ctx.lineWidth = layout.strokeWidthPx * 2
      ctx.strokeText(line.text, line.x, line.y)
    }
    ctx.fillStyle = style.color
    ctx.fillText(line.text, line.x, line.y)
  }
  ctx.restore()
  return layout
}

export interface TimedSubtitleItem {
  startMs: number
  endMs: number
  text: string
  style: TimelineSubtitleStyle
}

export interface SubtitleTimeSlice {
  startMs: number
  endMs: number
  items: TimedSubtitleItem[]
}

/**
 * 把任意（可能重叠的）字幕区间切成严格单调、无重叠、无缝覆盖 [0, totalDurationMs] 的时间片。
 * 供主进程 FFmpeg concat demuxer 单流叠加烧录使用：每个非空片对应 1 张透明 PNG，空片复用 blank.png。
 */
export function sliceSubtitleIntervals(
  items: readonly TimedSubtitleItem[],
  totalDurationMs: number
): SubtitleTimeSlice[] {
  const total = Math.max(0, Math.round(totalDurationMs))
  if (total === 0) return []

  const valid = items
    .map((item) => ({
      ...item,
      startMs: clamp(Math.round(item.startMs), 0, total),
      endMs: clamp(Math.round(item.endMs), 0, total),
      text: item.text.trim()
    }))
    .filter((item) => item.text.length > 0 && item.endMs > item.startMs)

  if (valid.length === 0) return []

  const points = new Set<number>([0, total])
  for (const item of valid) {
    points.add(item.startMs)
    points.add(item.endMs)
  }
  const sorted = [...points].sort((a, b) => a - b)
  const slices: SubtitleTimeSlice[] = []
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const startMs = sorted[i]
    const endMs = sorted[i + 1]
    if (endMs <= startMs) continue
    const active = valid.filter((item) => item.startMs <= startMs && item.endMs >= endMs)
    slices.push({ startMs, endMs, items: active })
  }
  return slices
}
