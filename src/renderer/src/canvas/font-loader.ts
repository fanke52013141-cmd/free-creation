// 渲染进程：加载并注册主进程字体清单（builtin / custom 字体经 FontFace 注入 document.fonts），
// 确保轨道线预览 <canvas> 与导出端 @napi-rs/canvas 使用同一份物理字体文件。
import type { FontListItem } from '@shared/contracts'

const loadedFontKeys = new Set<string>()
let cachedList: FontListItem[] | null = null

function base64ToUint8Array(base64: string): Uint8Array {
  const bin = atob(base64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
  return out
}

export async function ensureFontFaceLoaded(item: FontListItem): Promise<void> {
  if (!item.fileKey || loadedFontKeys.has(item.fileKey)) return
  if (typeof FontFace === 'undefined' || typeof document === 'undefined') return
  const res = await window.api?.readFont?.(item.fileKey).catch(() => null)
  if (!res?.ok || !res.data?.base64) return
  try {
    const bytes = base64ToUint8Array(res.data.base64)
    // 注册宽字重范围（100..900），避免 Canvas 以 700 粗体绘制单字重字体时被回退或合成变形。
    const face = new FontFace(item.family, bytes.buffer as ArrayBuffer, { weight: '100 900' })
    await face.load()
    document.fonts.add(face)
    loadedFontKeys.add(item.fileKey)
  } catch {
    // 单个字体加载失败不影响回退系统字体
  }
}

const FALLBACK_SYSTEM_FONTS: FontListItem[] = [
  { family: 'Microsoft YaHei', label: '微软雅黑（系统）', source: 'system' },
  { family: 'SimHei', label: '黑体（系统）', source: 'system' },
  { family: 'SimSun', label: '宋体（系统）', source: 'system' },
  { family: 'KaiTi', label: '楷体（系统）', source: 'system' }
]

/**
 * 获取可用字体清单：立即返回清单供界面渲染字体卡片，
 * 内置/自定义字体文件在后台并行加载到 document.fonts，完成后触发 onFontsReady 刷新画布。
 */
export async function listAvailableFonts(
  forceRefresh = false,
  onFontsReady?: () => void
): Promise<FontListItem[]> {
  if (cachedList && !forceRefresh) {
    if (onFontsReady) {
      const pending = cachedList.filter((item) => item.fileKey && !loadedFontKeys.has(item.fileKey))
      if (pending.length > 0) {
        void Promise.all(pending.map((item) => ensureFontFaceLoaded(item))).then(() => onFontsReady())
      }
    }
    return cachedList
  }
  const res = await window.api?.listFonts?.().catch(() => null)
  if (!res?.ok || !Array.isArray(res.data) || res.data.length === 0) {
    return cachedList ?? FALLBACK_SYSTEM_FONTS
  }
  cachedList = res.data
  const needLoad = res.data.filter((item) => item.fileKey && !loadedFontKeys.has(item.fileKey))
  if (needLoad.length > 0) {
    void Promise.all(needLoad.map((item) => ensureFontFaceLoaded(item))).then(() => {
      onFontsReady?.()
    })
  }
  return res.data
}

export async function importLocalFont(): Promise<FontListItem | null> {
  const res = await window.api?.importFont?.().catch(() => null)
  if (!res?.ok || !res.data) return null
  await ensureFontFaceLoaded(res.data)
  cachedList = null
  return res.data
}
