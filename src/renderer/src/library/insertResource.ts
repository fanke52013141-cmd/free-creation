import { createShapeId, type Editor, type TLShapeId } from 'tldraw'
import { legacyCategory } from '@shared/library/blueprint'
import type { LibraryResourceDetail } from '@shared/library/types'
import { getNodeType } from '../nodes/registry'
import { markUndoPoint } from '../canvas/history'
import { useMediaStore } from '../stores/media'
import { missingRecipeVariables, resourceReusePreview } from './reusePreview'
import { useResourceInsertRequest } from './insertRequestStore'
import { cannotReuseResourceInEdition } from './library-edition-availability'

export async function insertLibraryResourceById(
  editor: Editor,
  projectId: string,
  resourceId: string,
  dropScreen?: { x: number; y: number }
): Promise<'success' | 'cancelled'> {
  const pageId = editor.getCurrentPageId()
  const result = await window.api.getLibraryResource({ resourceId })
  if (editor.isDisposed || editor.getCurrentPageId() !== pageId) return 'cancelled'
  if (!result.ok) throw new Error(result.error.message)
  if (!result.data) throw new Error('资源详情不存在或已被删除')
  const { data } = result
  if (cannotReuseResourceInEdition(data))
    throw new Error('此资源包含当前版本无法加入画布的内容。原资源仍可在资源库查看和备份。')
  const componentIds = data.components.map((component) => component.id)
  // 有变量时复用原有的填值、文件检查和确认流程，不能提前复制文件或创建节点。
  if (missingRecipeVariables(data, componentIds, {}).length) {
    if (useResourceInsertRequest.getState().request?.projectId === projectId) return 'cancelled'
    useResourceInsertRequest.getState().set({
      projectId, resourceId, pageId, componentIds, revisionId: data.selectedRevisionId, dropScreen
    })
    return 'success'
  }
  await insertResource(editor, projectId, data, componentIds, {}, dropScreen)
  return 'success'
}

/** 只调整相机：不关闭资产面板、不改变落点或撤销边界。 */
function revealResource(editor: Editor): void {
  const host = editor.getContainer?.().closest('.canvas-host')
  const side = host?.querySelector('.side-panel')?.getBoundingClientRect()
  const bounds = side && editor.getSelectionPageBounds()
  const animation = { duration: 200 }
  if (!side || !host || !bounds) {
    editor.zoomToSelection({ animation })
    return
  }
  const viewport = editor.getViewportScreenBounds()
  const rect = (selector: string): DOMRect | undefined =>
    host.querySelector(selector)?.getBoundingClientRect()
  const topbar = host.ownerDocument.querySelector('.canvas-topbar')?.getBoundingClientRect()
  const left = Math.max(viewport.x, rect('.node-palette')?.right ?? 0) + 24
  const top = Math.max(viewport.y, topbar?.bottom ?? 0) + 72
  const right = Math.min(viewport.maxX, side.left) - 24
  const bottom = Math.min(
    viewport.maxY, rect('.canvas-dock')?.top ?? Infinity, rect('.dock-search')?.top ?? Infinity
  ) - 24
  if (right <= left || bottom <= top) {
    editor.zoomToSelection({ animation })
    return
  }
  const z = Math.min(
    (right - left) / bounds.w, (bottom - top) / bounds.h,
    Math.abs(editor.getZoomLevel() - 1) < 0.01 ? 2 : 1
  )
  editor.setCamera({
    x: ((left + right) / 2 - viewport.x) / z - bounds.center.x,
    y: ((top + bottom) / 2 - viewport.y) / z - bounds.center.y,
    z
  }, { animation })
}

