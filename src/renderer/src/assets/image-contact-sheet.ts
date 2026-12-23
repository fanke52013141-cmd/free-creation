import { CONTACT_SHEET, contactSheetLayout, fitContactImage } from '@shared/image-contact-sheet'
import { DiagnosticsProducer, newProducerId, newTraceId } from '@shared/observability'
import { emitDiagnosticsEvent } from '../engine/diagnosticsReporter'
import { mediaUrl } from '../nodes/registry'
import type { MediaAsset } from '@shared/types'

const sheetDiagnostics = new DiagnosticsProducer({ process: 'renderer', producerId: newProducerId('renderer') })

async function readSheetImage(projectId: string, asset: MediaAsset, slot: number): Promise<ImageBitmap> {
  let phase: 'read' | 'decode' = 'read'
  try {
    const response = await fetch(mediaUrl(asset.path))
    if (!response.ok) throw new Error()
    const blob = await response.blob()
    phase = 'decode'
    return await createImageBitmap(blob)
  } catch {
    // Raw DOM exceptions, URLs, filenames and bytes can contain private material.
    try {
      emitDiagnosticsEvent(sheetDiagnostics.build('media.contact_sheet.input_failed', undefined,
        '编号看版输入图片处理失败', { projectId, traceId: newTraceId() },
        { status: 'failed', attributes: { phase, slot } }))
    } catch { /* A diagnostic failure cannot change the business error. */ }
    throw new Error(`第 ${slot} 张图片${phase === 'read' ? '读取' : '解码'}失败`)
  }
}

/** Read each source once in the selected order; close it before decoding the next. */
export async function saveImageContactSheet(
  projectId: string,
  assets: MediaAsset[],
  current: () => boolean
): Promise<MediaAsset> {
  const cells = contactSheetLayout(assets.length)
  if (assets.some((a) => a.kind !== 'image')) throw new Error('看版只接受图片素材')
  const canvas = document.createElement('canvas')
  canvas.width = CONTACT_SHEET.width
  canvas.height = CONTACT_SHEET.height
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) throw new Error('无法创建看版画布')
  try {
    ctx.fillStyle = '#171717'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.imageSmoothingQuality = 'high'
    for (const [i, cell] of cells.entries()) {
      if (!current()) throw new Error('素材列表已变化，请重新选择')
      const img = await readSheetImage(projectId, assets[i], i + 1)
      try {
        const rect = fitContactImage(cell, img.width, img.height)
        ctx.drawImage(img, rect.x, rect.y, rect.width, rect.height)
      } finally {
        img.close()
      }
      const pad = Math.max(5, Math.round(cell.height * 0.022))
      const fontSize = Math.max(16, Math.min(50, Math.round(cell.height * 0.076)))
      ctx.font = 'bold ' + fontSize + 'px sans-serif'
      ctx.textBaseline = 'bottom'
      const labelWidth = Math.ceil(ctx.measureText(cell.label).width)
      const x = cell.x + cell.width - pad * 3 - labelWidth,
        y = cell.y + cell.height - pad * 3 - fontSize
      ctx.fillStyle = 'rgba(0,0,0,.82)'
      ctx.fillRect(x, y, labelWidth + pad * 2, fontSize + pad * 2)
      ctx.fillStyle = '#fff'
      ctx.fillText(cell.label, x + pad, y + pad + fontSize)
    }
    const blob = await new Promise<Blob>((ok, fail) =>
      canvas.toBlob((b) => (b ? ok(b) : fail(new Error('PNG 编码失败'))), 'image/png')
    )
    const data = new Uint8Array(await blob.arrayBuffer())
    if (!current()) throw new Error('素材列表已变化，请重新选择')
    const result = await window.api.importMediaBuffer({
      projectId,
      mime: 'image/png',
      data,
      name: `4K 编号看版 · ${assets.length} 镜`
    })
    if (!result.ok) throw new Error(result.error.message)
    return result.data
  } finally {
    canvas.width = canvas.height = 1
  }
}
