import { reasoningParameters } from '../../shared/model-reasoning'
import { chatControls, type ChatCheck } from '@free-creation/model-contracts'
import { isRelayImageBase, isRelayImageModel } from '../../shared/relay-image'
import { requestRelayPng } from '../gateway/relay-image'
import { isToapisImageBase, isToapisImageModel, isToapisImageRoute } from '../../shared/toapis-image'
import { buildToapisImageBody, fetchToapisResult, toapisDeliveredUrl } from '../gateway/toapis-image-spec'
import { arkAudioEndpoint, buildArkAudioBody, arkArtifacts } from '../gateway/seed-audio-ark'
import { ARK_AUDIO_MODEL } from '../../shared/speech'
import type { ModelDefinition, ModelOperation } from '@free-creation/model-contracts'
import type {
  ProviderAdapter,
  ProviderValidationFinding,
  ProviderValidationRequest
} from '@free-creation/model-runtime'
import { emitDomainEvent } from '../diagnostics/ipc-domain-events'
import { emitGatewayEvent, ensureRequestId } from '../diagnostics/gateway-events'
import { randomUUID } from 'node:crypto'
import { DEFAULT_SPEECH_CONFIG } from '../../shared/speech'
import {
  DEFAULT_TTS_CONFIG,
  MINIMAX_CLONE_MAX_BYTES,
  MINIMAX_VOICE_CLONE_MODELS
} from '../../shared/tts'
import type { ProviderConfig } from '../../shared/types'
import { boundedBytes, decodeImageDataUrl, verifiedImage, extractFirstImageValue, receiptId, receiptState, isFailure, isComplete } from '../gateway/image-protocol'
import { assertMatchingId, opaqueId, parseProtocolJson } from '../gateway/protocol-ids'
import { glmRequestBody } from '../gateway/glm-request'
import { buildSeedanceRequestBody, seedanceTasksUrl, buildMiniMaxH3RequestBody, minimaxApiUrl } from '../gateway/video'
import { isSeedanceGatewayProxy, normalizeVideoGenParams, videoCapabilitiesFor } from '../../shared/video-capabilities'
import { buildVolcSpeechBody, buildMiniMaxAsyncTtsBody, generateMiniMaxAsyncAudioBuffer } from '../gateway/audio'
import { buildVoiceCloneBody } from '../gateway/voice'
import { generateImage, streamText, type ModelMessage } from 'ai'
import { createCatalogChatModel, createCatalogImageModel } from '../gateway/factory'
import { imageCapabilitiesFor } from '../../shared/image-capabilities'

type JsonRecord = Record<string, unknown>

const trimUrl = (value: string): string => value.replace(/\/+$/, '')
const isGlm53TextModel = (request: ProviderValidationRequest): boolean =>
  request.operation === 'text.generate' && /^glm-5\.3(?:-flash)?$/i.test(request.model.modelId)
const isToapisImageValidation = (request: ProviderValidationRequest): boolean =>
  (request.operation === 'image.generate' || request.operation === 'image.edit') &&
  isToapisImageRoute(request.connection.protocol, request.connection.baseUrl, request.model.modelId)

// Small, opaque, solid-red PNG. A successful HTTP status alone cannot prove image understanding.
const VISION_PROBE_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAAAvSURBVFiF7c4xAQAwDIAwNv+eWxl9ggHypqbD/uUcAAAAAAAAAAAAAAAAAACgagEw4wI+0ujnJgAAAABJRU5ErkJggg=='
const VISION_PROBE_QUESTION =
  'What is the main color of this image? Reply with only the English color name.'
const AUDIO_PROBE_QUESTION =
  'Does the attached audio contain a steady audible tone or silence? Reply with exactly tone or silence.'
const IMAGE_AUDIO_PROBE_QUESTION =
  'What is the main color of the image and does the attached audio contain a steady audible tone or silence? Reply with exactly two words: the English color name, then tone or silence.'
const exactProbeAnswer = (answer: string, vision: boolean, audio: boolean): boolean => {
  // A refusal such as “I cannot see the image; it might be red”, or “not red”,
  // must never be promoted to verified image input. The synthetic challenge
  // proves only this sample and protocol, not general perceptual quality.
  const normalized = answer.trim().replace(/[.。]$/, '').trim().replace(/\s+/g, ' ').toLowerCase()
  return vision && audio ? /^(?:red|红色?) tone$/u.test(normalized)
    : vision ? /^(?:red|红色?)$/u.test(normalized)
    : audio ? normalized === 'tone' : Boolean(normalized)
}
const AUDIO_PROBE_WAV = (() => {
  const sampleRate = 16000
  const sampleCount = sampleRate / 2
  const bytes = Buffer.alloc(44 + sampleCount * 2)
  bytes.write('RIFF', 0, 'ascii')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8, 'ascii')
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(sampleRate, 24)
  bytes.writeUInt32LE(sampleRate * 2, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36, 'ascii')
  bytes.writeUInt32LE(sampleCount * 2, 40)
  for (let index = 0; index < sampleCount; index++)
    bytes.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * index) / sampleRate) * 10000), 44 + index * 2)
  return bytes.toString('base64')
})()

function wantsImageInput(model: ModelDefinition, operation: ModelOperation): boolean {
  return (
    operation === 'text.generate' &&
    model.capabilities.some(
      (capability) =>
        capability.operation === operation && capability.acceptedAssetKinds.includes('image')
    )
  )
}

function wantsAudioInput(model: ModelDefinition, operation: ModelOperation): boolean {
  return (
    operation === 'text.generate' &&
    model.capabilities.some(
      (capability) =>
        capability.operation === operation && capability.acceptedAssetKinds.includes('audio')
    )
  )
}

function authHeaders(request: ProviderValidationRequest): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...request.connection.headers
  }
  // Native Volcengine TTS uses a different scheme; all other supported providers accept Bearer.
  if (request.connection.protocol === 'volcengine' && request.operation !== 'text.generate' && !(request.operation === 'speech.synthesize' && request.model.modelId === ARK_AUDIO_MODEL)) {
    headers['X-Api-Key'] = request.secret
    if (request.operation === 'speech.synthesize') headers['X-Api-Request-Id'] = randomUUID()
  }
  else headers.Authorization = 'Bearer ' + request.secret
  return headers
}

