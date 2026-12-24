import { LITE_EDITION, isEditionNodeTypeAllowed } from '@shared/edition'

/** Lite keeps project backups; standalone .canvasflow structure transfer is Full only. */
export const CANVAS_STRUCTURE_TRANSFER_AVAILABLE = !LITE_EDITION

const IMAGE_CONTINUATIONS: ReadonlyArray<{
  type: 'image-crop' | 'image-split' | 'image-gen' | 'image-edit' | 'video'
  label: string
  title: string
}> = [
  { type: 'image-crop', label: '裁剪', title: '创建裁剪节点并连接当前图片' },
  { type: 'image-split', label: '拆分', title: '创建图片拆分节点并连接当前图片' },
  { type: 'image-gen', label: '生图', title: '创建生图节点并连接当前图片' },
  { type: 'image-edit', label: 'P图', title: '对当前图片添加标注并 P 图' },
  { type: 'video', label: '视频生成', title: '创建视频节点并将当前图片作为多参素材' }
]

/** An image-card shortcut must target both an allowed and actually registered node. */
export function availableImageContinuations(
  registered: (type: (typeof IMAGE_CONTINUATIONS)[number]['type']) => boolean
): typeof IMAGE_CONTINUATIONS {
  return IMAGE_CONTINUATIONS.filter(({ type }) => isEditionNodeTypeAllowed(type) && registered(type))
}
