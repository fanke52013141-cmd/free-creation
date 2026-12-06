// 对话附件导入：图片入库为媒体资产，文档与文本文件抽取为正文。
// 沉浸式对话工作台与悬浮对话窗共用同一套格式、大小与数量限制，避免两处规则漂移。
import type { ChatImageAttachment } from '@shared/types'
import type { ChatDocument } from '../nodes/chatData'
import { toast } from '../stores/toast'

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const MAX_IMAGES = 4
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024
const MAX_TEXT_BYTES = 512 * 1024

export interface ChatAttachmentImport {
  documents: ChatDocument[]
  images: ChatImageAttachment[]
}

/**
 * 把用户选择的文件转换成对话附件。单个文件失败只提示该文件，不影响其余文件；
 * 调用方拿到结果后自行校验「对话是否已切换」再写入节点。
 */
export async function importChatAttachments(
  files: File[],
  projectId: string | undefined,
  existingImages: number
): Promise<ChatAttachmentImport> {
  const result: ChatAttachmentImport = { documents: [], images: [] }
  for (const file of files) {
    if (IMAGE_TYPES.has(file.type)) {
      if (!projectId) {
        toast('项目未就绪')
        continue
      }
      if (existingImages + result.images.length >= MAX_IMAGES) {
        toast(`每次最多添加 ${MAX_IMAGES} 张图片`)
        continue
      }
      if (file.size > MAX_IMAGE_BYTES) {
        toast(`${file.name}：图片不能超过 10MB`)
        continue
      }
      try {
        const imported = await window.api.importMediaBuffer({
          projectId,
          name: file.name,
          mime: file.type,
          data: new Uint8Array(await file.arrayBuffer())
        })
        if (!imported.ok) {
          toast(`${file.name}：图片导入失败`)
          continue
        }
        result.images.push({
          mediaId: imported.data.id,
          mediaPath: imported.data.path,
          name: file.name,
          mime: imported.data.mime
        })
      } catch {
        toast(`${file.name}：图片导入失败`)
      }
      continue
    }
    if (/\.(pdf|docx|xlsx|pptx)$/i.test(file.name)) {
      if (!projectId) {
        toast('项目未就绪')
        continue
      }
      if (file.size > MAX_DOCUMENT_BYTES) {
        toast(`${file.name}：文档不能超过 50MB`)
        continue
      }
      const path = window.api.getDroppedFilePath(file)
      if (!path) {
        toast(`${file.name}：请在桌面版中添加此文档`)
        continue
      }
      try {
        const imported = await window.api.importMedia({ projectId, paths: [path] })
        const text = imported.ok ? imported.data.assets[0]?.textContent : undefined
        if (!text?.trim()) {
          toast(`${file.name}：无法提取文字，请确认文件有可读取的文本`)
          continue
        }
        result.documents.push({ name: file.name, content: text })
      } catch {
        toast(`${file.name}：文档读取失败`)
      }
      continue
    }
    if (!/\.(txt|md|json|csv|log|xml|html?|js|ts|py|ya?ml)$/i.test(file.name)) {
      toast(`${file.name}：暂不支持此附件格式`)
      continue
    }
    if (file.size > MAX_TEXT_BYTES) {
      toast(`${file.name}：文件过大（上限 512KB）`)
      continue
    }
    try {
      result.documents.push({ name: file.name, content: await file.text() })
    } catch {
      toast(`${file.name}：读取失败`)
    }
  }
  return result
}
