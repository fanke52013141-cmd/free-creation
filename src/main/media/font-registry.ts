// 主进程：字体注册与管理服务（内置免费商用字体 + 用户导入本地 .ttf/.otf/.ttc + 本机系统字体）。
//
// 约束：
// 1. 严禁自动抓取/解密任何第三方软件的私有缓存目录；只读应用内置 resources/fonts、
//    用户主动导入到 userData/fonts 的字体文件，以及操作系统公开字体。
// 2. 导出端（@napi-rs/canvas）与预览端（renderer FontFace）共享同一份物理字体文件，
//    确保字幕排版与烧录像素级一致。
import { app } from 'electron'
import { copyFile, mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'

export type FontSourceKind = 'builtin' | 'custom' | 'system'

export interface AvailableFontEntry {
  /** 字体族名称（Canvas fontFamily / GlobalFonts 注册名）。 */
  family: string
  /** 界面展示名。 */
  label: string
  source: FontSourceKind
  /** 仅 builtin/custom 字体有明确本地文件路径（供 @napi-rs/canvas 与自定义协议加载）。 */
  filePath?: string
  /** 文件名（供 renderer 通过安全的 media-font 通道加载，不暴露绝对路径）。 */
  fileKey?: string
}

const FONT_EXTS = new Set(['.ttf', '.otf', '.ttc', '.woff2'])

/** 内置免费商用中文字体（SIL OFL 1.1）的友好中文展示名与排序。 */
const BUILTIN_FONT_META: Readonly<Record<string, { label: string; order: number }>> = {
  'SmileySans-Oblique.ttf': { label: '得意黑（斜体标题 · 商用）', order: 1 },
  'NotoSansSC-Bold.ttf': { label: '思源黑体 Bold（现代通用 · 商用）', order: 2 },
  'ZCOOLQingKeHuangYou-Regular.ttf': { label: '站酷庆科黄油体（综艺圆润 · 商用）', order: 3 },
  'ZCOOLKuaiLe-Regular.ttf': { label: '站酷快乐体（活力趣味 · 商用）', order: 4 },
  'ZCOOLXiaoWei-Regular.ttf': { label: '站酷小薇体（电影文艺 · 商用）', order: 5 },
  'MaShanZheng-Regular.ttf': { label: '马善政毛笔楷书（国风手写 · 商用）', order: 6 }
}

/** 常见本机中英文字体预设（无需枚举全部 500 个系统字体导致下拉过长）。 */
const COMMON_SYSTEM_FONTS: ReadonlyArray<{ family: string; label: string }> = [
  { family: 'Microsoft YaHei', label: '微软雅黑（系统）' },
  { family: 'SimHei', label: '黑体（系统）' },
  { family: 'SimSun', label: '宋体（系统）' },
  { family: 'KaiTi', label: '楷体（系统）' },
  { family: 'FangSong', label: '仿宋（系统）' },
  { family: 'PingFang SC', label: '苹方（系统）' },
  { family: 'Hiragino Sans GB', label: '冬青黑体（系统）' },
  { family: 'Noto Sans SC', label: '思源黑体（系统）' },
  { family: 'Noto Serif SC', label: '思源宋体（系统）' },
  { family: 'Smiley Sans', label: '得意黑（系统）' },
  { family: 'Arial', label: 'Arial（系统）' },
  { family: 'Impact', label: 'Impact（系统）' }
]

const registeredPaths = new Set<string>()

function builtinFontsDir(): string {
  try {
    const appPath = app.getAppPath()
    if (appPath) return join(appPath, 'resources', 'fonts')
  } catch {
    // 非 Electron 测试环境
  }
  return join(process.cwd(), 'resources', 'fonts')
}

export function customFontsDir(): string {
  try {
    return join(app.getPath('userData'), 'fonts')
  } catch {
    return join(process.cwd(), '.tmp-fonts')
  }
}

function familyNameFromFile(fileName: string): string {
  const stem = basename(fileName, extname(fileName))
  return stem.replace(/[-_]+/g, ' ').trim() || stem
}

async function scanFontDir(dir: string, source: 'builtin' | 'custom'): Promise<AvailableFontEntry[]> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }
  const result: Array<{ entry: AvailableFontEntry; order: number }> = []
  for (const name of entries.sort()) {
    const ext = extname(name).toLowerCase()
    if (!FONT_EXTS.has(ext)) continue
    const filePath = join(dir, name)
    const info = await stat(filePath).catch(() => null)
    if (!info?.isFile() || info.size === 0) continue
    const family = familyNameFromFile(name)
    const builtinMeta = source === 'builtin' ? BUILTIN_FONT_META[name] : undefined
    result.push({
      order: builtinMeta?.order ?? 99,
      entry: {
        family,
        label:
          builtinMeta?.label ?? (source === 'builtin' ? `${family}（内置）` : `${family}（已导入）`),
        source,
        filePath,
        fileKey: `${source}:${name}`
      }
    })
  }
  result.sort((a, b) => a.order - b.order || a.entry.label.localeCompare(b.entry.label, 'zh-CN'))
  return result.map((item) => item.entry)
}