function bodyFor(operation: ModelOperation, model: ModelDefinition): JsonRecord | null {
  switch (operation) {
    case 'text.generate':
      return {
        model: model.modelId,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        max_tokens: 1
      }
    case 'text.embed':
      return { model: model.modelId, input: 'validation' }
    case 'image.edit':
      return { model: model.modelId, prompt: 'Change the red square to blue.', n: 1, response_format: 'url' }
    case 'image.generate':
      return { model: model.modelId, prompt: 'A single blue dot on a white background.', n: 1 }
    case 'video.generate':
      return { model: model.modelId, prompt: 'A one-second plain blue screen.' }
    case 'speech.synthesize':
      return { model: model.modelId, input: '验证', voice: 'default', text: '验证' }
    case 'voice.design':
      return { prompt: '中性、清晰的普通话播音员。', preview_text: '这是一次模型调用验证。' }
    // Clone/transcribe require a user-owned media input. Treating an empty request as a proof
    // would be dishonest, so the UI must validate these with a supplied asset in the feature flow.
    case 'voice.clone':
    case 'speech.transcribe':
      return null
    default:
      return null
  }
}

function pathFor(operation: ModelOperation, protocol: string): string | null {
  if (protocol === 'minimax') {
    if (operation === 'text.generate') return '/chat/completions'
    if (operation === 'video.generate') return '/v2/video_generation'
    if (operation === 'speech.synthesize') return '/v1/t2a_async_v2'
    if (operation === 'voice.design') return '/v1/voice_design'
    return null
  }
  if (protocol === 'volcengine' && operation === 'speech.synthesize') return '/api/v3/tts/create'
  if (protocol === 'volcengine' && operation === 'speech.transcribe')
    return '/api/v3/auc/bigmodel/recognize/flash'
  if (protocol === 'toapis' && (operation === 'image.generate' || operation === 'image.edit'))
    return '/images/generations'
  switch (operation) {
    case 'text.generate':
      return '/chat/completions'
    case 'text.embed':
      return '/embeddings'
    case 'image.generate':
      return '/images/generations'
    case 'speech.synthesize':
      return '/audio/speech'
    case 'speech.transcribe':
      return '/audio/transcriptions'
    default:
      return null
  }
}

function canProbeChat(request: ProviderValidationRequest, check: ChatCheck): boolean {
  const capability = request.model.capabilities.find(item => item.operation === 'text.generate')
  const controls = chatControls(capability)
  if (check === 'text') return true
  if (check === 'image' || check === 'audio') return capability?.acceptedAssetKinds.includes(check) === true
  if (check === 'streaming') return capability?.streaming === true
  if (check === 'structured') return controls?.structuredOutput === true
  return controls?.reasoningEfforts.includes(check) === true
}

