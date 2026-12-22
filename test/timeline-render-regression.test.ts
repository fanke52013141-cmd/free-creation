// 不以「有输出文件」当验收：读取真实解码帧、音频采样、流时长与帧数。
// 所有素材均由本地 lavfi 生成；没有真实用户数据或外部模型调用。
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_SUBTITLE_STYLE } from '../src/shared/subtitle-layout'
import { renderTimelineAudio } from '../src/main/media/timeline-audio'
import { probeMedia } from '../src/main/media/media-probe'
import {
  composeTimeline,
  type TimelineComposeClip,
  type TimelineComposeInput
} from '../src/main/media/timeline-compose'

import { compileTimelineEditPlan } from '../src/shared/timeline-edit-plan'
import { createEmptyTimeline, readTimelineDocument } from '../src/shared/timeline'
const ready = ['ffmpeg', 'ffprobe'].every(
  (tool) => spawnSync(tool, ['-version'], { stdio: 'ignore' }).status === 0
)
let dir = ''
let red = '',
  green = '',
  blue = '',
  black = '',
  video = '',
  tone = ''
const ff = (...args: string[]): Buffer =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    maxBuffer: 16 << 20
  })
const picture = (sourcePath: string, startMs: number, durationMs: number): TimelineComposeClip => ({
  sourcePath,
  kind: 'image',
  startMs,
  durationMs
})
const sound = (startMs: number, durationMs: number, volume = 1): TimelineComposeClip => ({
  sourcePath: tone,
  kind: 'audio',
  startMs,
  durationMs,
  volume
})
const movie = (startMs: number, durationMs: number, inMs = 0): TimelineComposeClip => ({
  kind: 'video',
  sourcePath: video,
  startMs,
  durationMs,
  inMs,
  sourceDurationMs: 4000
})
const settings = { width: 160, height: 120, frameRate: 30 }

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
})

async function render(
  name: string,
  clips: TimelineComposeClip[],
  extra: Partial<TimelineComposeInput> = {}
) {
  const outputPath = join(dir, name + '.mp4')
  const result = await composeTimeline({ ...settings, outputPath, clips, ...extra })
  if (!result.ok) throw new Error(result.reason)
  return result
}

/** RGB 16×12 小图。测点在色块内部，容忍 YUV 编解码色差。 */
function frames(file: string): string[] {
  const raw = ff(
    '-i',
    file,
    '-vf',
    'scale=16:12',
    '-pix_fmt',
    'rgb24',
    '-fps_mode',
    'passthrough',
    '-f',
    'rawvideo',
    '-'
  )
  const pixels = 16 * 12 * 3
  expect(raw.length % pixels).toBe(0)
  return Array.from({ length: raw.length / pixels }, (_, frame) => {
    const peak = [0, 0, 0]
    for (let i = 0; i < pixels; i++) peak[i % 3] = Math.max(peak[i % 3], raw[frame * pixels + i])
    return ['R', 'G', 'B'].filter((_, channel) => peak[channel] > 50).join('') || 'K'
  })
}

