// 千问创作网页（create.qianwen.com「AI 生成 · 视频」）的模型能力表。
//
// 依据 2026-12-18 在真实登录页面逐个切换 7 个视频模型、打开底部参数弹层实测：
// 每个模型可选「首尾帧生成 / 多参考生成」（HappyWan 系列额外有「视频编辑」，
// HappyHorse 只有「首帧生成 / 多参考生成」），以及分辨率、比例、生成时长、智能配音。
// 这里只描述能力，不带任何密钥：额度走网页登录态（见 qianwen-web-bridge.ts）。
export interface QianwenVideoModelProfile {
  /** 网页接口的 model / rootModel 字段值，必须原样发送。 */
  id: string
  name: string
  supportsText: boolean
  supportsFirstFrame: boolean
  supportsFirstLastFrames: boolean
  supportsReference: boolean
  resolutions: readonly string[]
  ratios: readonly string[]
  /** 网页滑块的刻度；首尾刻度之间按整秒连续选择。 */
  durationTicks: readonly number[]
  supportsGeneratedAudio: boolean
}

const RATIOS_WIDE = ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'] as const
const RATIOS_PORTRAIT_FIRST = ['adaptive', '9:16', '4:3', '1:1', '3:4', '16:9'] as const
const RES_STANDARD = ['480p', '720p', '1080p'] as const
const RES_HH11 = ['720p', '1080p'] as const
const RES_SEEDANCE = ['480p', '720p', '1080p', '4k'] as const

const BASE = {
  supportsText: true,
  supportsFirstFrame: true,
  supportsReference: true
} as const

export const QIANWEN_WEB_VIDEO_PROFILES: readonly QianwenVideoModelProfile[] = [
  {
    ...BASE,
    id: 'happywan_prime',
    name: 'HappyWan Prime',
    supportsFirstLastFrames: true,
    resolutions: RES_STANDARD,
    ratios: RATIOS_WIDE,
    durationTicks: [2, 5, 15, 45],
    supportsGeneratedAudio: true
  },
  {
    ...BASE,
    id: 'happywan',
    name: 'HappyWan',
    supportsFirstLastFrames: true,
    resolutions: RES_STANDARD,
    ratios: RATIOS_WIDE,
    durationTicks: [2, 5, 15, 45],
    supportsGeneratedAudio: true
  },
  {
    ...BASE,
    id: 'wan30_prime',
    name: 'Wan 3.0 Prime',
    supportsFirstLastFrames: true,
    resolutions: RES_STANDARD,
    ratios: RATIOS_PORTRAIT_FIRST,
    durationTicks: [2, 10, 20, 30],
    supportsGeneratedAudio: true
  },
  {
    ...BASE,
    id: 'wan30',
    name: 'Wan 3.0',
    supportsFirstLastFrames: true,
    resolutions: RES_STANDARD,
    ratios: RATIOS_PORTRAIT_FIRST,
    durationTicks: [2, 10, 20, 30],
    supportsGeneratedAudio: true
  },
  {
    ...BASE,
    id: 'hh11',
    name: 'HappyHorse 1.1',
    // 网页上 HappyHorse 1.1 没有「首尾帧生成」，只有「首帧生成 / 多参考生成」。
    supportsFirstLastFrames: false,
    resolutions: RES_HH11,
    ratios: RATIOS_PORTRAIT_FIRST,
    durationTicks: [3, 5, 10, 15],
    supportsGeneratedAudio: false
  },
  {
    ...BASE,
    id: 'seedance25',
    name: 'Seedance 2.5',
    supportsFirstLastFrames: true,
    resolutions: RES_SEEDANCE,
    ratios: RATIOS_WIDE,
    durationTicks: [4, 10, 20, 30],
    supportsGeneratedAudio: false
  },
  {
    ...BASE,
    id: 'seedance25_flash',
    name: 'Seedance 2.5 Flash',
    supportsFirstLastFrames: true,
    resolutions: RES_SEEDANCE,
    ratios: RATIOS_WIDE,
    durationTicks: [4, 10, 20, 30],
    supportsGeneratedAudio: false
  }
]

export const QIANWEN_WEB_VIDEO_MODELS: readonly string[] = QIANWEN_WEB_VIDEO_PROFILES.map(
  ({ id }) => id
)

/** 目录与能力表用同一套宽松比较：忽略大小写，下划线与连字符等价。 */
export function qianwenVideoProfile(modelId: string): QianwenVideoModelProfile | undefined {
  const value = typeof modelId === 'string' ? modelId.trim().toLowerCase().replace(/-/g, '_') : ''
  return QIANWEN_WEB_VIDEO_PROFILES.find(({ id }) => id === value)
}
