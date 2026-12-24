import { constants } from 'node:fs'
import { access, lstat } from 'node:fs/promises'
import { projectMediaPath } from './timeline-input'

/** Indexed lookups only for this batch; never read image contents or enumerate the library. */
export async function missingProjectImages(projectId: string, ids: string[]): Promise<string[]> {
  const unique = [...new Set(ids)]
  const checked = await Promise.all(
    unique.map(async (id) => {
      const file = projectMediaPath(projectId, id, ['image'])
      if (!file) return id
      try {
        const stat = await lstat(file)
        if (!stat.isFile() || stat.size === 0) return id
        await access(file, constants.R_OK)
        return null
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') return id
        throw error // transient I/O is not evidence of deletion
      }
    })
  )
  return checked.filter((id): id is string => id !== null)
}
