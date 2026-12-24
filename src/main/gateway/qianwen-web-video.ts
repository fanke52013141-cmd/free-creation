// 千问创作网页（create.qianwen.com）视频生成适配器。
//
// 协议来源：2026-12-18 在真实登录页面抓包 + 逐模型实测（docs/QIANWEN_WEB_VIDEO_PROVIDER_RESEARCH_2026-12-18.md）。
// 与其它视频供应商不同，这里不直连 HTTP：所有接口都在持有网页登录态的隐藏窗口里
// 以页面上下文 fetch 发出（见 qianwen-web-bridge.ts），消耗的是网页账号的积分额度。
//   1. 素材上传三步：POST aistudio-resource/1/oss_token → PUT OSS → POST /1/oss/callback 换 material_id
//   2. 提交：POST ai-studio-create/api/web/ai/video/function，提示词里用 {image|audio|video:<materialId>} 占位
//   3. 轮询：POST ai-studio-create/api/web/assets/v1/batch/get，status 1=成功 2=处理中 3=失败
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { VideoGenParams } from '../../shared/types'
import type { VideoSubmitInput } from '../../shared/contracts'
import { mimeForExtension } from '../../shared/mime'
import {
  normalizeVideoGenParams,
  videoCapabilitiesFor
} from '../../shared/video-capabilities'
import { qianwenVideoProfile } from '../../shared/qianwen-web-models'
import { GatewayError } from './factory'
import { cliProjectMediaPath } from './cli-project-media'
import { qianwenPageFetch, qianwenPageStamp, type QianwenPageStamp } from './qianwen-web-bridge'
import type { UpstreamState } from './video'
import { emitGatewayEvent } from '../diagnostics/gateway-events'

const QIANWEN_RESOURCE_ORIGIN = 'https://aistudio-resource.qianwen.com'
const QIANWEN_VIDEO_PATH = '/api/web/ai/video/function?biz_id=ai_image&bizSource=createWeb&pr=kkpcweb&fr=win'
const QIANWEN_BATCH_GET_PATH =
  '/api/web/assets/v1/batch/get?biz_id=ai_image&bizSource=createWeb&pr=kkpcweb&fr=win'
const UPLOAD_TIMEOUT_MS = 60_000

type MaterialKind = 'image' | 'video' | 'audio'

interface QianwenResponse<T> {
  code?: number
  msg?: string
  message?: string
  success?: boolean
  data?: T
}

interface OssTokenData {
  host?: string
  endpoint?: string
  bucket?: string
  content_type?: string
  object?: string
  authorization?: string
  oss_headers?: Array<{ key?: string; value?: string }>
}

interface QianwenRecordContent {
  status?: number
  record_id?: string
  task_id?: string
  error?: string
  error_msg?: string
  fail_reason?: string
  extra?: {
    scene?: string
    result_videos?: Array<{ url?: string; cdn_url?: string; download_url?: string }>
  }
}

/** 与网页前端相同：req_id = 毫秒时间戳 + 随机小写字母数字。 */
function requestId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let suffix = ''
  for (let i = 0; i < 12; i++) suffix += alphabet[Math.floor(Math.random() * alphabet.length)]
  return `${Date.now()}${suffix}`
}

function authExpired(): GatewayError {
  return new GatewayError(
    'QIANWEN_AUTH_REQUIRED',
    '千问创作网页登录已失效：请到「模型供应商 → 千问创作（网页额度）」重新扫码登录后再试'
  )
}

async function postQianwen<T>(
  path: string,
  body: unknown,
  context: string,
  failureCode = 'UPSTREAM_ERROR'
): Promise<T> {
  const res = await qianwenPageFetch(path, { body })
  if (res.status === 0) {
    throw new GatewayError(failureCode, `${context}：${res.text.slice(0, 160) || '网络异常'}`)
  }
  let parsed: QianwenResponse<T>
  try {
    parsed = JSON.parse(res.text) as QianwenResponse<T>
  } catch {
    throw new GatewayError(failureCode, `${context}：响应不是有效 JSON（HTTP ${res.status}）`)
  }
  if (parsed?.code === 2007) throw authExpired()
  if (res.status < 200 || res.status >= 300) {
    throw new GatewayError(
      failureCode,
      `${context}：HTTP ${res.status} ${parsed?.msg ?? parsed?.message ?? ''}`.trim()
    )
  }
  if (parsed?.code !== 0) {
    throw new GatewayError(
      failureCode,
      `${context}：${parsed?.msg || parsed?.message || `错误码 ${String(parsed?.code)}`}`
    )
  }
  return parsed.data as T
}

