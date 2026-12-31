import type { PortDecl } from '../types'
import {
  VOLC_REFERENCE_AUDIO_MAX_BYTES,
  VOLC_REFERENCE_AUDIO_MAX_COUNT,
  VOLC_REFERENCE_AUDIO_MAX_SECONDS,
  type SpeechBackend
} from '../speech'
import { input, output } from './port-declarations'

const VOICE_PROFILE = { id: 'voice.profile', version: 1 }
const VOICE_SUBTITLE = { id: 'voice.subtitle', version: 1 }

/**
 * 语音合成节点端口声明。返回互斥结构，由 config.backend 决定：
 *   minimax → 朗读文本 + MiniMax 音色档案 → 音频
 *   qianwen → 朗读文本 + 千问音色档案（自定义 voice_id）→ 音频（不产字幕）
 *   volc    → 朗读文本 + 可选参考音频 → 音频 + 可选字幕（speaker 在节点参数中填写）
 * 只作为 resolvePorts 的按 backend 取值来源；静态 ports 必须经 speechStaticPorts 取并集。
 */
export function speechPorts(backend: SpeechBackend): {
  in: PortDecl[]
  out: PortDecl[]
} {
  const inVoice = input(
    'in-voice',
    '音色档案',
    'json',
    backend === 'qianwen'
      ? '连接上游千问音色设计或音色复刻节点的音色档案；千问要求目标模型与创建音色时的 target_model、连接地域一致。未连接时使用节点内音色 ID。'
      : '连接上游 MiniMax 音色设计或语音克隆节点，或千问音色设计/音色复刻节点的音色档案；以连线传入的 voice_id 为准。MiniMax 留空时使用系统音色 male-qn-qingse；千问按目标模型使用官方默认音色。',
    { schema: VOICE_PROFILE }
  )
  const inAudio = input(
    'in-audio',
    '参考音频',
    'audio',
    backend === 'indextts'
      ? '本地 IndexTTS 2.5 的音色参考音频：节点内可上传一段，或连接上游音频；单段不超过 15 秒（超出会被模型截断）。'
      : `火山 1.5：WAV/MP3，每段 2–30 秒、≤15 MB，参考音频与 speaker 合计最多 6 段。1.0：最多 ${VOLC_REFERENCE_AUDIO_MAX_COUNT} 段，节点上传项追加在连线音频之后；单段不超过 ${VOLC_REFERENCE_AUDIO_MAX_SECONDS} 秒 / ${VOLC_REFERENCE_AUDIO_MAX_BYTES / (1024 * 1024)} MB，支持 wav、mp3、pcm、ogg_opus。speaker ID 可与参考音频同时使用。`,
    { cardinality: 'many' }
  )
  const inText = input(
    'in-text',
    '朗读文本',
    'text',
    backend === 'minimax'
      ? '节点正文与上游文本合并后朗读。MiniMax 支持语气词标签和读音纠正；读音纠正格式为“词/(拼音)(拼音)”，例如“重庆/(chong2)(qing4)”，示例已预填在节点配置中。'
      : backend === 'qianwen'
        ? '节点正文与上游文本合并后朗读；Qwen3-TTS 单次最多 600 字符，支持在配置中填写语气/角色指令。'
        : '节点正文与上游文本合并；方舟声音设计可写环境、音效或配乐提示。',
    {
      cardinality: 'many'
    }
  )
  const outAudio = output(
    'out-audio',
    '语音',
    'audio',
    backend === 'minimax'
      ? 'MiniMax 异步语音合成（t2a_async_v2，默认通道）；支持语气词标签、音色 ID、情绪、语速、音量和音调。'
      : backend === 'qianwen'
        ? '千问非实时语音合成（Qwen-Audio-TTS / CosyVoice 走 SpeechSynthesizer，Qwen3-TTS 走 multimodal-generation）；输出本地音频资产。'
        : backend === 'indextts'
          ? '本地 IndexTTS 2.5 以参考音频克隆音色合成；输出 22050Hz 单声道 wav，不需要云端供应商与模型配置。'
          : '火山音频生成；参考音频可选，可使用 speaker ID，并调节语速、音量和音调；可选返回字幕时间轴。'
  )
  const outSubtitle = output(
    'out-subtitle',
    '字幕时间轴',
    'json',
    '火山在开启字幕时返回的分句时间轴；MiniMax 不产生该输出。',
    { required: false, schema: VOICE_SUBTITLE }
  )

  if (backend === 'volc') {
    return { in: [inText, inAudio], out: [outAudio, outSubtitle] }
  }
  // 本地 IndexTTS：参考音频必填（节点内上传或连线二选一），不产生字幕。
  if (backend === 'indextts') {
    return { in: [inText, inAudio], out: [outAudio] }
  }
  return { in: [inText, inVoice], out: [outAudio] }
}
