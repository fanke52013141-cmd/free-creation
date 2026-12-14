import { toast } from '../../../stores/toast'

/** 只向用户报告复制状态，不将 JSON 正文或字段路径写入日志。 */
export async function copyNodeValue(text: string, success: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    toast(success)
  } catch {
    toast('复制失败，请检查剪贴板权限后重试')
  }
}