/** Preflight before copying files, then commit all shapes in one undo segment. */
export async function insertResource(
  editor: Editor,
  projectId: string,
  detail: LibraryResourceDetail,
  componentIds: string[],
  variables: Record<string, Record<string, string>> = {},
  dropScreen?: { x: number; y: number }
): Promise<void> {
  const category = detail.category ?? legacyCategory(detail.formPreset, detail.components)
  const plans = resourceReusePreview(detail, componentIds, variables).nodes
  const nodes = plans.map((plan) => {
    const spec = getNodeType(plan.nodeType)
    if (!spec || spec.contractVersion !== plan.contractVersion)
      throw new Error(`「${plan.title}」节点未安装或版本不兼容`)
    return { ...plan, spec, id: createShapeId() }
  })
  const pageId = editor.getCurrentPageId()
  const result = await window.api.materializeLibraryResource({
    projectId,
    resourceId: detail.id,
    revisionId: detail.selectedRevisionId,
    componentIds,
    nodeBindings: nodes.map((node) => ({ componentId: node.componentId, nodeId: node.id }))
  })
  if (!result.ok) throw new Error(result.error.message)
  let mark: string | undefined
  try {
    if (editor.isDisposed || editor.getCurrentPageId() !== pageId)
      throw new Error('画布已关闭或切换，请在目标画布重新添加')
    // 拖拽添加时以光标落点为中心，点击添加时回退到视口中心。
    const center = dropScreen
      ? editor.screenToPage(dropScreen)
      : editor.getViewportPageBounds().center
    const columns = category.blueprint.layout === 'row' ? nodes.length : Math.min(3, nodes.length)
    const width = columns * 390 - 50
    const height = Math.ceil(nodes.length / columns) * 310 - 50
    const origin = { x: center.x - width / 2, y: center.y - height / 2 }
    const occupied = editor
      .getCurrentPageShapes()
      .filter((shape) => shape.type === 'node-card')
      .map((shape) => editor.getShapePageBounds(shape.id))
      .filter((bounds) => Boolean(bounds))
    if (
      occupied.some(
        (bounds) =>
          bounds &&
          origin.x < bounds.maxX + 32 &&
          origin.x + width > bounds.x - 32 &&
          origin.y < bounds.maxY + 70 &&
          origin.y + height > bounds.y - 70
      )
    ) {
      origin.y = Math.max(...occupied.map((bounds) => bounds!.maxY)) + 80
    }
    const instanceId = crypto.randomUUID()
    const shapes = nodes.map((node, index) => {
      const component = detail.components.find((item) => item.id === node.componentId)!
      const asset = result.data.componentAssets.find(
        (item) => item.componentId === node.componentId
      )?.asset
      if (component.blobPath && !asset) throw new Error(`「${node.title}」文件复制不完整`)
      return {
        id: node.id,
        type: 'node-card' as const,
        x: origin.x + (index % columns) * 390,
        y: origin.y + Math.floor(index / columns) * 310,
        props: {
          nodeType: node.nodeType,
          title: node.title,
          text: node.text ?? asset?.textContent ?? '',
          w: node.spec.defaultSize.w,
          h: node.spec.defaultSize.h,
          ...(asset ? { mediaId: asset.id, mediaPath: asset.path, mediaMime: asset.mime } : {})
        },
        meta: {
          librarySource: {
            resourceId: detail.id,
            revisionId: detail.selectedRevisionId,
            categoryId: category.id,
            categoryVersion: category.version,
            slotId: node.slotId,
            componentId: node.componentId,
            instanceId,
            usageId: result.data.usageId
          }
        }
      }
    })
    mark = editor.markHistoryStoppingPoint('before-insert-resource')
    editor.run(() => {
      editor.createShapes(shapes)
      const ids: TLShapeId[] = nodes.map((node) => node.id)
      if (ids.length > 1) {
        const groupId = createShapeId()
        editor.groupShapes(ids, { groupId })
        editor.updateShape({ id: groupId, type: 'group', meta: { label: detail.selectedTitle } })
      } else editor.select(...ids)
    })
    markUndoPoint(editor, 'insert-resource')
    revealResource(editor)
  } catch (error) {
    if (mark) editor.bailToMark(mark)
    const cleanup = await window.api.discardLibraryMaterialization({
      projectId,
      usageId: result.data.usageId
    })
    if (!cleanup.ok)
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}；文件清理失败：${cleanup.error.message}`
      )
    throw error
  }
  void useMediaStore.getState().refresh(projectId)
}
