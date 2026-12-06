// 对话内容的复制反馈：成功与失败统一走顶部轻提示，工作台与悬浮窗共用。
import { toast } from '../stores/toast'

export function copyText(content: string): void {
  void navigator.clipboard
    .writeText(content)
    .then(() => toast('已复制到剪贴板'))
    .catch(() => toast('复制失败，请检查系统剪贴板权限'))
}
