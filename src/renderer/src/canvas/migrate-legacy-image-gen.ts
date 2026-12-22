import type { Editor } from 'tldraw'

/** 把兼具「资产 + 生成」旧职责的 image 节点拆分：仅识别明确的旧生成配置；未填图也是合法的资产输入槽。 */
export function migrateLegacyImageGenNodes(editor: Editor): number {
  const updates = editor
    .getCurrentPageShapes()
    .filter((shape): shape is typeof shape & { type: 'node-card' } => shape.type === 'node-card')
    .flatMap((shape) => {
      if (shape.props.nodeType !== 'image') return []
      let hasPromptConfig = false
      try {
        const value = JSON.parse(shape.props.text) as { prompt?: unknown }
        hasPromptConfig = typeof value.prompt === 'string'
      } catch {
        // 空或普通资产文字不代表生图配置。
      }
      if (!hasPromptConfig) return []
      return [
        {
          id: shape.id,
          type: 'node-card' as const,
          props: {
            nodeType: 'image-gen',
            title: shape.props.title === '图片' ? '生图' : shape.props.title
          }
        }
      ]
    })
  if (updates.length > 0) editor.updateShapes(updates)
  return updates.length
}
