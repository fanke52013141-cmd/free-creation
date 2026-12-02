// 节点配置读取（从 renderer/canvas/node-persistence.ts 抽出的纯函数部分）
import type { NodeShape } from './executor-types'

export const CONFIG_NODE_TYPES = new Set([
  'chat',
  'agent',
  'state-machine',
  'ai-review',
  'image-gen',
  'image-crop',
  'image-split',
  'image-edit',
  'website',
  'video',
  'video-frame',
  'video-clip',
  'video-depth',
  'video-clay',
  'video-audio',
  'sound-adjust',
  'silence-trim',
  'asr-subtitle',
  'vocal-separate',
  'speech',
  'tts',
  'voice-design',
  'processor',
  'structured',
  'code',
  'ai-process',
  'composite',
  'iterate',
  'director'
])

export function usesNodeConfig(nodeType: string): boolean {
  return CONFIG_NODE_TYPES.has(nodeType)
}

/** 读取固定配置。 */
export function readNodeConfig(shape: Pick<NodeShape, 'props'>): string {
  return shape.props.config
}
