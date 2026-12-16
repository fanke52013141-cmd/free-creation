// 同一套时间线混音用于导出和一键识别。音频独立于画面片段的编码，避免每次 AAC
// 启动延迟改变后续片段的时间位置。子进程仍沿用媒体作用域，不自行 spawn。
import { join } from 'node:path'
import { isMediaCancelled, MEDIA_TRANSFORM_CANCELLED } from './cancellation'
import { runFfmpeg } from './ffmpeg-runner'

export interface TimelineAudioSource {
  sourcePath: string
  startMs: number
  durationMs: number
  inMs?: number
  volume?: number
}

const BATCH_SIZE = 16
const SAMPLE_RATE = 48000

function seconds(ms: number): string {
  return (ms / 1000).toFixed(3)
}

/** 用有限输入数的树形混音避免 1500 片段撑爆 Windows 命令行或同时打开过多文件。
 * 中间文件为浮点 PCM，可越过满幅而不削波；只对最终结果限峰，正常音量不变。
 * 每组只覆盖该组最早时间至最晚时间，长前导静音按流生成，不用 adelay 分配整段缓存。
 */
export async function renderTimelineAudio(
  clips: readonly TimelineAudioSource[],
  durationMs: number,
  tempDir: string,
  outputPath: string,
  format: 'stereo' | 'asr'
): Promise<void> {
  let sources = clips.filter((clip) => clip.volume !== 0).sort((a, b) => a.startMs - b.startMs)
  let batch = 0
  while (sources.length > BATCH_SIZE) {
    const next: TimelineAudioSource[] = []
    for (let index = 0; index < sources.length; index += BATCH_SIZE) {
      const slice = sources.slice(index, index + BATCH_SIZE)
      if (slice.length === 1) {
        next.push(slice[0])
        continue
      }
      const startMs = slice[0].startMs
      const endMs = Math.max(...slice.map((track) => track.startMs + track.durationMs))
      const sourcePath = join(tempDir, `audio-batch-${batch++}.nut`)
      await mixBatch(slice, startMs, endMs - startMs, sourcePath, 'intermediate')
      next.push({ sourcePath, startMs, durationMs: endMs - startMs })
    }
    sources = next
  }
  await mixBatch(sources, 0, durationMs, outputPath, format)
}

async function mixBatch(
  sources: TimelineAudioSource[],
  originMs: number,
  durationMs: number,
  path: string,
  format: 'stereo' | 'asr' | 'intermediate'
): Promise<void> {
  if (isMediaCancelled()) throw new Error(MEDIA_TRANSFORM_CANCELLED)
  const args: string[] = []
  const chains: string[] = []
  const labels: string[] = []
  const samples = (ms: number): number => (ms * SAMPLE_RATE) / 1000
  const silent = `anullsrc=r=${SAMPLE_RATE}:cl=stereo`
  sources.forEach((source, index) => {
    const delayMs = source.startMs - originMs
    const volume = source.volume ?? 1
    args.push(
      '-ss',
      seconds(source.inMs ?? 0),
      '-t',
      seconds(source.durationMs),
      '-i',
      source.sourcePath
    )
    const label = `[mix${index}]`
    chains.push(
      `[${index}:a:0]aresample=${SAMPLE_RATE}:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,` +
        `atrim=end_sample=${samples(source.durationMs)},asetpts=N/SR/TB,volume=${volume}` +
        (delayMs ? `[sound${index}]` : label)
    )
    if (delayMs) {
      chains.push(
        `${silent},atrim=end_sample=${samples(delayMs)},aformat=sample_fmts=fltp[lead${index}]`,
        `[lead${index}][sound${index}]concat=n=2:v=0:a=1${label}`
      )
    }
    labels.push(label)
  })
  // 保底静音保证没有原音、音频提前结束或所有轨静音时仍具备精确长度的音轨。
  chains.push(`${silent},atrim=end_sample=${samples(durationMs)},aformat=sample_fmts=fltp[bed]`)
  const mix = labels.length
    ? `[bed]${labels.join('')}amix=inputs=${labels.length + 1}:duration=first:dropout_transition=0:normalize=0,`
    : '[bed]'
  const limiter =
    format !== 'intermediate' && labels.length ? 'alimiter=limit=0.93:level=0:latency=1,' : ''
  chains.push(`${mix}${limiter}atrim=end_sample=${samples(durationMs)},asetpts=N/SR/TB[out]`)
  args.push('-filter_complex', chains.join(';'), '-map', '[out]')
  if (format === 'asr') {
    args.push('-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le')
  } else if (format === 'stereo') {
    args.push('-ar', String(SAMPLE_RATE), '-ac', '2', '-c:a', 'aac', '-b:a', '192k')
  } else {
    args.push('-ar', String(SAMPLE_RATE), '-ac', '2', '-c:a', 'pcm_f32le')
  }
  await runFfmpeg([...args, '-y', path], { totalMs: durationMs })
}
