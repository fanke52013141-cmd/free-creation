import type { NodeExecutor } from '../executor-types'

/** 资产输入卡只公开已经导入的本地素材，不接受上游内容替换。 */
export const videoAssetExecutor: NodeExecutor = (ctx) =>
  ctx.shape.props.mediaPath ? { status: 'done' } : { status: 'skipped', reason: '未导入视频资产' }

export const fileExecutor: NodeExecutor = (ctx) =>
  ctx.shape.props.mediaPath ? { status: 'done' } : { status: 'skipped', reason: '未导入文件资产' }
