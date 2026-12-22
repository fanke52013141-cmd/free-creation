import type { MediaAsset } from '../types'
import type { ContractInputInjection, NodeValuePacket } from './inputs'

export interface ShotReferencePin {
  mediaId: string
  role: string
  assetId?: string
  resourceId?: string
  revisionId?: string
  componentId?: string
}

const dict = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
export const FRAME_ITEM_KIND = 'storyboard.first-frame@1'

/** Project only the image brief. Board positions, dialogue and sibling shots cannot leak into it. */
export function firstFrameItems(
  shots: unknown[],
  bindings?: unknown,
  retakes?: unknown
): Record<string, unknown>[] {
  const pins = dict(bindings) ?? {}
  const takes = dict(retakes) ?? {}
  const counts = new Map<string, number>()
  for (const row of shots) {
    const id = str(dict(row)?.id)
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return shots.map((row) => {
    const shot = dict(row) ?? {}
    const id = str(shot.id)
    const prompt =
      str(shot.firstFramePrompt) ||
      [str(shot.scene) || str(shot.action), str(shot.camera)].filter(Boolean).join('\n')
    return {
      id,
      kind: FRAME_ITEM_KIND,
      prompt,
      references: Object.hasOwn(pins, id) ? pins[id] : [],
      requiredAssetIds: shot.assetIds ?? [],
      ...(Object.hasOwn(takes, id) ? { take: takes[id] } : {}),
      ...(id && counts.get(id) === 1 ? {} : { invalid: '缺少唯一、稳定的镜号' })
    }
  })
}

/** No paths from the board: only matching, project-scoped, materialized image assets become packets. */
export function firstFrameInjections(
  item: Record<string, unknown>,
  projectId: string,
  assets: readonly Pick<MediaAsset, 'id' | 'kind' | 'path' | 'mime'>[],
  source: NodeValuePacket['source'],
  createdAt: number
): ContractInputInjection[] {
  const prefix = '镜头 ' + (str(item.id) || '（无镜号）') + '：'
  const fail = (why: string): never => {
    throw new Error(prefix + why)
  }
  if (item.kind !== FRAME_ITEM_KIND || !str(item.id) || item.invalid) fail('缺少唯一、稳定的镜号')
  if (!str(item.prompt)) fail('缺少首帧画面描述')
  if (!Array.isArray(item.references) || !Array.isArray(item.requiredAssetIds))
    return fail('参考图绑定格式不正确')
  const refs: ShotReferencePin[] = []
  const mediaIds = new Set<string>()
  for (const value of item.references) {
    const pin = dict(value)
    if (!pin || !str(pin.mediaId) || !str(pin.role)) return fail('参考图缺少媒体 ID 或用途')
    const mediaId = str(pin.mediaId)
    if (mediaIds.has(mediaId)) return fail('同一参考图被重复绑定')
    mediaIds.add(mediaId)
    refs.push({ mediaId, role: str(pin.role), assetId: str(pin.assetId) })
  }
  for (const id of item.requiredAssetIds) {
    if (typeof id !== 'string' || !id || !refs.some((pin) => pin.assetId === id))
      fail('未绑定指定资产：' + String(id))
  }
  const roleLine = refs.map((ref, index) => '@图 ' + (index + 1) + '：' + ref.role).join('；')
  const prompt = [str(item.prompt), roleLine].filter(Boolean).join('\n')
  const result: ContractInputInjection[] = [
    {
      portId: 'in-prompt',
      packet: {
        type: 'json',
        schema: { id: 'prompt.bundle', version: 1 },
        value: { kind: 'json', data: { prompt } },
        source,
        createdAt
      }
    }
  ]
  const projectPrefix = 'projects/' + projectId + '/media/'
  for (const ref of refs) {
    const asset = assets.find((a) => a.id === ref.mediaId && a.kind === 'image')
    if (!asset || !asset.mime.startsWith('image/') || !asset.path.startsWith(projectPrefix)) {
      return fail('项目内找不到参考图：' + ref.role)
    }
    const filename = asset.path.slice(projectPrefix.length)
    if (!/^[\w.-]+$/.test(filename) || filename === '.' || filename === '..')
      return fail('参考图不在项目媒体目录：' + ref.role)
    result.push({
      portId: 'in-images',
      packet: {
        type: 'image',
        createdAt,
        source: { ...source, assetId: asset.id },
        value: {
          kind: 'image',
          mediaId: asset.id,
          mediaPath: asset.path,
          mime: asset.mime,
          name: ref.role
        }
      }
    })
  }
  return result
}
