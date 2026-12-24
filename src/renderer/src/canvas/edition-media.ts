import { LITE_IMAGE_EDITION } from '@shared/edition'
import { mediaKindForMime, mimeForExtension } from '@shared/mime'

/** Decide before reading bytes or calling import IPC. Browsers may omit a MIME type. */
export function editionAcceptsDroppedFile(file: Pick<File, 'name' | 'type'>): boolean {
  if (!LITE_IMAGE_EDITION) return true
  const extension = /\.[^./\\]+$/.exec(file.name)?.[0] ?? ''
  return [file.type, mimeForExtension(extension)].every((mime) => {
    const kind = mediaKindForMime(mime.toLowerCase())
    return kind !== 'audio' && kind !== 'video'
  })
}