/** 全部请求共用的页面指纹字段；拿不到 browserId 说明隐藏窗口还没进入创作页。 */
async function requireStamp(failureCode: string): Promise<QianwenPageStamp> {
  const stamp = await qianwenPageStamp()
  if (!stamp) {
    throw new GatewayError(
      failureCode,
      '千问创作网页会话尚未就绪：请到「模型供应商 → 千问创作（网页额度）」打开登录窗确认已登录'
    )
  }
  return stamp
}

const FILE_TYPE_BY_EXT: Record<string, string> = {
  '.png': 'PNG',
  '.jpg': 'JPG',
  '.jpeg': 'JPEG',
  '.webp': 'WEBP',
  '.bmp': 'BMP',
  '.wav': 'WAV',
  '.mp3': 'MP3',
  '.m4a': 'M4A',
  '.aac': 'AAC',
  '.ogg': 'OGG',
  '.mp4': 'MP4',
  '.mov': 'MOV',
  '.webm': 'WEBM'
}

interface UploadedMaterial {
  materialId: string
  fileName: string
}

/**
 * 素材上传三步（网页前端同款）：申请 OSS 直传签名 → PUT 二进制 → 回调登记换 material_id。
 * 第 2 步直传 OSS 不需要 Cookie，在主进程用 Node fetch 完成。
 */
async function uploadQianwenMaterial(filePath: string, kind: MaterialKind): Promise<UploadedMaterial> {
  const fileName = basename(filePath)
  const ext = extname(fileName).toLowerCase()
  const mime = mimeForExtension(ext)
  const label = kind === 'image' ? '参考图片' : kind === 'video' ? '参考视频' : '参考音频'
  if (!mime.startsWith(`${kind}/`)) {
    throw new GatewayError('INVALID_INPUT', `${label} ${fileName} 的格式不受支持`)
  }
  const buffer = await readFile(filePath)
  if (!buffer.length) throw new GatewayError('INVALID_INPUT', `${label} ${fileName} 是空文件`)
  const contentMd5 = createHash('md5').update(buffer).digest('base64')
  const entry = `${kind}_refer`

  const tokenReqId = requestId()
  const token = await postQianwen<OssTokenData>(
    `${QIANWEN_RESOURCE_ORIGIN}/1/oss_token?biz_id=ai_image&req_id=${tokenReqId}&uc_param_str=vesvutkpfrcgprospc&pr=kkpcweb&fr=win`,
    {
      file_name: fileName,
      content_type: 'application/octet-stream',
      content_md5: contentMd5,
      size: String(buffer.length),
      file_type: mime,
      entry
    },
    '千问素材上传初始化失败'
  )
  // 只允许向阿里云 OSS 域名直传，避免被伪造响应引到任意地址。
  // 实际下发的 host 形如 https://ai-studio-resource.cn-zhangjiakou.oss.aliyuncs.com
  // （bucket.region.oss.aliyuncs.com），也兼容 oss-cn-xxx 这种带连字符的写法。
  if (
    !token?.host ||
    !/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.oss(-[a-z0-9-]+)?\.aliyuncs\.com$/i.test(token.host) ||
    !token.object ||
    !token.authorization ||
    !token.bucket ||
    !token.endpoint
  ) {
    throw new GatewayError('QIANWEN_PRE_SUBMIT', '千问素材上传失败：签名信息不完整')
  }
  const headers: Record<string, string> = {
    'Content-Type': token.content_type || 'application/octet-stream',
    'Content-MD5': contentMd5,
    Authorization: token.authorization
  }
  for (const header of token.oss_headers ?? []) {
    if (header?.key && typeof header.value === 'string') headers[header.key] = header.value
  }
  let put: Response
  try {
    put = await fetch(
      `${token.host}/${encodeURIComponent(token.object)}?biz_id=ai_image&req_id=${requestId()}&uc_param_str=vesvutkpfrcgprospc&pr=kkpcweb&fr=win`,
      {
        method: 'PUT',
        headers,
        body: buffer,
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
      }
    )
  } catch (error) {
    emitGatewayEvent('qianwen.material_upload_failed', '千问素材上传失败', undefined, {
      level: 'warn',
      status: 'failed',
      phase: 'upload'
    })
    throw new GatewayError(
      'UPSTREAM_ERROR',
      `千问素材上传失败：${(error as Error)?.message?.slice(0, 160) ?? '网络异常'}`
    )
  }
  if (!put.ok) {
    throw new GatewayError('UPSTREAM_ERROR', `千问素材上传失败（OSS HTTP ${put.status}）`)
  }

  const callbackReqId = requestId()
  const registered = await postQianwen<{ material_id?: string }>(
    `${QIANWEN_RESOURCE_ORIGIN}/1/oss/callback?biz_id=ai_image&req_id=${callbackReqId}&uc_param_str=vesvutkpfrcgprospc&pr=kkpcweb&fr=win`,
    {
      object: token.object,
      bucket: token.bucket,
      file_name: fileName,
      file_md5: contentMd5,
      file_type: FILE_TYPE_BY_EXT[ext] ?? ext.replace('.', '').toUpperCase(),
      entry,
      endpoint: token.endpoint,
      force_no_reuse: true
    },
    '千问素材登记失败'
  )
  const materialId = registered?.material_id
  if (!materialId || typeof materialId !== 'string') {
    throw new GatewayError('UPSTREAM_ERROR', '千问素材登记失败：未返回素材标识')
  }
  return { materialId, fileName }
}