/** 确保 @napi-rs/canvas 已加载系统字体及全部 builtin/custom 字体文件。 */
export async function ensureCanvasFontsRegistered(): Promise<AvailableFontEntry[]> {
  const builtin = await scanFontDir(builtinFontsDir(), 'builtin')
  const custom = await scanFontDir(customFontsDir(), 'custom')
  const allFiles = [...builtin, ...custom]

  try {
    const { GlobalFonts } = await import('@napi-rs/canvas')
    for (const entry of allFiles) {
      if (!entry.filePath || registeredPaths.has(entry.filePath)) continue
      try {
        GlobalFonts.registerFromPath(entry.filePath, entry.family)
        registeredPaths.add(entry.filePath)
      } catch {
        // 单个损坏字体文件不阻断其他字体注册
      }
    }
    const availableSystemFamilies = new Set(
      GlobalFonts.families.map((item) => item.family.toLowerCase())
    )
    const systemEntries: AvailableFontEntry[] = COMMON_SYSTEM_FONTS.filter((item) =>
      availableSystemFamilies.has(item.family.toLowerCase())
    ).map((item) => ({
      family: item.family,
      label: item.label,
      source: 'system'
    }))
    // 去重（优先保留 builtin > custom > system）
    const seen = new Set<string>()
    const merged: AvailableFontEntry[] = []
    for (const item of [...allFiles, ...systemEntries]) {
      const key = item.family.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      merged.push(item)
    }
    return merged
  } catch {
    return [
      ...allFiles,
      ...COMMON_SYSTEM_FONTS.slice(0, 4).map((item) => ({
        family: item.family,
        label: item.label,
        source: 'system' as const
      }))
    ]
  }
}

/** 校验字体文件头（TTF / OTF / TTC / WOFF2），拒绝非字体文件。 */
function isValidFontHeader(buf: Buffer): boolean {
  if (buf.length < 4) return false
  const tag = buf.subarray(0, 4).toString('ascii')
  // OTF ('OTTO'), TTC ('ttcf'), WOFF2 ('wOF2'), Apple TrueType ('true')
  if (tag === 'OTTO' || tag === 'ttcf' || tag === 'wOF2' || tag === 'true') return true
  // TrueType (0x00010000)
  return buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00
}

/**
 * 导入用户选择的本地字体文件到 userData/fonts/ 并立即注册到 GlobalFonts。
 * 供轨道线字体面板「导入本地字体」使用。
 */
export async function importCustomFontFile(sourcePath: string): Promise<AvailableFontEntry> {
  const ext = extname(sourcePath).toLowerCase()
  if (!FONT_EXTS.has(ext)) {
    throw new Error('仅支持导入 .ttf、.otf、.ttc 或 .woff2 字体文件')
  }
  const info = await stat(sourcePath).catch(() => null)
  if (!info?.isFile() || info.size === 0) throw new Error('所选字体文件不存在或为空')
  if (info.size > 60 * 1024 * 1024) throw new Error('单个字体文件不能超过 60MB')

  const head = await readFile(sourcePath).then((buf) => buf.subarray(0, 16))
  if (!isValidFontHeader(head)) {
    throw new Error('文件内容不是有效的字体文件头（TTF/OTF/TTC/WOFF2）')
  }

  const destDir = customFontsDir()
  await mkdir(destDir, { recursive: true })
  const safeName = basename(sourcePath).replace(/[<>:"/\\|?*]+/g, '_')
  const destPath = join(destDir, safeName)
  await copyFile(sourcePath, destPath)

  const family = familyNameFromFile(safeName)
  try {
    const { GlobalFonts } = await import('@napi-rs/canvas')
    GlobalFonts.registerFromPath(destPath, family)
    registeredPaths.add(destPath)
  } catch {
    // 忽略测试环境无原生绑定时的注册异常
  }
  return {
    family,
    label: `${family}（已导入）`,
    source: 'custom',
    filePath: destPath,
    fileKey: `custom:${safeName}`
  }
}

/** 按 fileKey（builtin:xxx / custom:xxx）读取字体二进制（供 renderer FontFace 注册）。 */
export async function readFontBufferByKey(fileKey: string): Promise<Buffer | null> {
  const sep = fileKey.indexOf(':')
  if (sep <= 0) return null
  const scope = fileKey.slice(0, sep)
  const name = basename(fileKey.slice(sep + 1))
  if (!name || !FONT_EXTS.has(extname(name).toLowerCase())) return null
  const dir = scope === 'builtin' ? builtinFontsDir() : scope === 'custom' ? customFontsDir() : null
  if (!dir) return null
  return readFile(join(dir, name)).catch(() => null)
}