/** 字幕必须用原尺寸、原位置判断，避免对细笔画进行 10 倍缩放后把颜色平均为黑。 */
function subtitleFrames(file: string): string[] {
  const raw = ff('-i', file, '-pix_fmt', 'rgb24', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-')
  const stride = settings.width * settings.height * 3
  expect(raw.length % stride).toBe(0)
  return Array.from({ length: raw.length / stride }, (_, frame) => {
    let topRed = 0
    let bottomGreen = 0
    for (let pixel = 0; pixel < stride; pixel += 3) {
      const offset = frame * stride + pixel
      const red = raw[offset]
      const green = raw[offset + 1]
      if (pixel < stride / 2 && red > 150 && red - green > 80) topRed++
      if (pixel >= stride / 2 && green > 150 && green - red > 80) bottomGreen++
    }
    // 不允许只有偶然噪点就算出现；无字幕的区域不得有任何高色度目标像素。
    expect(topRed === 0 || topRed >= 20, `第 ${frame} 帧上方红字幕像素数${topRed}`).toBe(true)
    expect(
      bottomGreen === 0 || bottomGreen >= 20,
      `第 ${frame} 帧下方绿字幕像素数${bottomGreen}`
    ).toBe(true)
    return (topRed ? 'R' : '') + (bottomGreen ? 'G' : '') || 'K'
  })
}

function samples(file: string, channels = 1, rate = 48000): Float32Array {
  const bytes = ff(
    '-i',
    file,
    '-map',
    '0:a:0',
    '-ar',
    String(rate),
    '-ac',
    String(channels),
    '-f',
    'f32le',
    '-'
  )
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
}

/** 在 100ms 内取指定频率的振幅，区分原音、独立音轨和静音。 */
function level(pcm: Float32Array, startMs: number, hz: number): number {
  let cos = 0
  let sin = 0
  for (let i = startMs * 48; i < startMs * 48 + 4800; i++) {
    cos += pcm[i] * Math.cos((2 * Math.PI * hz * i) / 48000)
    sin += pcm[i] * Math.sin((2 * Math.PI * hz * i) / 48000)
  }
  return Math.hypot(cos, sin) / 2400
}

describe.skipIf(!ready)('轨道线物理输出', () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "timeline-real-'二维-"))
    ;[red, green, blue, black] = ['red', 'lime', 'blue', 'black'].map((color) => {
      const path = join(dir, color + '.png')
      ff('-f', 'lavfi', '-i', `color=c=${color}:s=160x120`, '-frames:v', '1', '-threads', '1', path)
      return path
    })
    video = join(dir, 'base.mp4')
    tone = join(dir, 'tone.wav')
    ff(
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=160x120:r=30:d=2',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=160x120:r=30:d=2',
      '-f',
      'lavfi',
      '-i',
      'sine=f=440:r=48000:d=4',
      '-filter_complex',
      '[0:v][1:v]concat=n=2:v=1:a=0[v]',
      '-map',
      '[v]',
      '-map',
      '2:a',
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      video
    )
    ff('-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=6', '-c:a', 'pcm_s16le', tone)
  }, 60_000)

  it('Agent 标记中段替换，30 帧逐帧确认区间内外，不靠容器时长推断', async () => {
    const doc = createEmptyTimeline()
    const trackId = doc.tracks[0].id
    const base = {...doc, clips:[{id:'c',trackId,kind:'image',mediaId:'red',mediaPath:red,name:'red',inMs:0,startMs:0,durationMs:1000,sourceDurationMs:0,volume:1}]}
    const s = compileTimelineEditPlan(JSON.stringify(base), {version:1,markers:[{action:'replace',clipId:'c',trackId,markerId:'m',startMs:300,endMs:700,sourceInMs:0,mediaId:'green',audio:'mute'}]},new Map([['green',{id:'green',path:green,kind:'image'}]]),()=>undefined)
    const next = readTimelineDocument(JSON.parse(s)); if(!next.ok) throw Error(next.reason)
    const r=await render('agent-markers',next.data.clips.map(c=>picture(c.mediaPath!,c.startMs,c.durationMs)))
    expect(frames(r.outputPath)).toEqual([...Array(9).fill('R'),...Array(12).fill('G'),...Array(9).fill('R')])
  }, 90_000)

  it('遮挡区间替换画面和视频原音；恢复时接续源入点，独立音频不受影响', async () => {
    const result = await render('layer', [movie(0, 3000, 1000), picture(green, 500, 1000)], {
      audioClips: [sound(250, 2500, 0.5)]
    })
    expect(result.durationMs).toBe(3000)
    expect(frames(result.outputPath).join('')).toBe(
      'R'.repeat(15) + 'G'.repeat(30) + 'B'.repeat(45)
    )
    const pcm = samples(result.outputPath)
    expect(level(pcm, 100, 440)).toBeGreaterThan(0.09)
    expect(level(pcm, 700, 440)).toBeLessThan(0.003)
    expect(level(pcm, 1700, 440)).toBeGreaterThan(0.09)
    expect(level(pcm, 100, 880)).toBeLessThan(0.003)
    expect(level(pcm, 700, 880)).toBeCloseTo(0.0625, 2)
    expect(level(pcm, 1700, 880)).toBeCloseTo(0.0625, 2)
    expect(level(pcm, 2800, 880)).toBeLessThan(0.003)
  }, 60_000)

  it('轨道优先级由数组顺序决定，与片段的时间顺序无关', async () => {
    const result = await render('order', [movie(500, 1000), picture(green, 0, 2000)])
    expect(frames(result.outputPath).join('')).toBe('G'.repeat(60))
    expect(level(samples(result.outputPath), 600, 440)).toBeLessThan(0.003)
  }, 60_000)

  it('36 段非整帧图片与 36 段音频分批混合，逐帧位置无累计漂移，最后一段保留', async () => {
    const count = 36
    const fps = 24
    const ms = 139
    const clips = Array.from({ length: count }, (_, i) =>
      picture(i === count - 1 ? green : i % 2 ? blue : red, i * ms, ms)
    )
    const audioClips = clips.map((clip, i) => sound(clip.startMs, clip.durationMs, i % 2 ? 0.5 : 1))
    const result = await render('drift', clips, { frameRate: fps, audioClips })
    const actual = frames(result.outputPath)
    expect(actual.length).toBe(Math.ceil((count * ms * fps) / 1000))
    expect(Math.abs(result.durationMs - count * ms)).toBeLessThanOrEqual(Math.ceil(1000 / fps))
    for (const [index, color] of actual.entries()) {
      const clip = Math.floor((index * 1000) / (fps * ms))
      expect(color, `第 ${index} 帧`).toBe(clip === count - 1 ? 'G' : clip % 2 ? 'B' : 'R')
    }
    const pcm = samples(result.outputPath)
    for (const i of [0, 15, 16, 17, 31, 32, 34, 35]) {
      expect(level(pcm, i * ms + 15, 880)).toBeCloseTo(i % 2 ? 0.0625 : 0.125, 2)
    }
  }, 120_000)

  it('60fps 保留 20ms 空档；静音音频轨仍决定时间长度', async () => {
    const result = await render('gap', [picture(red, 0, 200), picture(green, 220, 180)], {
      frameRate: 60,
      audioClips: [sound(100, 500, 0)]
    })
    expect(result.durationMs).toBe(600)
    expect(frames(result.outputPath).join('')).toBe(
      'R'.repeat(12) + 'KK' + 'G'.repeat(10) + 'K'.repeat(12)
    )
    expect(level(samples(result.outputPath), 150, 880)).toBeLessThan(0.001)
  }, 60_000)

  it('两轨不同色字幕在 60fps 精确出现、重叠、消失，最后一条可超出画面轨', async () => {
    const style = { ...DEFAULT_SUBTITLE_STYLE, fontSize: 160, strokeWidth: 0 }
    const result = await render('subtitles', [picture(black, 0, 500)], {
      frameRate: 60,
      subtitles: [
        {
          startMs: 101,
          endMs: 301,
          text: 'TEST',
          style: { ...style, color: '#FF0000', positionY: 0.25 }
        },
        {
          startMs: 203,
          endMs: 777,
          text: 'TEST',
          style: { ...style, color: '#00FF00', positionY: 0.75 }
        }
      ]
    })
    const marks = subtitleFrames(result.outputPath)
    expect(marks).toEqual([
      ...Array(7).fill('K'),
      ...Array(6).fill('R'),
      ...Array(6).fill('RG'),
      ...Array(28).fill('G')
    ])
    expect(Math.abs(result.durationMs - 777)).toBeLessThan(17)
  }, 60_000)

  it('源长度以真实主流为上限，过期元数据不产生静帧尾；正式导出不静默缩短', async () => {
    const mismatched = { ...movie(0, 3000, 3000), sourceDurationMs: 6000 }
    const short = await render('short', [mismatched])
    expect(short.durationMs).toBe(1000)
    expect(frames(short.outputPath).length).toBe(30)
    const bad = join(dir, 'secret-file.mp4')
    await writeFile(bad, 'private-content')
    for (const clip of [
      mismatched,
      { ...mismatched, inMs: 5000 },
      { ...mismatched, sourcePath: bad }
    ]) {
      const result = await composeTimeline({
        ...settings,
        clips: [clip],
        requireSourceRange: true,
        outputPath: join(dir, 'reject.mp4')
      })
      expect(result.ok).toBe(false)
      if (!result.ok)
        expect(result.reason).not.toMatch(/secret-file|private-content|ffmpeg version/)
    }
    const longSound = join(dir, 'long-sound.mp4')
    ff(
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=160x120:r=30:d=1',
      '-f',
      'lavfi',
      '-i',
      'sine=f=440:r=48000:d=3',
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      longSound
    )
    expect(await probeMedia(longSound, 'primary')).toMatchObject({
      ok: true,
      meta: { durationMs: 1000 }
    })
    expect(await probeMedia(longSound)).toMatchObject({ ok: true, meta: { durationMs: 3000 } })
  }, 60_000)

  it('高电平同相信号混音不再超满幅，识别端毫秒片段不被延长', async () => {
    const loud = join(dir, 'loud.wav')
    ff('-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=1', '-af', 'volume=7', '-c:a', 'pcm_s16le', loud)
    const track = { ...sound(0, 1000), sourcePath: loud }
    const result = await render('peaks', [picture(black, 0, 1000)], { audioClips: [track, track] })
    const peak = samples(result.outputPath, 2).reduce(
      (max, sample) => Math.max(max, Math.abs(sample)),
      0
    )
    expect(peak).toBeGreaterThan(0.8)
    expect(peak).toBeLessThanOrEqual(1)
    const wav = join(dir, 'asr.wav')
    await renderTimelineAudio([sound(100, 25)], 200, dir, wav, 'asr')
    const pcm = samples(wav, 1, 16000)
    expect(pcm.length).toBe(3200)
    expect(pcm.slice(0, 1550).some((v) => Math.abs(v) > 0.002)).toBe(false)
    expect(pcm.slice(1600, 2000).some((v) => Math.abs(v) > 0.05)).toBe(true)
    expect(pcm.slice(2050).some((v) => Math.abs(v) > 0.002)).toBe(false)
  }, 60_000)

  it('MJPEG 录像按视频探测，GIF 按自身时间重复，纵向输出帧率和尺寸正确', async () => {
    const sourcePath = join(dir, 'camera.avi')
    const animation = join(dir, 'loop.gif')
    ff('-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=25:d=1', '-c:v', 'mjpeg', sourcePath)
    ff('-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=25:d=1', '-frames:v', '2', animation)
    expect(await probeMedia(sourcePath, 'primary')).toMatchObject({
      ok: true,
      meta: { kind: 'video', durationMs: 1000 }
    })
    const result = await render(
      'portrait',
      [{ ...movie(0, 500), sourcePath, sourceDurationMs: 1000 }, picture(animation, 500, 500)],
      { width: 108, height: 192, frameRate: 25 }
    )
    expect(await probeMedia(result.outputPath)).toMatchObject({
      ok: true,
      meta: { kind: 'video', durationMs: 1000, width: 108, height: 192, fps: 25 }
    })
    expect(frames(result.outputPath)).toHaveLength(25)
  }, 60_000)
})
