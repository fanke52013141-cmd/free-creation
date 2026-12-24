import { NodeIdentity, NodePrimaryButton } from '../../../canvas/NodePresentation'
import { useAppStore } from '../../../stores/app'
import { storyboardCurrentFrameIds } from '../../../canvas/storyboard-frame-results'
import { firstFrameItems, type ShotReferencePin } from '@shared/engine/storyboard-frames'
import { StoryboardShotReferences } from '../../StoryboardShotReferences'
import { readShotSelections, shotInputRevision } from '../../storyboard-selections'
import type { NodeCardShape } from '../../../canvas/NodeCardShape'
import { createStoryboardBatchFlow } from '../../../canvas/storyboard-batch-flow'
// 分镜板节点 Body（路线图 R6：bodies.tsx 拆分）
//
// 解析只走共享出口 readStoryboardText / parseStoryboardData：卡片与执行器必须同一口径，
// 且镜头上的额外字段（剧本的 sound、批量生图的 camera）必须原样保留，否则一次逐镜编辑
// 就会把这些字段静默写丢。
import { useEffect, useMemo, useRef, useState } from 'react'
import { stopEventPropagation, useEditor, useValue } from 'tldraw'
import { parseStoryboardData, readStoryboardText } from '@shared/engine/helpers'
import type { NodeBodyProps } from '../../registry'
import { toast } from '../../../stores/toast'
import { useConfirmStore } from '../../../stores/confirm'
import { markUndoPoint } from '../../../canvas/history'
import { countIncomingConnections, gatherUpstreamJson } from '../../../canvas/graph'
import { Icon } from '../../../components/Icon'
import {
  createStoryboardShot,
  moveStoryboardShot,
  removeStoryboardShot,
  updateStoryboardField,
  storyboardFields,
  storyboardFieldTitle,
  type StoryboardData,
  type StoryboardShot
} from '../../storyboard-editor'

const EMPTY_BOARD: StoryboardData = { shots: [] }

function displayStoryboardValue(value: unknown): string {
  if (value === undefined) return '—'
  if (typeof value === 'string') return value || '—'
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function newShotId(): string {
  return globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2, 11)
}