/**
 * 把画布里的 @ 引用换成千问接口要求的占位符：
 *   @图N / @图片N → {image:<materialId>}，@视频N → {video:<materialId>}，@音频N → {audio:<materialId>}
 * 多参考模式下这就是网页编辑器提交时的真实格式（mention 节点被序列化为占位符）。
 * 首尾帧模式没有 mention，占位符会换成可读的「首帧 / 尾帧」。
 */
export function qianwenPromptText(
  prompt: string,
  refs: { images: string[]; videos: string[]; audios: string[] },
  frames: boolean
): string {
  return prompt.replace(
    /[@＠](图片|图|视频|音频)\s*(\d{1,3})(?!\d)/g,
    (token, type: string, digits: string) => {
      const n = Number(digits)
      if (type === '音频') {
        if (frames) return token
        const id = refs.audios[n - 1]
        return id ? `{audio:${id}}` : token
      }
      if (type === '视频') {
        if (frames) return token
        const id = refs.videos[n - 1]
        return id ? `{video:${id}}` : token
      }
      const id = refs.images[n - 1]
      if (!id) return token
      return frames ? (n === 1 ? '首帧' : n === 2 ? '尾帧' : token) : `{image:${id}}`
    }
  )
}

function uniqueIds(ids: string[] | undefined): string[] {
  return [...new Set((ids ?? []).filter((id): id is string => typeof id === 'string' && Boolean(id)))]
}

type QianwenMode = 'text' | 'first-frame' | 'first-last-frame' | 'reference'

/**
 * 提交千问视频任务，返回 recordId（作为上游任务号存入 tasks.upstreamTaskId）。
 * 素材在 beforeSend 之前上传（上传不扣积分），扣费提交严格发生在 beforeSend 之后。
 */
