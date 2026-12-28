// 将资源加入画布。2026-11-21 弹窗统一：library-form 壳退役，换 ModalShell M 档；
// 内容字段沿用无作用域的 library-form-field 样式。
import { useEffect, useState } from 'react'
import { useResourceInsertRequest, type InsertRequest } from './insertRequestStore'
import type { Editor } from 'tldraw'
import type { LibraryResourceDetail } from '@shared/library/types'
import { insertResource } from './insertResource'
import { recipeVariableLabel, recipeVariablePlaceholder } from './recipe-metadata'
import { missingRecipeVariables, resourceReusePreview } from './reusePreview'
import { useConfirmStore } from '../stores/confirm'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'

export function ResourceInsertRequest({
  editor,
  projectId
}: {
  editor: Editor
  projectId: string
}): React.JSX.Element | null {
  const request = useResourceInsertRequest((state) => state.request)
  if (!request || request.projectId !== projectId) return null
  return <InsertDialog key={JSON.stringify([request.resourceId, request.revisionId])} request={request} editor={editor} />
}

function InsertDialog({ request, editor }: { request: InsertRequest; editor: Editor }): React.JSX.Element {
  const { projectId } = request
  const clear = (): void => {
    const store = useResourceInsertRequest.getState()
    if (store.request === request) store.set(null)
  }
  const [detail, setDetail] = useState<LibraryResourceDetail | null>(null)
  const [values, setValues] = useState<Record<string, Record<string, string>>>({})
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let cancelled = false
    void window.api
      .getLibraryResource({ resourceId: request.resourceId, revisionId: request.revisionId })
      .then((result) => {
        if (cancelled) return
        if (result.ok && result.data?.id === request.resourceId && result.data.selectedRevisionId === request.revisionId) setDetail(result.data)
        else setError(result.ok ? '资源版本已不存在' : result.error.message)
      })
      .catch((cause) => {
        if (!cancelled) setError(String(cause))
      })
    return () => {
      cancelled = true
    }
  }, [request])
  const current = detail
  let missingLabels: string[] = []
  let preview: string[] = []
  let invalid = ''
  if (current) {
    missingLabels = [...new Set(
      missingRecipeVariables(current, request.componentIds, values).map((item) => {
        const component = current.components.find((c) => c.id === item.componentId)
        return recipeVariableLabel(component?.metadata ?? {}, item.name)
      })
    )]
    try {
      // 节点名称与数量只取决于槽位映射而非变量取值：未填变量时以占位文本推演预览，
      // 让用户立即看到将生成的节点，而不必面对空列表与红色报错。
      const previewValues: Record<string, Record<string, string>> = {}
      for (const item of missingRecipeVariables(current, request.componentIds, {})) {
        previewValues[item.componentId] = { ...previewValues[item.componentId], [item.name]: '预览' }
      }
      preview = resourceReusePreview(current, request.componentIds, previewValues).nodes.map((node) => node.title)
    } catch (cause) {
      invalid = cause instanceof Error ? cause.message : String(cause)
    }
  }
  const insert = async (): Promise<void> => {
    if (!current || busy) return
    setBusy(true)
    setError('')
    try {
      const preview = resourceReusePreview(current, request.componentIds, values)
      const files = await window.api.previewLibraryFiles({
        resourceId: current.id,
        revisionId: current.selectedRevisionId,
        componentIds: request.componentIds
      })
      if (!files.ok || files.data.missingComponentIds.length)
        throw new Error('资源的部分文件缺失或检查未通过，还没有创建节点')
      if (
        !(await useConfirmStore.getState().confirm({
          title: '确认加入画布？',
          message: `将创建 ${preview.nodes.length} 个节点、复制 ${preview.fileCount} 个文件；不会自动连线，也不会自动开始生成。`,
          confirmText: '确认加入'
        }))
      )
        return
      if (useResourceInsertRequest.getState().request !== request || editor.isDisposed ||
        (request.pageId && editor.getCurrentPageId() !== request.pageId))
        throw new Error('画布已切换，请重新选择目标画布')
      await insertResource(editor, projectId, current, request.componentIds, values, request.dropScreen)
      clear()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <ModalShell
      size="m"
      title={`将「${current?.selectedTitle ?? '资源'}」加入画布`}
      ariaLabel="加入资源节点"
      onClose={() => !busy && clear()}
      closeOnEscape={!busy}
      closeOnOverlay={!busy}
      footer={
        <>
          <button type="button" className={modalBtn('secondary')} disabled={busy} onClick={clear}>
            取消
          </button>
          <button
            type="button"
            className={modalBtn('primary')}
            disabled={busy || !current || missingLabels.length > 0 || Boolean(invalid)}
            onClick={() => void insert()}
          >
            {busy ? '加入中…' : '加入画布'}
          </button>
        </>
      }
    >
      {!current && !error && <p>读取所选资源版本…</p>}
      {current?.components
        .filter(
          (component) =>
            request.componentIds.includes(component.id) && component.valueType === 'recipe'
        )
        .map((component) => (
          <div key={component.id}>
            <strong>{component.role}</strong>
            {[...new Set(
              component.valueType === 'recipe'
                ? [...(component.text ?? '').matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_-]{0,63})\s*\}\}/g)].map((m) => m[1])
                : []
            )].map((name) => (
              <label className="library-form-field" key={name}>
                <span>{recipeVariableLabel(component.metadata, name)}</span>
                <input
                  disabled={busy}
                  placeholder={recipeVariablePlaceholder(component.metadata, name)}
                  value={values[component.id]?.[name] ?? ''}
                  onChange={(event) => {
                    const value = event.currentTarget.value
                    setValues((all) => ({
                      ...all,
                      [component.id]: { ...all[component.id], [name]: value }
                    }))
                  }}
                />
              </label>
            ))}
          </div>
        ))}
      <p>{missingLabels.length > 0 ? `填写上方变量（${missingLabels.join('、')}）后将生成以下节点：` : '将按资源当前保存的版本生成以下节点。'}</p>
      <ul>
        {preview.map((title, index) => (
          <li key={index}>{title}</li>
        ))}
      </ul>
      {(error || invalid) && (
        <p className="modal-error" role="alert">
          {error || invalid}
        </p>
      )}
    </ModalShell>
  )
}