export function StoryboardBody({ shape }: NodeBodyProps): React.JSX.Element {
  const editor = useEditor()
  const scrollRef = useRef<HTMLDivElement>(null)
  const board = useMemo(() => readStoryboardText(shape.props.text), [shape.props.text])
  const selections = readShotSelections(shape.meta.storyboardSelections)
  const frameRefs = (shape.meta.storyboardFrameRefs ?? {}) as unknown as Record<string, ShotReferencePin[]>
  const retakes = (shape.meta.storyboardFrameTakes ?? {}) as Record<string, number>
  const data = board.kind === 'ok' ? board.data : EMPTY_BOARD
  const shotCount = data.shots.length
  // 执行器按 in-json → in-text → 本卡片正文 的优先级取数并写回正文，所以连线状态必须
  // 印在卡片上：否则「连着上游又在卡片上手改过镜头」的用户不知道运行会覆盖自己的编辑。
  const jsonCount = useValue(
    'storyboard in-json inputs',
    () => countIncomingConnections(editor, shape.id, 'in-json'),
    [editor, shape.id]
  )
  const textCount = useValue(
    'storyboard in-text inputs',
    () => countIncomingConnections(editor, shape.id, 'in-text'),
    [editor, shape.id]
  )
  const wired = jsonCount + textCount > 0
  // 「卡片为空」和「卡片里有字但不是分镜」是两件事：前者要连线或新建镜头，后者要修 JSON。
  // 合并成一句提示就是在骗用户，所以四个状态各自给一句话。
  const wiring: { text: string; warn: boolean } = !wired
    ? shotCount
      ? { text: `上游未连线，运行使用本卡片的 ${shotCount} 个镜头`, warn: false }
      : board.kind !== 'empty'
        ? {
            text: '上游未连线，且本卡片正文不是分镜数据（需要 shots 数组），运行会失败',
            warn: true
          }
        : { text: '分镜数据（in-json）未连线，且本卡片为空，运行会跳过', warn: true }
    : shotCount
      ? {
          text: `已连线 in-json ${jsonCount} · in-text ${textCount}，运行会用它覆盖本卡片的 ${shotCount} 个镜头`,
          warn: false
        }
      : {
          text: `已连线 in-json ${jsonCount} · in-text ${textCount}，运行后写入本卡片`,
          warn: false
        }
  // 上游自动导入只应发生一次；用户手动清空或编辑后不再被覆盖（A9）
  const importedRef = useRef(false)
  const [editingInput, setEditingInput] = useState(false)
  const [draftInput, setDraftInput] = useState(shape.props.text)
  const [editingCell, setEditingCell] = useState<{ shotId: string; field: string } | null>(null)
  const [cellDraft, setCellDraft] = useState('')
  const fields = useMemo(() => storyboardFields(data), [data])

  const update = (next: StoryboardData): void => {
    editor.updateShape({
      id: shape.id,
      type: 'node-card',
      props: { text: JSON.stringify(next) }
    })
  }

  const openJsonEditor = (): void => {
    setDraftInput(shotCount ? JSON.stringify(data, null, 2) : shape.props.text)
    setEditingInput(true)
  }

  // 从上游接收分镜数据。监听画布变更，保证“先创建节点、后连接连线”也能同步；
  // 导入完成后立即取消监听，不再常驻空跑。
  useEffect(() => {
    if (importedRef.current) return
    if (shotCount > 0) {
      importedRef.current = true
      return
    }
    let disposed = false
    let unsubscribe: (() => void) | undefined
    const importUpstream = (): void => {
      if (disposed || importedRef.current) return
      const parsed = parseStoryboardData(gatherUpstreamJson(editor, shape.id))
      if (!parsed || parsed.shots.length === 0) return
      importedRef.current = true
      unsubscribe?.()
      update(parsed)
      markUndoPoint(editor, 'storyboard-import')
    }
    importUpstream()
    if (!importedRef.current) {
      unsubscribe = editor.store.listen(importUpstream, { scope: 'document' })
    }
    return () => {
      disposed = true
      unsubscribe?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, shape.id, shotCount])

  const commitInput = (): void => {
    const next = readStoryboardText(draftInput)
    if (next.kind !== 'ok') {
      toast(next.kind === 'not-json' ? '分镜 JSON 格式有误' : '分镜 JSON 需要包含 shots 数组')
      return
    }
    setEditingInput(false)
    update(next.data)
    markUndoPoint(editor, 'storyboard-json-edit')
  }

  const startCellEdit = (shot: StoryboardShot, field: string): void => {
    if (field === 'id') return
    setEditingCell({ shotId: shot.id, field })
    const value = shot[field]
    setCellDraft(
      value === undefined ? '' : typeof value === 'string' ? value : displayStoryboardValue(value)
    )
  }

  const saveCellEdit = (shot: StoryboardShot): void => {
    if (!editingCell || editingCell.shotId !== shot.id) return
    const current = shot[editingCell.field]
    let nextValue: unknown = cellDraft
    if (current !== undefined && typeof current !== 'string') {
      try {
        nextValue = JSON.parse(cellDraft)
      } catch {
        toast('该字段原本是 JSON 值，请输入合法 JSON')
        return
      }
    }
    update(updateStoryboardField(data, shot.id, editingCell.field, nextValue))
    setEditingCell(null)
    markUndoPoint(editor, 'storyboard-field-edit')
  }

  const addShot = (): void => {
    const shot = createStoryboardShot(newShotId())
    update({ ...data, shots: [...data.shots, shot] })
    startCellEdit(shot, 'scene')
    markUndoPoint(editor, 'storyboard-shot-add')
  }

  const moveShot = (index: number, direction: -1 | 1): void => {
    const next = moveStoryboardShot(data, index, direction)
    if (next === data) return
    update(next)
    markUndoPoint(editor, 'storyboard-shot-move')
  }

  const removeShot = async (shotId: string): Promise<void> => {
    // 删除镜头不可逆：与项目菜单同款危险确认弹窗，取消即中止。
    if (
      !(await useConfirmStore.getState().confirm({
        title: '删除镜头',
        message: '该镜头将从分镜板移除，不可恢复。',
        confirmText: '删除',
        danger: true
      }))
    )
      return
    update(removeStoryboardShot(data, shotId))
    if (editingCell?.shotId === shotId) setEditingCell(null)
    markUndoPoint(editor, 'storyboard-shot-remove')
  }

  if (editingInput) {
    return (
      <div className="storyboard-json-editor">
        <p className="storyboard-json-hint">Ctrl/⌘ + Enter 保存 · Esc 取消 · 失焦时提交</p>
        <textarea
          className="node-textarea code-edit storyboard-json-edit"
          autoFocus
          value={draftInput}
          placeholder='{"shots":[{"scene":"画面描述","dialogue":"","duration":"3s"}]}'
          onChange={(e) => setDraftInput(e.target.value)}
          onBlur={commitInput}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setEditingInput(false)
              setDraftInput(shape.props.text)
            }
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') commitInput()
          }}
          onPointerDown={(e) => stopEventPropagation(e)}
          spellCheck={false}
        />
      </div>
    )
  }

  if (shotCount === 0) {
    // 2026-11-02 用户裁决：空态只保留居中大图标，提示语全部去掉；
    // 新增镜头与编辑 JSON 作为两个主按钮均分底部操作条。
    return (
      <>
        <NodeIdentity />
        <NodePrimaryButton
          type="button"
          onPointerDown={(e) => stopEventPropagation(e)}
          onClick={(e) => {
            e.stopPropagation()
            addShot()
          }}
        >
          <Icon name="add" size={14} />
          新增镜头
        </NodePrimaryButton>
        <NodePrimaryButton
          type="button"
          onPointerDown={(e) => stopEventPropagation(e)}
          onClick={(e) => {
            e.stopPropagation()
            openJsonEditor()
          }}
        >
          <Icon name="edit" size={14} />
          编辑 JSON
        </NodePrimaryButton>
      </>
    )
  }

  return (
    <div className="storyboard-body" ref={scrollRef}>
      <div className="storyboard-toolbar">
        <span>
          {shotCount} 个镜头 · {Math.ceil(shotCount / 4)} 板 · {fields.length} 列
        </span>
        <div className="storyboard-toolbar-actions">
          <button
            type="button"
            onPointerDown={stopEventPropagation}
            onClick={() => createStoryboardBatchFlow(editor, shape)}
          >
            创建批处理流程
          </button>
          <button type="button" onPointerDown={stopEventPropagation} onClick={() => createStoryboardBatchFlow(editor, shape, true)}>建立逐镜首帧流程</button>
          <NodePrimaryButton type="button" onPointerDown={stopEventPropagation} onClick={addShot}>
            <Icon name="add" size={12} /> 新增镜头
          </NodePrimaryButton>
          <button
            type="button"
            title="编辑原始分镜 JSON"
            onPointerDown={stopEventPropagation}
            onClick={openJsonEditor}
          >
            编辑 JSON
          </button>
        </div>
      </div>
      {wired && <span className={`node-wiring ${wiring.warn ? 'warn' : 'ok'}`}>{wiring.text}</span>}
      <div className="storyboard-table-scroll">
        <table className="storyboard-table">
          <thead>
            <tr>
              <th className="storyboard-row-number">#</th>
              <th className="storyboard-row-actions">操作</th>
              {fields.map((field) => (
                <th key={field} title={field}>
                  {storyboardFieldTitle(data, field)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.shots.map((shot, i) => (
              <tr key={shot.id} data-shot-id={shot.id}>
                <td className="storyboard-row-number" title={`第 ${1 + Math.floor(i / 4)} 板 · 第 ${1 + i % 4} 格`}>{i + 1}</td>
                <td className="storyboard-row-actions" onPointerDown={stopEventPropagation}>
                  <StoryboardShotReferences editor={editor}
                    required={Array.isArray(shot.assetIds) ? shot.assetIds.filter((id): id is string => typeof id === 'string') : []}
                    pins={Object.hasOwn(frameRefs, shot.id) && Array.isArray(frameRefs[shot.id]) ? frameRefs[shot.id] : []}
                    onChange={pins => {
                      markUndoPoint(editor, 'storyboard-shot-reference')
                      editor.updateShape({ id: shape.id, type: 'node-card',
                        meta: { storyboardFrameRefs: JSON.parse(JSON.stringify({ ...frameRefs, [shot.id]: pins })) } })
                    }} />
                  <div className="storyboard-row-action-buttons">
                    <button type="button" aria-label={`查看镜头 ${i + 1} 首帧`} onClick={async () => {
                      const current = firstFrameItems(data.shots, frameRefs, retakes)[i]
                      const projectId = useAppStore.getState().currentProject?.id
                      if (!projectId) return
                      let ids: Set<string>
                      try {
                        ids = new Set(await storyboardCurrentFrameIds(editor, shape.id, current, projectId))
                      } catch { return toast('无法核对首帧文件，请重试') }
                      if (useAppStore.getState().currentProject?.id !== projectId) return
                      if (!ids.size) return toast('本镜没有可用的匹配首帧；如文件已删除，可标记本镜重做')
                      const cards = editor.getCurrentPageShapes().filter(card => card.type === 'node-card' &&
                        ids.has((card as NodeCardShape).props.mediaId))
                      if (!cards.length) return toast('首帧已生成，画布资产卡已移除；请从循环记录查看')
                      editor.setSelectedShapes(cards.map(card => card.id))
                      editor.zoomToSelection()
                    }}>查看首帧</button>
                    <button type="button" title="下次逐镜运行时，只重生成此镜；其他未改的成功结果继续复用"
                      onClick={() => {
                        markUndoPoint(editor, 'storyboard-retake')
                        editor.updateShape({ id: shape.id, type: 'node-card', meta: {
                          storyboardFrameTakes: { ...retakes, [shot.id]: (Number(retakes[shot.id]) || 0) + 1 }
                        } })
                        toast('已标记本镜；运行原逐镜流程即可重做')
                      }}>标记重做</button>
                    <button
                      type="button"
                      aria-label={`选用镜头 ${i + 1} 的结果`}
                      title="先选择一个媒体资产，再将其选用为该镜头的结果"
                      onClick={() => {
                        const asset = editor
                          .getSelectedShapes()
                          .find(
                            (item) =>
                              item.type === 'node-card' && (item as NodeCardShape).props.mediaId
                          ) as NodeCardShape | undefined
                        if (!asset) return toast('请先在画布上选择一个媒体资产')
                        markUndoPoint(editor, 'shot-result-selection')
                        editor.updateShape({
                          id: shape.id,
                          type: 'node-card',
                          meta: {
                            storyboardSelections: JSON.stringify({
                              ...selections,
                              [shot.id]: {
                                shotId: shot.id,
                                inputRevision: shotInputRevision(shot),
                                selectedAssetId: asset.id,
                                mediaId: asset.props.mediaId
                              }
                            })
                          }
                        })
                      }}
                    >
                      {selections[shot.id]
                        ? selections[shot.id].inputRevision === shotInputRevision(shot)
                          ? '已选用'
                          : '选用已过期'
                        : '选用结果'}
                    </button>
                    {selections[shot.id] && (
                      <button
                        type="button"
                        aria-label={`定位镜头 ${i + 1} 的结果`}
                        onClick={() => {
                          const asset = editor.getShape(
                            selections[shot.id].selectedAssetId as NodeCardShape['id']
                          )
                          if (!asset)
                            return toast('选用资产节点已删除，媒体来源记录仍可在素材面板查询')
                          editor.updateShape({
                            id: asset.id,
                            type: asset.type,
                            meta: {}
                          })
                          editor.setSelectedShapes([asset.id])
                          editor.zoomToSelection()
                        }}
                      >
                        定位
                      </button>
                    )}
                    <button
                      type="button"
                      title="上移"
                      aria-label={`上移镜头 ${i + 1}`}
                      disabled={i === 0}
                      onClick={() => moveShot(i, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      title="下移"
                      aria-label={`下移镜头 ${i + 1}`}
                      disabled={i === data.shots.length - 1}
                      onClick={() => moveShot(i, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="danger"
                      aria-label={`删除镜头 ${i + 1}`}
                      onClick={() => void removeShot(shot.id)}
                    >
                      <Icon name="close" size={11} />
                    </button>
                  </div>
                </td>
                {fields.map((field) => {
                  const editing = editingCell?.shotId === shot.id && editingCell.field === field
                  const value = shot[field]
                  return (
                    <td
                      key={field}
                      data-field={field}
                      className={field === 'id' ? 'storyboard-id-cell' : undefined}
                    >
                      {editing ? (
                        <div
                          className="storyboard-cell-editor"
                          onPointerDown={stopEventPropagation}
                        >
                          <textarea
                            autoFocus
                            aria-label={`编辑 ${field}`}
                            value={cellDraft}
                            onChange={(event) => setCellDraft(event.target.value)}
                            onKeyDown={(event) => {
                              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                                saveCellEdit(shot)
                              }
                              if (event.key === 'Escape') setEditingCell(null)
                            }}
                          />
                          <div className="storyboard-edit-actions">
                            <button type="button" onClick={() => saveCellEdit(shot)}>
                              保存
                            </button>
                            <button type="button" onClick={() => setEditingCell(null)}>
                              取消
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="storyboard-cell-value"
                          data-node-pointer="surface"
                          data-node-interactive="double-click-content"
                          title={
                            field === 'id'
                              ? '内部稳定 ID，不可编辑'
                              : '单击选中节点 · 双击编辑该字段'
                          }
                          onDoubleClick={(event) => {
                            stopEventPropagation(event)
                            startCellEdit(shot, field)
                          }}
                        >
                          {displayStoryboardValue(value)}
                        </button>
                      )}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