export async function submitVideoWithQianwen(
  input: VideoSubmitInput,
  beforeSend?: () => Promise<void>
): Promise<string> {
  const profile = qianwenVideoProfile(input.modelId)
  if (!profile) throw new GatewayError('INVALID_INPUT', '千问创作网页不支持该视频模型')
  const mode = (input.mode ?? 'text') as QianwenMode
  const caps = videoCapabilitiesFor('qianwen-web', input.modelId, { mode })
  const frames = mode === 'first-frame' || mode === 'first-last-frame'
  const params: VideoGenParams = normalizeVideoGenParams(caps, input.params, {
    framesDetermineRatio: Boolean(caps.frameRatioDerived && frames)
  })

  // 素材上传与页面指纹都在扣费提交之前完成：这一段任何失败都还没产生费用，
  // 用 QIANWEN_PRE_SUBMIT 标记，让调用方把真实原因直接展示给用户（而不是「结果未确认」）。
  let wirePrompt = ''
  let wireParams: Record<string, unknown> = {}
  let stamp: QianwenPageStamp
  try {
    const uploaded: { images: string[]; videos: string[]; audios: string[] } = {
      images: [],
      videos: [],
      audios: []
    }
    const attachments: Array<{ type: MaterialKind; materialId: string }> = []
    const upload = async (mediaId: string, kind: MaterialKind): Promise<string> => {
      const label = kind === 'image' ? '参考图片' : kind === 'video' ? '参考视频' : '参考音频'
      const filePath = cliProjectMediaPath(mediaId, kind, input.projectId, label)
      const { materialId } = await uploadQianwenMaterial(filePath, kind)
      return materialId
    }

    if (frames) {
      const frameIds = [input.firstFrameMediaId, ...(mode === 'first-last-frame' ? [input.lastFrameMediaId] : [])]
      if (frameIds.some((id) => !id)) {
        throw new GatewayError(
          'INVALID_INPUT',
          mode === 'first-last-frame' ? '首尾帧模式需要首帧和尾帧两张图片' : '首帧模式需要一张首帧图片'
        )
      }
      for (const mediaId of frameIds as string[]) {
        uploaded.images.push(await upload(mediaId, 'image'))
      }
    } else {
      const images = uniqueIds(input.referenceImageMediaIds)
      const videos = uniqueIds([
        ...(input.referenceVideoMediaIds ?? []),
        ...(input.referenceVideoMediaId ? [input.referenceVideoMediaId] : [])
      ])
      const audios = uniqueIds(input.referenceAudioMediaIds)
      for (const mediaId of images) uploaded.images.push(await upload(mediaId, 'image'))
      for (const mediaId of videos) uploaded.videos.push(await upload(mediaId, 'video'))
      for (const mediaId of audios) uploaded.audios.push(await upload(mediaId, 'audio'))
    }
    // Build attachments and rewrite mentions from the same ordered slots, including frames.
    for (const materialId of uploaded.images) attachments.push({ type: 'image', materialId })
    for (const materialId of uploaded.videos) attachments.push({ type: 'video', materialId })
    for (const materialId of uploaded.audios) attachments.push({ type: 'audio', materialId })

    wirePrompt = qianwenPromptText(input.prompt, uploaded, frames).trim()
    if (!wirePrompt) throw new GatewayError('INVALID_INPUT', '提示词不能为空')
    const ratio = params.ratio ?? caps.defaultRatio
    wireParams = {
      size: frames || !ratio || ratio === 'adaptive' ? 'origin' : ratio,
      resolution: (params.resolution ?? caps.defaultResolution).toUpperCase(),
      duration: params.duration ?? caps.defaultDuration,
      ...(caps.supportsGeneratedAudio ? { audio: params.generateAudio ?? true } : {}),
      // 多参考（含纯文本）：attachmentType 1；首帧 / 首尾帧：attachmentType 0。
      attachmentType: frames ? 0 : 1,
      attachments
    }
    stamp = await requireStamp('UPSTREAM_ERROR')
  } catch (error) {
    if (error instanceof GatewayError && error.code === 'INVALID_INPUT') throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new GatewayError('QIANWEN_PRE_SUBMIT', message)
  }

  const body: Record<string, unknown> = {
    model: profile.id,
    rootModel: profile.id,
    prompt: wirePrompt,
    originPrompt: wirePrompt,
    params: wireParams,
    // 首帧 / 首尾帧与纯文本走 vid_gen；多参考走 multi_ref。
    genMode: !frames && mode === 'reference' ? 'multi_ref' : 'vid_gen',
    fpFrom: null,
    ...stamp
  }

  await beforeSend?.()
  const data = await postQianwen<{ recordId?: string }>(
    QIANWEN_VIDEO_PATH,
    body,
    '千问视频提交失败'
  )
  const recordId = data?.recordId
  if (!recordId || typeof recordId !== 'string') {
    throw new GatewayError('UPSTREAM_ERROR', '千问视频提交失败：未返回任务标识')
  }
  return recordId
}

/** 轮询千问任务记录：1=成功（带 result_videos），2=处理中，3=失败。 */
export async function pollVideoWithQianwen(upstreamId: string): Promise<UpstreamState> {
  const transient = 'QIANWEN_POLL_TRANSIENT'
  const stamp = await requireStamp(transient)
  const data = await postQianwen<{
    list?: Array<{ type?: string; content?: QianwenRecordContent }>
  }>(
    QIANWEN_BATCH_GET_PATH,
    { items: [{ recordId: upstreamId }], req_id: randomUUID(), ...stamp },
    '查询千问视频任务失败',
    transient
  )
  // The paid submission returns a recordId, not a task_id. A single anonymous
  // reply can answer this one-record query; never assign a mixed batch by order.
  const records = Array.isArray(data?.list) ? data.list : []
  const matches = records.filter((row) => row?.content?.record_id === upstreamId)
  const only = records.length === 1 ? records[0]?.content : undefined
  const content = matches.length === 1 ? matches[0].content :
    (only?.record_id == null && only?.task_id == null ? only : undefined)
  if (!content) return { status: 'running' }
  const status = Number(content.status)
  if (status === 1) {
    const videos = content.extra?.result_videos ?? []
    const video = videos.find((item) => typeof item?.url === 'string' && item.url) ??
      videos.find((item) => typeof item?.cdn_url === 'string' && item.cdn_url) ??
      videos.find((item) => typeof item?.download_url === 'string' && item.download_url)
    const url = video?.url || video?.cdn_url || video?.download_url
    if (!url) return { status: 'unknown', error: '千问任务已完成但缺少成片地址' }
    return { status: 'succeeded', url }
  }
  if (status === 3) {
    const reason = [content.error_msg, content.fail_reason, content.error]
      .find((value) => typeof value === 'string' && value.trim())
      ?.trim()
    return {
      status: 'failed',
      error: reason ? `千问创作网页返回失败：${reason}` : '千问创作网页报告生成失败，未提供具体原因'
    }
  }
  return { status: 'running' }
}
