import { lstatSync, realpathSync } from 'node:fs'
import { extname, join } from 'node:path'
import { mimeForExtension } from '../../shared/mime'
import { getDataDir, getDb } from '../store/db'
import { getMediaAbsPath } from '../store/media.repo'
import { GatewayError } from './factory'

/** Resolve only an indexed, project-owned file. Never accept a provider path or URL here. */
export function cliProjectMediaPath(
  mediaId: string,
  kind: 'image' | 'audio' | 'video',
  projectId: string,
  label = '参考素材'
): string {
  if (!mediaId || !/^[A-Za-z0-9_-]{1,128}$/.test(projectId || ''))
    throw new GatewayError('INVALID_INPUT', `${label}缺失或项目标识无效`)
  const row = getDb().prepare('SELECT path, kind FROM media WHERE id = ?').get(mediaId) as
    { path: string; kind: string } | undefined
  const prefix = `projects/${projectId}/media/`
  const leaf = row?.path?.startsWith(prefix) ? row.path.slice(prefix.length) : ''
  if (!row || !leaf || leaf === '.' || leaf === '..' || /[\\/:\0]/.test(leaf))
    throw new GatewayError('INVALID_INPUT', `${label}不存在或不属于当前项目`)
  if (row.kind !== kind || !mimeForExtension(extname(leaf)).startsWith(kind + '/'))
    throw new GatewayError('INVALID_INPUT', `${label}媒体类型不匹配`)
  const absolute = getMediaAbsPath(row.path)
  try {
    // Require the entire physical path, not just its textual prefix. Junctions,
    // symlinks and hard links cannot redirect a local CLI outside this project.
    if (absolute && realpathSync(absolute) === join(realpathSync(getDataDir()), prefix, leaf)) {
      const file = lstatSync(absolute)
      if (file.isFile() && file.nlink === 1 && file.size > 0) return absolute
    }
  } catch {
    // Never include the private path from the underlying exception.
  }
  throw new GatewayError('INVALID_INPUT', `${label}本地文件不可用`)
}
