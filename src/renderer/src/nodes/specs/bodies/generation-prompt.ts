import { useState } from 'react'
import type { Editor } from 'tldraw'
import { mergedPrompt, promptBundleText } from '@shared/engine/helpers'
import type { NodeBodyProps } from '../../registry'
import { gatherUpstreamJson, gatherUpstreamText } from '../../../canvas/graph'
import { useComputedValue } from '../../../canvas/use-computed-value'

/**
 * 本地编辑只覆盖正在输入的正文。失焦后重新读取画布，以便撤销、重开和外部更新
 * 能立即反映在输入框中。上游只参与校验，不把合并后的提示词写回本节点。
 */
export function useGenerationPrompt(
  editor: Editor,
  shape: NodeBodyProps['shape']
): {
  draft: string
  setDraft: (value: string) => void
  commitText: (value: string) => void
  combinedPrompt: (value: string) => string
} {
  const [editing, setDraft] = useState<string>()
  const upstream = useComputedValue(
    'generation prompt inputs',
    () =>
      [
        promptBundleText(gatherUpstreamJson(editor, shape.id, 'in-prompt')),
        gatherUpstreamText(editor, shape.id, 'in-text')
      ]
        .filter(Boolean)
        .join('\n'),
    Object.is,
    [editor, shape.id]
  )
  return {
    draft: editing ?? shape.props.text,
    setDraft,
    commitText: (text) => {
      setDraft(undefined)
      if (text !== shape.props.text)
        editor.updateShape({ id: shape.id, type: 'node-card', props: { text } })
    },
    combinedPrompt: (text) => mergedPrompt(text, upstream)
  }
}
