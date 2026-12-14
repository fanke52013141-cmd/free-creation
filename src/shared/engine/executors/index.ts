// 共享执行器目录。Renderer 通过含 UI/端口的 NodeTypeSpec.executor 调度；
// 纯执行宿主可通过 getExecutor 查找同一函数。注册一致性由类型约束和逐项引用测试保证。
// 仅已退役且不具备执行语义的老容器 group / compose 不出现在这里。
import type { NodeTypeId } from '../../types'
import { compositeExecutor } from './composite'
import { humanTaskExecutor } from './humanTask'
import { websiteExecutor } from './website'
import { fileExecutor, videoAssetExecutor } from './assetSources'
import type { NodeExecutor } from '../executor-types'
import { agentExecutor, reviewExecutor, stateMachineExecutor } from './agentFlow'

import { textExecutor } from './text'
import { jsonExecutor } from './json'
import { imageExecutor } from './image'
import { storyboardExecutor } from './storyboard'
import { processorExecutor } from './processor'
import { chatExecutor } from './chat'
import { aiProcessExecutor } from './aiProcess'
import { imageGenExecutor } from './imageGen'
import { imageEditExecutor } from './imageEdit'
import { audioExecutor } from './audio'
import { soundAdjustExecutor } from './soundAdjust'
import { silenceTrimExecutor } from './silenceTrim'
import { asrSubtitleExecutor } from './asrSubtitle'
import { speechExecutor } from './speech'
import { voiceDesignExecutor } from './voiceDesign'
import { ttsExecutor } from './tts'
import { videoExecutor } from './video'
import { scriptExecutor } from './script'
import { imageCropExecutor } from './imageCrop'
import { imageSplitExecutor } from './imageSplit'
import { vocalSeparateExecutor } from './vocalSeparate'
import { videoFrameExecutor, videoClipExecutor, videoAudioExecutor } from './videoTransforms'
import { codeExecutor } from './code'
import { structuredExecutor } from './structured'
import { directorExecutor } from './director'
import { iterateExecutor } from './iterate'
import { videoDepthExecutor, videoClayExecutor } from './videoAi'
import { timelineExecutor } from './timeline'

/**
 * 全部活动、内部和仍可执行的历史类型。
 * 运行器通过 getExecutor(nodeType) 获取执行器，找不到时返回 undefined。
 */
export const EXECUTOR_REGISTRY = {
  composite: compositeExecutor,
  'human-task': humanTaskExecutor,
  website: websiteExecutor,
  file: fileExecutor,
  'video-asset': videoAssetExecutor,
  agent: agentExecutor,
  'state-machine': stateMachineExecutor,
  'ai-review': reviewExecutor,
  // ── 素材输入 ──
  text: textExecutor,
  image: imageExecutor,
  'image-gen': imageGenExecutor,
  audio: audioExecutor,
  'sound-adjust': soundAdjustExecutor,
  'silence-trim': silenceTrimExecutor,
  'asr-subtitle': asrSubtitleExecutor,
  video: videoExecutor,
  // ── 图像处理 ──
  'image-crop': imageCropExecutor,
  'image-split': imageSplitExecutor,
  'image-edit': imageEditExecutor,
  // ── 视频处理 ──
  'video-frame': videoFrameExecutor,
  'video-clip': videoClipExecutor,
  'video-audio': videoAudioExecutor,
  'video-depth': videoDepthExecutor,
  'video-clay': videoClayExecutor,
  timeline: timelineExecutor,
  // ── 音频语音 ──
  'vocal-separate': vocalSeparateExecutor,
  tts: ttsExecutor,
  speech: speechExecutor,
  'voice-design': voiceDesignExecutor,
  chat: chatExecutor,
  // ── 逻辑流程 ──
  processor: processorExecutor,
  json: jsonExecutor,
  structured: structuredExecutor,
  code: codeExecutor,
  storyboard: storyboardExecutor,
  'ai-process': aiProcessExecutor,
  iterate: iterateExecutor,
  director: directorExecutor,
  // ── 退役节点（保留执行兼容，不再可创建）──
  script: scriptExecutor
} satisfies Record<Exclude<NodeTypeId, 'group' | 'compose'>, NodeExecutor>

/**
 * 按节点类型取出执行器。未注册的类型返回 undefined；运行器据此标记为「未实现」并跳过。
 */
export function getExecutor(nodeType: string): NodeExecutor | undefined {
  return Object.prototype.hasOwnProperty.call(EXECUTOR_REGISTRY, nodeType)
    ? EXECUTOR_REGISTRY[nodeType as keyof typeof EXECUTOR_REGISTRY]
    : undefined
}

// ── 逐文件 re-export（供 renderer adapter 向后兼容）──

export { websiteExecutor, fileExecutor, videoAssetExecutor, compositeExecutor, humanTaskExecutor }
export { textExecutor } from './text'
export { jsonExecutor } from './json'
export { imageExecutor } from './image'
export { storyboardExecutor } from './storyboard'
export { processorExecutor, parseProcessor } from './processor'
export { chatExecutor } from './chat'
export { aiProcessExecutor, parseAiProcess } from './aiProcess'
export { imageGenExecutor, parseImageGen } from './imageGen'
export { imageEditExecutor } from './imageEdit'
export { audioExecutor } from './audio'
export { soundAdjustExecutor } from './soundAdjust'
export { silenceTrimExecutor } from './silenceTrim'
export {
  asrSubtitleExecutor,
  parseAsrSubtitleConfig,
  DEFAULT_ASR_SUBTITLE_CONFIG
} from './asrSubtitle'
export { speechExecutor } from './speech'
export { voiceDesignExecutor } from './voiceDesign'
export { ttsExecutor } from './tts'
export { videoExecutor } from './video'
export { scriptExecutor, parseScript } from './script'
export { imageCropExecutor } from './imageCrop'
export { imageSplitExecutor } from './imageSplit'
export { vocalSeparateExecutor, parseVocalSeparationResult } from './vocalSeparate'
export { videoFrameExecutor, videoClipExecutor, videoAudioExecutor } from './videoTransforms'
export { timelineExecutor, readTimelineRenderConfig, TIMELINE_DEFAULT_RENDER } from './timeline'
export {
  codeExecutor,
  parseCodeConfigs,
  codePortConfigErrors,
  mapVarTypeToPortType,
  paramPortId,
  outputPortId,
  sanitizePortId
} from './code'
export { structuredExecutor } from './structured'
export { directorExecutor } from './director'
export { iterateExecutor, parseIterate, parseIterateResult } from './iterate'