async function requestFor(request: ProviderValidationRequest): Promise<{ url: string; body: JsonRecord } | null> {
  // Do not infer video protocol from an endpoint ID or a model name. The user's
  // explicit Seedance connection uses the same Ark or gateway path/body as the node.
  if (request.connection.protocol === 'seedance' || (request.connection.protocol === 'minimax' && request.operation === 'video.generate')) {
    if (request.operation !== 'video.generate') return null
    const p: ProviderConfig = {
      id: request.connection.id, name: request.connection.name, specId: request.connection.protocol,
      baseURL: request.connection.baseUrl, apiKey: request.secret,
      models: [], createdAt: 0
    }
    const caps = videoCapabilitiesFor(p.specId, request.model.modelId, { gatewayProxy: isSeedanceGatewayProxy(p.specId,p.baseURL), mode:'text' })
    if (!caps.modes.includes('text')) return null
    const input = {
      projectId:'model-validation', nodeId:'model-validation', providerId:p.id,
      modelId:request.model.modelId, mode:'text' as const, prompt:'A stationary plain blue screen.',
      params:normalizeVideoGenParams(caps,{generateAudio:false})
    }
    return p.specId === 'seedance'
      ? {url:seedanceTasksUrl(p),body:await buildSeedanceRequestBody(p,input)}
      : {url:minimaxApiUrl(p,'/v2/video_generation'),body:await buildMiniMaxH3RequestBody(input)}

  }
  if (request.connection.protocol === 'volcengine' && request.operation === 'speech.synthesize' && request.model.modelId !== ARK_AUDIO_MODEL) {
    if (request.model.modelId !== 'seed-audio-1.0') return null
    // The v3 native TTS is synchronous JSON/Base64, not OpenAI /audio/speech.
    return {
      url:trimUrl(request.connection.baseUrl)+'/api/v3/tts/create',
      body:buildVolcSpeechBody({modelId:request.model.modelId,text:'验证',voiceId:''},
        {...DEFAULT_SPEECH_CONFIG,backend:'volc',modelId:request.model.modelId,format:'wav'})
    }
  }
  if (request.operation === 'speech.synthesize' && request.model.modelId === ARK_AUDIO_MODEL) {
    if (request.connection.protocol !== 'volcengine') return null
    return { url: arkAudioEndpoint(request.connection.baseUrl),
      body: buildArkAudioBody('验证', DEFAULT_SPEECH_CONFIG, '', []) }
  }
  const vision = request.chatCheck ? request.chatCheck === 'image' : wantsImageInput(request.model, request.operation)
  const audio = request.chatCheck ? request.chatCheck === 'audio' : wantsAudioInput(request.model, request.operation)
  // The desktop chat gateway currently sends OpenAI-compatible messages. Do not certify a
  // native protocol's vision route until its normal execution route accepts the same payload.
  if (
    (vision || audio) &&
    !['openai', 'openai-compatible', 'openrouter', 'custom'].includes(request.connection.protocol)
  )
    return null
  if (request.connection.protocol === 'minimax' && request.operation === 'speech.synthesize') {
    const config = { ...DEFAULT_SPEECH_CONFIG, modelId: request.model.modelId }
    return {
      url: `${trimUrl(request.connection.baseUrl)}/v1/t2a_async_v2`,
      body: buildMiniMaxAsyncTtsBody(
        { modelId: request.model.modelId, text: '这是一次模型验证。', voiceId: '' },
        config
      )
    }
  }
  const body = bodyFor(request.operation, request.model)
  if (!body) return null
  // Normal desktop text execution uses the OpenAI-compatible SDK. A successful
  // native probe (Google generateContent / Anthropic messages) cannot certify it.
  if (['google', 'anthropic'].includes(request.connection.protocol)) return null
  const path = pathFor(request.operation, request.connection.protocol)
  if ((vision || audio) && path) {
    const content: JsonRecord[] = [
      {
        type: 'text',
        text: [
          vision ? VISION_PROBE_QUESTION : '',
          audio ? AUDIO_PROBE_QUESTION : ''
        ].filter(Boolean).join(' ')
      },
      ...(vision
        ? [
            {
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${VISION_PROBE_PNG}` }
            }
          ]
        : []),
      ...(audio
        ? [
            {
              type: 'input_audio',
              input_audio: { data: AUDIO_PROBE_WAV, format: 'wav' }
            }
          ]
        : [])
    ]
    return {
      url: `${trimUrl(request.connection.baseUrl)}${path}`,
      body: {
        model: request.model.modelId,
        messages: [{ role: 'user', content }],
        max_tokens: 64
      }
    }
  }
  const check = request.chatCheck
  if (check) {
    body.max_tokens = Math.min(chatControls(request.model.capabilities.find(item => item.operation === 'text.generate'))?.maxOutputTokens ?? 256, 256)
    body.stream = check === 'streaming'
    if (check === 'structured') {
      body.response_format = { type: 'json_object' }
      body.messages = [{ role: 'user', content: 'Reply with a JSON object with the key ok set to true.' }]
    }
    if (check === 'off' || check === 'low' || check === 'medium' || check === 'high' || check === 'xhigh')
      Object.assign(body, reasoningParameters(request.model.modelId, check))
  }
  return path ? { url: `${trimUrl(request.connection.baseUrl)}${path}`, body } : null
}

/** Validate actual audio data, not the mere presence of a Base64 field. */
function isNonemptyWave(bytes: Buffer): boolean {
  if(bytes.length<44 || bytes.toString('ascii',0,4)!=='RIFF' || bytes.toString('ascii',8,12)!=='WAVE') return false
  const limit=bytes.readUInt32LE(4)+8
  if(limit>bytes.length || limit<44) return false
  let format=false, data=false
  for(let cursor=12;cursor+8<=limit;){
    const id=bytes.toString('ascii',cursor,cursor+4), size=bytes.readUInt32LE(cursor+4)
    const end=cursor+8+size
    if(end>limit)return false
    if(id==='fmt '&&size>=16)format=true
    if(id==='data'&&size>0)data=true
    cursor=end+(size%2)
  }
  return format&&data

}

function responseObject(body: string): JsonRecord {
  try { return parseProtocolJson(body) ?? {} } catch { return {} }
}

function responseText(body: string): string {
  let payload: JsonRecord
  try {
    payload = JSON.parse(body) as JsonRecord
  } catch {
    return ''
  }
  const choice = (payload.choices as JsonRecord[] | undefined)?.[0]
  const content = (choice?.message as JsonRecord | undefined)?.content
  if (typeof content === 'string') return content
  return Array.isArray(content)
    ? content
        .map((part: JsonRecord) => part.text)
        .filter((part: unknown): part is string => typeof part === 'string')
        .join(' ')
    : ''
}

function responseMessage(status: number, body: string): ProviderValidationFinding {
  let payload: JsonRecord | undefined
  try {
    payload = parseProtocolJson(body)
  } catch {
    // Do not accept a 2xx HTML maintenance page as a successful probe.
  }
  const upstream = payload?.error ?? payload?.message ?? payload?.base_resp
  const detail =
    typeof upstream === 'string' ? upstream : upstream ? JSON.stringify(upstream).slice(0, 240) : ''
  const baseResp = payload?.base_resp
  if (typeof baseResp === 'object' && baseResp !== null) {
    const code = Number((baseResp as JsonRecord).status_code)
    const message = (baseResp as JsonRecord).status_msg
    if (code !== 0) {
      const reason = typeof message === 'string' && message.trim() ? message : `错误码 ${code}`
      return {
        status: 'failed',
        message: `MiniMax 返回业务错误（${reason}）`,
        action:
          code === 1004 ? '检查 MiniMax API Key 和账号调用权限' : '检查模型 ID、账号权限和请求参数'
      }
    }
  }
  if (status >= 200 && status < 300) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || isFailure(receiptState(payload)))
      return { status: 'failed', message: '上游未返回有效业务回执，无法确认此能力' }
    return { status: 'verified', message: '上游已受理该模型的实际验证请求' }
  }
  if (status === 401 || status === 403)
    return {
      status: 'failed',
      message: `鉴权或模型权限被拒绝（HTTP ${status}${detail ? `：${detail}` : ''}）`,
      action: '检查 API Key 和该模型的调用权限'
    }
  if (status === 404)
    return {
      status: 'failed',
      message: '验证端点不存在（HTTP 404）',
      action: '检查 Base URL、协议类型或为自定义协议配置验证端点'
    }
  return {
    status: 'failed',
    message: `上游拒绝验证请求（HTTP ${status}${detail ? `：${detail}` : ''}）`,
    action: '检查模型 ID、请求能力和供应商参数'
  }
}

/** Match ToAPIS production task submission, including exact-origin image
 * models saved using a generic compatible connection. Validation does not
 * poll a queued task or submit another paid request. A queue receipt proves
 * acceptance only; final image retrieval belongs to a generation run. */
async function validateToapisImage(
  request: ProviderValidationRequest
): Promise<ProviderValidationFinding> {
  const timeout = AbortSignal.timeout(90_000)
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout
  const base = trimUrl(request.connection.baseUrl)
  const strict = isToapisImageBase(base) && isToapisImageModel(request.model.modelId)
  const failed = (message: string): ProviderValidationFinding => ({ status: 'failed', message })
  const noReceipt = failed('模型未返回有效的图片结果或明确的任务受理状态，不能确认此能力')
  const blockedResponse = (status: number): ProviderValidationFinding =>
    failed('ToAPIS 验证请求失败（HTTP ' + status + '），未自动重试')
  const references = new Set<string>()
  try {
    const referenceUrls: string[] = []
    if (request.operation === 'image.edit') {
      const form = new FormData()
      form.append('file', new Blob([new Uint8Array(Buffer.from(VISION_PROBE_PNG, 'base64'))],
        { type: 'image/png' }), 'probe.png')
      const headers = new Headers(authHeaders(request))
      headers.delete('content-type')
      const diagnostic = {
        connectionId: request.connection.id,
        attributes: { operation: request.operation, modelId: request.model.id }
      }
      emitDomainEvent('model.request.started', '开始验证图片编辑参考图上传', diagnostic)
      try {
        signal.throwIfAborted()
        await request.beforeSubmit?.()
        const upload = await fetch(base + '/uploads/images', {
          method: 'POST', headers, body: form, signal, redirect: 'error'
        })
        if (!upload.ok) {
          await upload.body?.cancel().catch(() => {})
          return blockedResponse(upload.status)
        }
        const uploaded = parseProtocolJson((await boundedBytes(upload, 1024 * 1024)).toString('utf8'))
        const url = extractFirstImageValue(uploaded)
        if (!url || !/^https?:\/\//i.test(url) || url.includes(request.secret))
          return failed('测试参考图上传失败，未发起图片编辑')
        if (strict) {
          const parsed = new URL(url)
          if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash)
            return failed('测试参考图未返回安全 HTTPS 地址，未发起图片编辑')
        }
        references.add(url)
        referenceUrls.push(url)
      } finally {
        if (references.size)
          emitDomainEvent('model.request.completed', '测试参考图已上传', { ...diagnostic, status: 'success' })
        else
          emitDomainEvent('model.request.failed', '测试参考图未上传', { ...diagnostic, status: 'failed' })
      }
    }
    const body = buildToapisImageBody({
      modelId: request.model.modelId,
      prompt: request.operation === 'image.edit'
        ? 'Change the red square to blue.'
        : 'A single blue dot on a white background.',
      size: '1:1',
      resolution: '1k',
      referenceUrls
    })
    signal.throwIfAborted()
    await request.beforeSubmit?.()
    const response = await fetch(base + '/images/generations', {
      method: 'POST',
      headers: authHeaders(request),
      body: JSON.stringify(body),
      signal, redirect: 'error'
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      return blockedResponse(response.status)
    }
    const payload = parseProtocolJson((await boundedBytes(response, 96 * 1024 * 1024)).toString('utf8'))
    signal.throwIfAborted()
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return noReceipt
    const state = receiptState(payload)
    // ToAPIS wrappers may also expose per-item failure in an array. Never
    // accept a failed receipt merely because a task ID was returned.
    const nestedResult = payload.result && typeof payload.result === 'object' && !Array.isArray(payload.result)
      ? payload.result as JsonRecord : {}
    const items = [
      ...(Array.isArray(payload.data) ? payload.data : []),
      ...(Array.isArray(nestedResult.data) ? nestedResult.data : [])
    ]
    if (isFailure(state) || isFailure(receiptState(nestedResult)) ||
      items.some(item => item && typeof item === 'object' && isFailure(receiptState(item as JsonRecord))))
      return failed('ToAPIS 返回任务失败状态，未自动重试')
    const taskId = receiptId(payload)
    if (taskId) {
      assertMatchingId(payload, taskId)
      if (payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data))
        assertMatchingId(payload.data as JsonRecord, taskId)
      if (taskId.includes(request.secret)) return noReceipt
      const queued = ['pending', 'queued', 'in_progress']
      const nested = payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
        ? payload.data as JsonRecord : {}
      if (queued.includes(state) && [payload.status, nested.status].every(value =>
        value === undefined || value === null ||
        (typeof value === 'string' &&
          (queued.includes(value.trim().toLowerCase()) || isComplete(value.trim().toLowerCase())))))
        return { status: 'verified', message: '上游已受理并返回任务号，未验证最终产物和下载' }
    }
    if ((state && !isComplete(state)) || (!state && taskId)) return noReceipt
    const url = strict ? toapisDeliveredUrl(payload, references) : extractFirstImageValue(payload, references)
    const b64 = (payload.data as JsonRecord[] | undefined)?.[0]?.b64_json
    if (!strict && typeof b64 === 'string') {
      await decodeImageDataUrl('data:image/png;base64,' + b64)
      return { status: 'verified', message: '已收到并解码实际图片结果' }
    }
    if (!url) return noReceipt
    if (url.startsWith('data:image/')) {
      await decodeImageDataUrl(url)
      return { status: 'verified', message: '已收到并解码实际图片结果' }
    }
    if (strict) {
      await fetchToapisResult(url, request.secret, signal, fetch)
      return { status: 'verified', message: '已收到并下载解码实际图片结果' }
    }
    return URL.canParse(url)
      ? { status: 'verified', message: '已收到图片结果；远端地址未做下载验证' }
      : noReceipt
  } catch {
    return failed(signal.aborted
      ? 'ToAPIS 验证等待超时或已取消，未自动重试'
      : 'ToAPIS 验证请求或结果校验失败，未自动重试')
  }
}

/** Validate text and declared multimodal input against the same compatible SSE transport as
 * the production chat/Pi node. Non-stream success cannot prove streaming works;
 * a one-token response cap can also strand reasoning models before their answer.
 * Never treat reasoning alone as text or replay with another transport. Compatible
 * media review uses the same SDK file parts; specialized media-generation protocols
 * (speech, video, image) remain unchanged. */
async function validateCompatibleText(
  request: ProviderValidationRequest,
  signal: AbortSignal,
  vision: boolean,
  audio: boolean
): Promise<ProviderValidationFinding> {
  let status: number | undefined
  let dispatched = false
  const failed = (message: string): ProviderValidationFinding => ({ status: 'failed', message })
  const transportFailure = (): ProviderValidationFinding => {
    if (signal.aborted)
      return failed(request.signal?.aborted ? '模型验证已取消' : '模型验证超过 90 秒，未自动重试')
    if (status === 401 || status === 403)
      return failed('鉴权或模型权限被拒绝（HTTP ' + status + '）')
    if (status === 404)
      return failed('验证端点不存在（HTTP 404），请检查模型 ID 与 API 地址')
    if (status && status >= 300)
      return failed('供应商拒绝模型验证请求（HTTP ' + status + '），未自动重试')
    return failed('模型流式验证请求未完成，未自动重试')
  }
  try {
    const model = createCatalogChatModel({
      connectionId: request.connection.id,
      baseURL: trimUrl(request.connection.baseUrl),
      apiKey: request.secret,
      headers: request.connection.headers,
      modelId: request.model.modelId
    }, async (url, init) => {
      signal.throwIfAborted()
      if (dispatched) throw new Error('duplicate probe')
      await request.beforeSubmit?.()
      dispatched = true
      const response = await fetch(url, init)
      status = response.status
      return response
    })
    const messages: ModelMessage[] = [{
      role: 'user',
      content: vision || audio ? [
        { type: 'text', text: vision && audio ? IMAGE_AUDIO_PROBE_QUESTION : vision ? VISION_PROBE_QUESTION : AUDIO_PROBE_QUESTION },
        ...(vision ? [{ type: 'file' as const, data: Buffer.from(VISION_PROBE_PNG, 'base64'), mediaType: 'image/png' }] : []),
        ...(audio ? [{ type: 'file' as const, data: Buffer.from(AUDIO_PROBE_WAV, 'base64'), mediaType: 'audio/wav' }] : [])
      ] : 'Reply with OK.'
    }]
    const result = streamText({
      model,
      messages,
      maxOutputTokens: Math.min(512, chatControls(request.model.capabilities.find(item => item.operation === 'text.generate'))?.maxOutputTokens ?? 512),
      maxRetries: 0,
      abortSignal: signal,
      onError: (): void => {}
    })
    let complete = false
    let answer = ''
    for await (const part of result.fullStream) {
      signal.throwIfAborted()
      if (part.type === 'error' || part.type === 'abort' || part.type === 'tool-error')
        return transportFailure()
      if (part.type === 'text-delta') answer += part.text
      if (part.type === 'finish') {
        if (part.finishReason === 'length')
          return failed('模型验证输出被截断，不能确认模型已返回完整正文')
        complete = part.finishReason === 'stop'
      }
    }
    signal.throwIfAborted()
    if (!complete) return failed('未收到完整的模型流式响应，不能确认验证通过')
    if (!answer.trim()) answer = await result.text
    if (!answer.trim()) return failed('模型未返回可用正文，不能确认此能力已通过验证')
    if ((vision || audio) && !exactProbeAnswer(answer, vision, audio))
      return {
        ...failed(vision && audio ? '模型未正确识别完整的图片和音频联合测试' : vision ? '图片请求已返回，但模型未正确识别测试图片' : '音频请求已返回，但模型未正确识别测试音调'),
        action: '检查模型是否支持对应媒体输入及当前连接的多模态请求格式'
      }
    return { status: 'verified', message: vision && audio ? '模型已在流式响应中识别测试图片和测试音调' : vision ? '模型已在流式响应中正确识别测试图片' : audio ? '模型已在流式响应中正确识别测试音调' : '模型已完成流式验证并返回非空正文' }
  } catch {
    // Never persist upstream errors/probe payloads, reasoning or credentials.
    return transportFailure()
  }
}

/** OpenAI-compatible P图 uses the actual production AI SDK multipart path.
 * No project media or upload helper is involved; this disposable test proves
 * the request and a decodable returned image, not artistic quality. */
async function validateCompatibleImageEdit(request: ProviderValidationRequest): Promise<ProviderValidationFinding> {
  const fixture = Buffer.from(VISION_PROBE_PNG, 'base64')
  const caps = imageCapabilitiesFor('relay', request.model.modelId, { hasReferences: true })
  const timeout = AbortSignal.timeout(caps.syncWaitTimeoutMs ?? 240_000)
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout
  const noReceipt = {
    status: 'failed' as const,
    message: '上游未返回可解码的单张图片编辑结果，不能确认此能力',
    action: '检查图片编辑接口是否支持 OpenAI Images multipart，并返回实际图片数据'
  }
  const diagnostic = { requestId: ensureRequestId(undefined), correlationMissing: true }
  const attributes = { operation: 'image.edit' }
  let startedAt: number | undefined
  let verified = false
  try {
    const model = createCatalogImageModel({
      connectionId: request.connection.id,
      baseURL: request.connection.baseUrl, apiKey: request.secret,
      headers: request.connection.headers, modelId: request.model.modelId
    }, async (input, init) => {
      signal.throwIfAborted()
      await request.beforeSubmit?.()
      // Keep the production redirect guard and a second explicit safeguard at
      // the transport. Validate the raw envelope before the SDK strips fields.
      startedAt = performance.now()
      emitGatewayEvent('model.request.started', '开始验证图片编辑请求', diagnostic, { attributes })
      const response = await fetch(input, { ...init, redirect: 'error' })
      if (!response.ok) return response
      const bytes = await boundedBytes(response, 16 * 1024 * 1024)
      const payload = parseJsonRecord(bytes.toString('utf8'))
      if (!payload) throw new Error('INVALID_IMAGE_EDIT_RECEIPT')
      const state = receiptState(payload)
      const data = payload.data
      if ((state && !isComplete(state)) || !Array.isArray(data) || data.length !== 1 ||
          typeof data[0]?.b64_json !== 'string' || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data[0].b64_json))
        throw new Error('INVALID_IMAGE_EDIT_RECEIPT')
      return new Response(new Uint8Array(bytes), { status: response.status, headers: response.headers })
    })
    const result = await generateImage({
      model, prompt: { text: 'Change the red square to blue.', images: [fixture, fixture] },
      n: 1, size: '1024x1024', maxRetries: 0, abortSignal: signal
    })
    if (result.images.length !== 1) return noReceipt
    const output = result.images[0]
    await verifiedImage(Buffer.from(output.uint8Array), output.mediaType)
    verified = true
    return { status: 'verified', message: '已收到并解码图片编辑结果（未评估编辑效果）' }
  } catch (error) {
    // Do not persist arbitrary upstream error bodies (including echoed keys).
    if (signal.aborted)
      return { status: 'failed', message: '图片编辑验证已取消或超时；请核对供应商是否已受理，避免重复计费' }
    const status = (error as { statusCode?: number } | null)?.statusCode
    if (status === 401 || status === 403 || status === 404) return responseMessage(status, '')
    return noReceipt
  } finally {
    // Only actual outbound attempts have a terminal event; never attach the
    // upstream response, URL, credentials or thrown error to diagnostics.
    if (startedAt !== undefined)
      emitGatewayEvent(verified ? 'model.request.completed' : 'model.request.failed',
        verified ? '图片编辑验证请求完成' : '图片编辑验证请求未通过', diagnostic, {
          attributes, status: verified ? 'success' : 'failed',
          durationMs: Math.max(0, Math.round(performance.now() - startedAt))
        })
  }
}

/**
 * A deliberately small HTTP adapter for documented OpenAI-style, ToAPIs, MiniMax and Volcengine
 * routes. HTTP success is necessary but not sufficient: validate each operation's receipt.
 */
export class HttpValidationAdapter implements ProviderAdapter {
  readonly id = 'http'

  supports(operation: ModelOperation, model: ModelDefinition): boolean {
    const declared = model.capabilities.some((capability) => capability.operation === operation)
    if (operation === 'voice.clone') return declared
    return declared && bodyFor(operation, model) !== null
  }

  async validate(request: ProviderValidationRequest): Promise<ProviderValidationFinding> {
    if (isRelayImageBase(request.connection.baseUrl)) {
      if (request.operation !== 'image.generate' || !isRelayImageModel(request.model.modelId) ||
        request.model.capabilities.some(c => c.operation === 'image.generate' && c.acceptedAssetKinds.length))
        return { status: 'unsupported', message: '该连接只提供已列出的五款文生图模型，不支持参考图、文本或编辑' }
      const png = await requestRelayPng({ model:request.model.modelId, prompt: 'One blue ceramic cup on white, no lettering.',
        size: '1024x1024', apiKey:request.secret, signal:request.signal, fetcher:async (input, init) => {
          await request.beforeSubmit?.()
          return fetch(input, init)
        } })
      return { status: 'verified', message: `已验证文生图并解码 ${png.readUInt32BE(16)} × ${png.readUInt32BE(20)} PNG` }
    }
    if (isToapisImageValidation(request)) return validateToapisImage(request)
    if (request.operation === 'image.edit' &&
        ['openai', 'openai-compatible', 'custom'].includes(request.connection.protocol))
      return validateCompatibleImageEdit(request)
    if (request.operation === 'voice.clone') return validateMiniMaxVoiceClone(request)
    if (
      wantsImageInput(request.model, request.operation) &&
      !['openai', 'openai-compatible', 'openrouter', 'custom'].includes(request.connection.protocol)
    ) {
      return {
        status: 'unsupported',
        message: '当前桌面调用链尚未支持此连接协议的识图请求',
        action: '使用已验证的 OpenAI 兼容连接，或先实现该协议的正式调用适配'
      }
    }
    if (
      wantsAudioInput(request.model, request.operation) &&
      !['openai', 'openai-compatible', 'openrouter', 'custom'].includes(request.connection.protocol)
    ) {
      return {
        status: 'unsupported',
        message: '当前桌面调用链尚未支持此连接协议的音频输入请求',
        action: '使用已验证的 OpenAI 兼容连接，或先实现该协议的正式调用适配'
      }
    }
    if (['google', 'anthropic'].includes(request.connection.protocol)) return {
      status: 'unsupported', message: '正式调用只支持 OpenAI 兼容协议，不能用原生协议响应证明可用',
      action: '请使用同一供应商提供的 OpenAI 兼容连接'
    }
    if (request.chatCheck && !canProbeChat(request, request.chatCheck))
      return { status: 'unsupported', message: '请先在模型设置中启用这项能力' }
    const outgoing = await requestFor(request)
    if (!outgoing)
      return {
        status: 'unsupported',
        message: '此能力必须携带用户素材或自定义验证请求，不能用空请求证明可调用',
        action: '在对应功能中上传素材后执行验证'
      }
    const timeout = AbortSignal.timeout(90_000)
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout
    const explicitSseInput = !!request.chatCheck && ['text', 'image', 'audio'].includes(request.chatCheck) &&
      request.model.capabilities.some(cap => cap.operation === 'text.generate' && cap.streaming)
    if ((!request.chatCheck || explicitSseInput) && request.operation === 'text.generate' &&
        (['openai', 'openai-compatible', 'openrouter', 'custom'].includes(request.connection.protocol) ||
          isGlm53TextModel(request)))
      return validateCompatibleText(request, signal,
        request.chatCheck ? request.chatCheck === 'image' : wantsImageInput(request.model, request.operation),
        request.chatCheck ? request.chatCheck === 'audio' : wantsAudioInput(request.model, request.operation))
    // Defense in depth: the raw fallback is never proof of a declared media
    // input. Any newly introduced transport must explicitly implement a
    // production-shaped media probe before it can receive verification.
    if (!request.chatCheck && (wantsImageInput(request.model, request.operation) || wantsAudioInput(request.model, request.operation)))
      return { status: 'unsupported', message: '此连接未实现对应媒体输入的正式验证请求' }
    signal.throwIfAborted()
    const bodyWithPolicy = glmRequestBody(outgoing.url, outgoing.body)
    if (request.chatCheck === 'off' && bodyWithPolicy !== outgoing.body)
      return { status: 'unsupported', message: '此连接的 GLM 模型始终使用思考模式' }
    // A one-token probe cannot establish a usable reply from an always-thinking model.
    if (bodyWithPolicy !== outgoing.body) bodyWithPolicy.max_tokens = Math.min(256, chatControls(request.model.capabilities.find(cap => cap.operation === 'text.generate'))?.maxOutputTokens ?? 256)
    await request.beforeSubmit?.()
    const response = await fetch(outgoing.url, {
      method: 'POST',
      headers: authHeaders(request),
      body: JSON.stringify(bodyWithPolicy),
      signal, redirect: 'error'
    })
    if (response.ok && request.operation === 'speech.synthesize' && request.connection.protocol !== 'volcengine' && request.model.modelId !== ARK_AUDIO_MODEL &&
        response.headers.get('content-type')?.toLowerCase().startsWith('audio/')) {
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.length > 12 && (/^(ID3|RIFF|OggS|fLaC)/.test(bytes.toString('ascii', 0, 4)) ||
          (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0))) return { status: 'verified', message: '已收到实际音频响应' }
      return { status: 'failed', message: '未收到可用音频' }
    }
    const body = await response.text().catch(() => '')
    if (request.chatCheck === 'streaming') {
      const streaming = response.ok && response.headers.get('content-type')?.includes('text/event-stream') &&
        body.split(/\r?\n/).some(line => {
          if (!line.startsWith('data:') || line.slice(5).trim() === '[DONE]') return false
          const choice = (responseObject(line.slice(5)).choices as JsonRecord[] | undefined)?.[0]
          const text = (choice?.delta as JsonRecord | undefined)?.content
          return typeof text === 'string' && text.trim().length > 0
        })
      return streaming ? { status: 'verified', message: '已收到流式文本分片' } : { status: 'failed', message: '未收到可用的流式文本分片' }
    }
    const finding = responseMessage(response.status, body)
    if (finding.status !== 'verified') {
      if (!request.chatCheck) return finding
      return { status: 'failed', message: `供应商未完成该检测（HTTP ${response.status}）` }
    }
    const payload = parseProtocolJson(body)
    const state = receiptState(payload)
    const noReceipt = { status: 'failed' as const, message: '模型未返回有效的操作结果或任务号，不能确认此能力' }
    const accepted = { status: 'verified' as const, message: '上游已受理并返回任务号，未验证最终产物和下载' }
    if (request.operation === 'image.generate' || request.operation === 'image.edit') {
      if (state && !isComplete(state)) return noReceipt
      const url = extractFirstImageValue(payload)
      const b64 = (payload.data as JsonRecord[] | undefined)?.[0]?.b64_json
      if (url?.startsWith('data:') || typeof b64 === 'string') {
        try { await decodeImageDataUrl(url ?? 'data:image/png;base64,' + String(b64)) } catch { return noReceipt }
      } else if (!url || !URL.canParse(url)) return noReceipt
      return { status: 'verified', message: '已收到图片结果；远端地址未做下载验证' }
    }
    if (request.operation === 'speech.synthesize' && request.model.modelId === ARK_AUDIO_MODEL) {
      try { arkArtifacts(payload) } catch { return noReceipt }
      return { status: 'verified', message:'已收到方舟音频地址，未验证下载或音质' }
    }
    if (request.connection.protocol === 'seedance' && request.operation === 'video.generate')
      return opaqueId(payload.id) ? accepted : noReceipt
    if (request.connection.protocol === 'volcengine' && request.operation === 'speech.synthesize' && request.model.modelId === 'seed-audio-1.0') {
      if ((payload.code !== undefined && payload.code !== 0) || typeof payload.audio !== 'string' ||
          !isNonemptyWave(Buffer.from(payload.audio,'base64'))) return noReceipt
      return {status:'verified',message:'已收到并验证火山语音合成返回的 WAV 音频'}
    }
    if (request.operation === 'video.generate' || request.operation === 'speech.synthesize')
      return opaqueId(payload.task_id ?? payload.taskId ?? payload.id) ? accepted : noReceipt
    if (request.operation === 'voice.design')
      return opaqueId(payload.voice_id) ? { status: 'verified', message: '已收到音色标识' } : noReceipt
    if (request.operation === 'text.embed') {
      const embedding = (payload.data as JsonRecord[] | undefined)?.[0]?.embedding
      return Array.isArray(embedding) && embedding.length && embedding.every(Number.isFinite)
        ? { status: 'verified', message: '已收到向量结果' } : noReceipt
    }
    const answer = responseText(body)
    if (!answer.trim()) return { status: 'failed', message: '模型未返回可用正文，不能确认此能力已通过验证' }
    if (request.chatCheck === 'structured')
      return responseObject(answer).ok === true
        ? { status: 'verified', message: '已收到符合要求的 JSON 对象' } : noReceipt
    if (request.chatCheck === 'image')
      return /^(?:red|红色?)[.!。]?$/iu.test(answer.trim())
        ? { status: 'verified', message: '模型已正确识别测试图片' } : noReceipt
    if (request.chatCheck === 'audio')
      return /^tone[.!]?$/iu.test(answer.trim())
        ? { status: 'verified', message: '模型已正确识别测试音调' } : noReceipt
    if (request.chatCheck)
      return { status: 'verified', message: request.chatCheck === 'text' ? '已收到文本' : '该思考参数已被接口接受并返回正文' }
    return { status: 'verified', message: '模型已返回非空文本' }
  }
}

const CLONE_VALIDATION_TEXT =
  '这是一段用于 MiniMax 语音克隆连接验收的系统测试语音。系统会临时合成这段普通话，再上传并登记测试音色，用来确认当前模型的语音生成和克隆接口可以正常使用。这里不包含真人录音，也不会把测试音频保存到本地项目。'

function parseJsonRecord(body: string): JsonRecord | null {
  try {
    const value = JSON.parse(body) as unknown
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as JsonRecord)
      : null
  } catch {
    return null
  }
}

function safeFinding(
  finding: ProviderValidationFinding,
  secret: string
): ProviderValidationFinding {
  return secret ? { ...finding, message: finding.message.replaceAll(secret, '***') } : finding
}

function stageFinding(
  finding: ProviderValidationFinding,
  stage: string,
  secret: string
): ProviderValidationFinding {
  return safeFinding({ ...finding, message: `${stage}：${finding.message}` }, secret)
}

async function validateMiniMaxVoiceClone(
  request: ProviderValidationRequest
): Promise<ProviderValidationFinding> {
  try {
    return await runMiniMaxVoiceCloneValidation(request)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return safeFinding(
      {
        status: 'failed',
        message: `语音克隆端到端验证失败：${detail}`,
        action: '检查 MiniMax API Key、账号权限和网络后重试'
      },
      request.secret
    )
  }
}

async function runMiniMaxVoiceCloneValidation(
  request: ProviderValidationRequest
): Promise<ProviderValidationFinding> {
  if (request.connection.protocol !== 'minimax') {
    return {
      status: 'unsupported',
      message: '语音克隆端到端验证目前要求 MiniMax 原生协议',
      action: '将连接类型设为 MiniMax 后重试'
    }
  }
  if (!MINIMAX_VOICE_CLONE_MODELS.includes(request.model.modelId)) {
    return {
      status: 'unsupported',
      message: `MiniMax 语音克隆不支持模型 ${request.model.modelId}`,
      action:
        '选择 speech-2.8-hd、speech-2.8-turbo、speech-2.6-hd、speech-2.6-turbo、speech-02-hd、speech-02-turbo、speech-01-hd 或 speech-01-turbo'
    }
  }

  const base = trimUrl(request.connection.baseUrl)
  const provider: ProviderConfig = {
    id: request.connection.id,
    name: request.connection.name,
    specId: 'minimax',
    baseURL: request.connection.baseUrl,
    apiKey: request.secret,
    models: [{ id: request.model.modelId, modality: 'audio' }],
    createdAt: Date.now()
  }
  const headers = {
    ...request.connection.headers,
    Authorization: `Bearer ${request.secret}`,
    'Content-Type': 'application/json'
  }
  const fetchSignal = (): AbortSignal => request.signal ?? AbortSignal.timeout(120_000)
  const synthesized = await generateMiniMaxAsyncAudioBuffer(provider, {
    modelId: request.model.modelId,
    text: CLONE_VALIDATION_TEXT,
    voiceId: 'male-qn-qingse',
    config: {
      ...DEFAULT_SPEECH_CONFIG,
      providerId: request.connection.id,
      modelId: request.model.modelId,
      format: 'mp3'
    }
  })
  const audio = synthesized.audio
  if (!audio.length || audio.length > MINIMAX_CLONE_MAX_BYTES) {
    return {
      status: 'failed',
      message: '合成临时测试语音失败：返回音频为空或超过 20 MB',
      action: '检查 MiniMax 模型和服务商返回的音频格式'
    }
  }

  const form = new FormData()
  form.set('purpose', 'voice_clone')
  form.set(
    'file',
    new Blob([new Uint8Array(audio)], { type: 'audio/mpeg' }),
    'canvas-clone-validation.mp3'
  )
  const uploadHeaders = { ...request.connection.headers, Authorization: `Bearer ${request.secret}` }
  delete uploadHeaders['Content-Type']
  await request.beforeSubmit?.()
  const uploadResponse = await fetch(`${base}/v1/files/upload`, {
    method: 'POST',
    headers: uploadHeaders,
    body: form,
    signal: fetchSignal()
  })
  const uploadBody = await uploadResponse.text().catch(() => '')
  const uploadFinding = responseMessage(uploadResponse.status, uploadBody)
  if (uploadFinding.status !== 'verified') {
    return stageFinding(uploadFinding, '上传临时测试语音失败', request.secret)
  }
  const uploadedFile = parseProtocolJson(uploadBody)?.file
  const rawFileId =
    typeof uploadedFile === 'object' && uploadedFile !== null
      ? (uploadedFile as JsonRecord).file_id
      : undefined
  const fileId = opaqueId(rawFileId)
  if (!fileId || !/^[1-9]\d*$/.test(fileId)) {
    return {
      status: 'failed',
      message: '上传临时测试语音失败：MiniMax 未返回有效的 file_id',
      action: '检查 MiniMax 文件上传权限和服务商响应'
    }
  }

  const voiceId = `canvas-check-${randomUUID()}`
  const cloneConfig = { ...DEFAULT_TTS_CONFIG, modelId: request.model.modelId }
  await request.beforeSubmit?.()
  const cloneResponse = await fetch(`${base}/v1/voice_clone`, {
    method: 'POST',
    headers,
    body: JSON.stringify(buildVoiceCloneBody(fileId, voiceId, cloneConfig)),
    signal: fetchSignal()
  })
  const cloneBody = await cloneResponse.text().catch(() => '')
  const cloneFinding = responseMessage(cloneResponse.status, cloneBody)
  if (cloneFinding.status !== 'verified') {
    return stageFinding(cloneFinding, 'MiniMax 语音克隆失败', request.secret)
  }
  const clonePayload = parseJsonRecord(cloneBody)
  const cloneBaseResp = clonePayload?.base_resp
  if (
    typeof cloneBaseResp !== 'object' ||
    cloneBaseResp === null ||
    (cloneBaseResp as JsonRecord).status_code !== 0
  ) {
    return {
      status: 'failed',
      message: 'MiniMax 语音克隆失败：服务端未返回成功登记回执',
      action: '检查 MiniMax 账号的语音克隆权限和服务商响应'
    }
  }
  if (clonePayload?.input_sensitive === true) {
    return {
      status: 'failed',
      message: 'MiniMax 拒绝登记测试音色：测试语音被判定为敏感内容',
      action: '稍后重试；测试语音不会保存到本地'
    }
  }
  const clonedSpeech = await generateMiniMaxAsyncAudioBuffer(provider, {
    modelId: request.model.modelId,
    text: 'MiniMax 语音克隆验证成功。',
    voiceId,
    config: {
      ...DEFAULT_SPEECH_CONFIG,
      providerId: request.connection.id,
      modelId: request.model.modelId,
      format: 'mp3'
    }
  })
  if (!clonedSpeech.audio.length) {
    return {
      status: 'failed',
      message: '克隆音色已登记，但后续语音合成没有返回音频',
      action: '检查 MiniMax 异步语音合成权限和模型设置'
    }
  }

  return {
    status: 'verified',
    message: '端到端验证通过：已合成测试语音、登记临时音色，并用该音色完成后续合成'
  }
}
