/**
 * 千问 AI 平台（原生协议）模型能力验证。
 *
 * 验收标准与生产运行链路一致（不拿 HTTP 200 或 task_id 冒充能力可用）：
 * - speech.synthesize：真实请求非流式合成并下载/解码出非空音频（无系统音色型号临时设计测试音色并在结束后清理）；
 * - voice.design：真实 create_voice，校验返回 voice_id 且 Base64 试听音频可解码；
 * - voice.clone：先用系统音色合成一段普通话样本（产生少量合成计费）→ create_voice →
 *   query_voice 轮询至 OK → 用该克隆音色完成一次语音合成。
 *
 * 所有验证过程中创建的临时 voice_id 都在 finally 中 best-effort 调用 delete_voice 清理，
 * 避免占用账号 1000 个自定义音色配额（复刻与设计共享配额）。
 */
import type {
  ProviderValidationFinding,
  ProviderValidationRequest
} from '@free-creation/model-runtime'
import { randomUUID } from 'node:crypto'
import {
  QIANWEN_CLONE_MAX_BYTES,
  QIANWEN_CUSTOMIZATION_PATH,
  buildQianwenCloneCreateBody,
  buildQianwenDeleteVoiceBody,
  buildQianwenDesignCreateBody,
  buildQianwenQueryVoiceBody,
  buildQianwenSpeechRequest,
  defaultQianwenVoice,
  makeQianwenPrefix,
  parseQianwenCreatedVoice,
  parseQianwenDesignResult,
  parseQianwenSpeechResult,
  parseQianwenVoiceStatus,
  qianwenHasSystemVoice,
  qianwenKnownNonBeijingRegion,
  qianwenServiceUrl,
  qianwenSupportsClone,
  qianwenSupportsDesign,
  qianwenSupportsSpeech
} from '../../shared/qianwen-tts'
import { describeUpstreamHttpError } from '../../shared/upstream-error'
import { emitDomainEvent } from '../diagnostics/ipc-domain-events'

const QIANWEN_CLONE_SAMPLE_TEXT =
  '这是一段用于千问音色复刻连接验收的普通话测试录音。系统将临时合成这段语音并提交音色复刻登记，用来确认当前目标模型的复刻与后续语音合成功能可以正常工作。'

interface JsonPostResult {
  ok: boolean
  status: number
  text: string
  json: Record<string, unknown> | null
}

function failed(message: string, action = '检查千问 API Key、接入地域与模型权限后重试'): ProviderValidationFinding {
  return { status: 'failed', message, action }
}

export async function validateQianwenCapability(
  request: ProviderValidationRequest
): Promise<ProviderValidationFinding> {
  if (request.connection.protocol !== 'qianwen') {
    return {
      status: 'unsupported',
      message: '千问语音验证需要 qianwen 原生协议连接',
      action: '将连接协议设为千问 AI 平台后重试'
    }
  }

  const modelId = request.model.modelId.trim()
  const baseUrl = request.connection.baseUrl
  // ── 提交前预检：unsupported 不计入已发起模型请求 ──
  if (request.operation === 'speech.synthesize') {
    if (!qianwenSupportsSpeech(modelId)) {
      return {
        status: 'unsupported',
        message: `模型 ${modelId || '未填写'} 不在千问非实时语音合成支持范围（实时 live/realtime 模型不在本接口范围）`,
        action: '改用 qwen-audio / cosyvoice 非实时型号或 qwen3-tts-flash'
      }
    }
    if (!defaultQianwenVoice(modelId)) {
      if (!qianwenSupportsDesign(modelId)) {
        return {
          status: 'unsupported',
          message: `${modelId} 不支持系统音色，且不支持临时设计音色辅助验证`,
          action: '先通过「音色复刻」获得自定义音色后使用'
        }
      }
      if (qianwenKnownNonBeijingRegion(baseUrl)) {
        return {
          status: 'unsupported',
          message: `${modelId} 无系统音色，自动验证需在北京地域临时设计测试音色；音色设计官方仅支持华北 2（北京）接入地址`,
          action: '将 Base URL 设为 https://cn-beijing.maas.qianwenaiapi.com/api/v1 后验证（验证后会自动清理临时音色）'
        }
      }
    }
  } else if (request.operation === 'voice.design') {
    if (!qianwenSupportsDesign(modelId)) {
      return {
        status: 'unsupported',
        message: `千问音色设计不支持模型 ${modelId || '未填写'}（cosyvoice-v2、qwen-audio-4-tts、qwen3-tts 不支持音色设计）`,
        action: '选择 qwen-audio-3.1/3.0、cosyvoice-v3.5 或 cosyvoice-v3 系列模型进行音色设计验证'
      }
    }
    if (qianwenKnownNonBeijingRegion(baseUrl)) {
      return {
        status: 'unsupported',
        message: '千问音色设计官方仅支持华北 2（北京）接入地址与 API Key',
        action: '将连接 Base URL 改为 https://cn-beijing.maas.qianwenaiapi.com/api/v1 并使用北京地域密钥'
      }
    }
  } else if (request.operation === 'voice.clone') {
    if (!qianwenSupportsClone(modelId)) {
      return {
        status: 'unsupported',
        message: `千问音色复刻不支持目标模型 ${modelId || '未填写'}`,
        action: '选择 qwen-audio-4-tts、qwen-audio-3.1/3.0 或 cosyvoice-v3.5/v3/v2 作为目标模型'
      }
    }
  } else {
    return {
      status: 'unsupported',
      message: '千问连接仅用于语音合成、音色复刻与音色设计能力验证'
    }
  }

  const headers: Record<string, string> = {
    ...request.connection.headers,
    Authorization: `Bearer ${request.secret}`,
    'Content-Type': 'application/json'
  }
  const diagnostic = {
    connectionId: request.connection.id,
    attributes: { operation: request.operation, modelId: request.model.id }
  }
  emitDomainEvent('model.request.started', '开始千问模型能力验证', diagnostic)

  let createdVoiceId = ''
  let tempCleaned = true
  let outcome: ProviderValidationFinding | undefined

  const signalFor = (timeoutMs: number): AbortSignal =>
    request.signal
      ? AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs)

  const postJson = async (url: string, body: Record<string, unknown>, timeoutMs: number): Promise<JsonPostResult> => {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: signalFor(timeoutMs),
      redirect: 'error'
    })
    const text = await res.text().catch(() => '')
    let json: Record<string, unknown> | null = null
    try {
      const parsed = JSON.parse(text) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed as Record<string, unknown>
    } catch {
      // 非 JSON 体交给下方状态判定处理，绝不把 HTML 当成功
    }
    return { ok: res.ok, status: res.status, text, json }
  }

  const postCustomization = async (body: Record<string, unknown>, timeoutMs: number): Promise<JsonPostResult> =>
    postJson(qianwenServiceUrl(baseUrl, QIANWEN_CUSTOMIZATION_PATH), body, timeoutMs)

  const httpFailure = (res: JsonPostResult, label: string): ProviderValidationFinding => {
    const err = describeUpstreamHttpError(res.status, res.text, label)
    return failed(err.message)
  }

  const fetchAudioFromResponse = async (json: Record<string, unknown> | null, label: string): Promise<{ buf: Buffer | null; finding?: ProviderValidationFinding }> => {
    if (!json) return { buf: null, finding: failed(`${label}：服务端未返回有效 JSON`) }
    const { audioUrl, audioBase64 } = parseQianwenSpeechResult(json)
    if (audioBase64) {
      const buf = Buffer.from(audioBase64, 'base64')
      return buf.length ? { buf } : { buf: null, finding: failed(`${label}：返回的音频 Base64 为空`) }
    }
    if (!audioUrl) {
      const code = typeof json.code === 'string' ? json.code : ''
      return { buf: null, finding: failed(`${label}：未返回音频地址${code ? `（错误码 ${code.slice(0, 40)}）` : ''}`) }
    }
    let parsedUrl: URL
    try {
      parsedUrl = new URL(audioUrl)
    } catch {
      return { buf: null, finding: failed(`${label}：音频 URL 格式无效`) }
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return { buf: null, finding: failed(`${label}：音频 URL 协议无效`) }
    }
    // OSS 签名下载地址绝不携带 Authorization 头，禁止重定向转发凭据。
    const dl = await fetch(audioUrl, {
      method: 'GET',
      signal: signalFor(120_000),
      redirect: 'error'
    })
    if (!dl.ok) return { buf: null, finding: failed(`${label}：音频下载失败（HTTP ${dl.status}）`) }
    const buf = Buffer.from(await dl.arrayBuffer())
    if (!buf.length || buf.length > 100 * 1024 * 1024) {
      return { buf: null, finding: failed(`${label}：下载的音频为空或超过体积上限`) }
    }
    return { buf }
  }

  try {
    if (request.operation === 'speech.synthesize') {
      let voiceId = defaultQianwenVoice(modelId)
      let viaTempDesign = false
      // cosyvoice-v3.5 等无系统音色型号：临时设计一个自定义音色，就绪后用它真实合成，finally 中自动清理。
      if (!voiceId) {
        try {
          const designBody = buildQianwenDesignCreateBody({
            targetModel: modelId,
            voicePrompt: '自然亲切的中文女声，语速适中，吐字清晰，声音温暖。',
            previewText: '各位听众朋友们，大家好，欢迎收听千问语音合成的模型连通性验证音频。',
            prefix: makeQianwenPrefix('vs', randomUUID().replace(/-/g, '')),
            sampleRate: 24000
          })
          await request.beforeSubmit?.()
          const designRes = await postCustomization(designBody, 120_000)
          if (!designRes.ok) {
            outcome = httpFailure(designRes, `临时设计测试音色失败（${modelId} 无系统音色，需先取得测试音色）`)
          } else {
            const parsed = parseQianwenDesignResult(designRes.json)
            if (!parsed.voiceId) {
              outcome = failed('临时设计音色未返回 output.voice_id，未继续合成验证')
            } else {
              createdVoiceId = parsed.voiceId
              viaTempDesign = true
              const startedAt = Date.now()
              let status = ''
              while (Date.now() - startedAt < 60_000) {
                if (status !== '') await new Promise((r) => setTimeout(r, 1500))
                const qRes = await postCustomization(buildQianwenQueryVoiceBody(parsed.voiceId), 30_000)
                if (qRes.ok) {
                  status = parseQianwenVoiceStatus(qRes.json).status
                  if (status === 'OK' || status === 'UNDEPLOYED') break
                } else if (qRes.status >= 400 && qRes.status < 500) {
                  outcome = httpFailure(qRes, '临时设计音色状态查询失败')
                  break
                }
              }
              if (!outcome) {
                if (status !== 'OK') {
                  outcome = failed(`临时设计音色在 60 秒内未就绪（状态 ${status || '未知'}），未冒充验证通过`)
                } else {
                  voiceId = parsed.voiceId
                }
              }
            }
          }
        } catch (error) {
          const code = (error as { code?: string } | null)?.code
          if (code === 'PROVIDER_DRIFTED' || request.signal?.aborted) throw error
          outcome = failed(`临时测试音色准备异常：${error instanceof Error ? error.message : '网络或超时异常'}`)
        }
      }
      if (!outcome && voiceId) {
        let body: ReturnType<typeof buildQianwenSpeechRequest> | undefined
        try {
          body = buildQianwenSpeechRequest({
            baseUrl,
            modelId,
            text: '欢迎使用千问语音合成，这是一次模型连通性验证。',
            voiceId,
            config: { format: 'mp3', qianwenSampleRate: 24000, qianwenVolume: 50, qianwenPitch: 1, speed: 1 }
          })
        } catch (error) {
          outcome = failed(`语音合成参数构造失败：${error instanceof Error ? error.message : '未知错误'}`)
        }
        if (body) {
          await request.beforeSubmit?.()
          const res = await postJson(body.url, body.body, 120_000)
          if (!res.ok) {
            outcome = httpFailure(res, '千问语音合成验证失败')
          } else {
            const { buf, finding } = await fetchAudioFromResponse(res.json, '千问语音合成验证')
            if (finding) outcome = finding
            else if (!buf || buf.length <= 256) outcome = failed('千问语音合成返回音频字节数异常偏少，未确认可用音频')
            else outcome = { status: 'verified', message: viaTempDesign ? `已验证千问非实时语音合成：通过临时设计音色完成真实合成并获取非空音频（模型 ${modelId} 无系统音色，正式使用需填写自定义 voice_id 或连接音色档案）` : '已验证千问非实时语音合成并获取到非空音频文件' }
          }
        }
      }
    } else if (request.operation === 'voice.design') {
      const targetModel = modelId
      const voicePrompt = '自然亲切的中文女声，语速适中，吐字清晰，声音温暖。'
      const previewText = '各位听众朋友们，大家好，欢迎收听千问音色设计的模型验证试听音频。'
      const prefix = makeQianwenPrefix('vd', randomUUID().replace(/-/g, ''))
      let body: Record<string, unknown> | undefined
      try {
        body = buildQianwenDesignCreateBody({ targetModel, voicePrompt, previewText, prefix, sampleRate: 24000 })
      } catch (error) {
        outcome = failed(`音色设计参数校验失败：${error instanceof Error ? error.message : '未知错误'}`)
      }
      if (body && !outcome) {
        await request.beforeSubmit?.()
        const res = await postCustomization(body, 120_000)
        if (!res.ok) {
          outcome = httpFailure(res, '千问音色设计验证失败')
        } else {
          const parsed = parseQianwenDesignResult(res.json)
          if (parsed.voiceId) createdVoiceId = parsed.voiceId
          if (!parsed.voiceId) {
            outcome = failed('千问音色设计未返回 output.voice_id，不能确认音色创建成功')
          } else if (!parsed.previewBase64) {
            outcome = failed('千问音色设计未返回 output.preview_audio.data 试听音频数据')
          } else {
            const audio = Buffer.from(parsed.previewBase64, 'base64')
            if (audio.length <= 64) {
              outcome = failed('千问音色设计返回的试听音频 Base64 解码后为空或过短')
            } else {
              outcome = { status: 'verified', message: '已验证千问音色设计：返回 voice_id 并成功解码 Base64 试听音频' }
            }
          }
        }
      }
    } else {
      // voice.clone：合成样本 → create_voice → 轮询 OK → 用克隆音色合成 → 清理临时音色
      const targetModel = modelId
      const sampleModel = qianwenHasSystemVoice(targetModel) ? targetModel : 'qwen-audio-3.0-tts-flash'
      const sampleVoice = defaultQianwenVoice(sampleModel)
      let sampleReq: ReturnType<typeof buildQianwenSpeechRequest> | undefined
      try {
        sampleReq = buildQianwenSpeechRequest({
          baseUrl,
          modelId: sampleModel,
          text: QIANWEN_CLONE_SAMPLE_TEXT,
          voiceId: sampleVoice,
          config: { format: 'mp3', qianwenSampleRate: 24000, qianwenVolume: 50, qianwenPitch: 1, speed: 1 }
        })
      } catch (error) {
        outcome = failed(`样本合成参数构造失败：${error instanceof Error ? error.message : '未知错误'}`)
      }
      if (sampleReq && !outcome) {
        await request.beforeSubmit?.()
        const sampleRes = await postJson(sampleReq.url, sampleReq.body, 120_000)
        if (!sampleRes.ok) {
          const finding = httpFailure(sampleRes, '临时参考语音合成失败')
          outcome = {
            ...finding,
            message: sampleModel !== targetModel
              ? `${finding.message}（${targetModel} 无系统音色，临时参考样本需调用 ${sampleModel} 合成）`
              : finding.message
          }
        } else {
          const { buf: sampleBuf, finding } = await fetchAudioFromResponse(sampleRes.json, '临时参考语音合成')
          if (finding || !sampleBuf || sampleBuf.length <= 1024 || sampleBuf.length > QIANWEN_CLONE_MAX_BYTES) {
            outcome = finding ?? failed('临时参考语音为空、损坏或超过 10MB，未提交复刻')
          } else {
            const createBody = buildQianwenCloneCreateBody({
              targetModel,
              audioDataUri: `data:audio/mpeg;base64,${sampleBuf.toString('base64')}`,
              prefix: makeQianwenPrefix('vc', randomUUID().replace(/-/g, ''))
            })
            await request.beforeSubmit?.()
            const createRes = await postCustomization(createBody, 120_000)
            if (!createRes.ok) {
              outcome = httpFailure(createRes, '千问音色复刻创建验证失败')
            } else {
              const created = parseQianwenCreatedVoice(createRes.json)
              if (!created.voiceId) {
                outcome = failed('千问音色复刻未返回 output.voice_id，不能确认音色已创建')
              } else {
                createdVoiceId = created.voiceId
                // 轮询 query_voice 直到 OK / UNDEPLOYED / 90s 窗口耗尽
                const startedAt = Date.now()
                let status = ''
                while (Date.now() - startedAt < 90_000) {
                  await new Promise((r) => setTimeout(r, 2000))
                  const qRes = await postCustomization(buildQianwenQueryVoiceBody(created.voiceId), 30_000)
                  if (!qRes.ok) {
                    if (qRes.status >= 400 && qRes.status < 500) {
                      outcome = httpFailure(qRes, '千问音色状态查询失败')
                      break
                    }
                    continue
                  }
                  const st = parseQianwenVoiceStatus(qRes.json)
                  status = st.status
                  if (status === 'OK' || status === 'UNDEPLOYED') break
                }
                if (!outcome) {
                  if (status === 'UNDEPLOYED') {
                    outcome = failed('临时复刻音色审核未通过（UNDEPLOYED），未进入合成验证')
                  } else if (status !== 'OK') {
                    outcome = failed(`临时复刻音色在 90 秒内未就绪（当前状态 ${status || '未知'}），未冒充验证通过`)
                  } else {
                    let synthReq: ReturnType<typeof buildQianwenSpeechRequest> | undefined
                    try {
                      synthReq = buildQianwenSpeechRequest({
                        baseUrl,
                        modelId: targetModel,
                        text: '千问音色复刻验证成功。',
                        voiceId: created.voiceId,
                        config: { format: 'mp3', qianwenSampleRate: 24000, qianwenVolume: 50, qianwenPitch: 1, speed: 1 }
                      })
                    } catch (error) {
                      outcome = failed(`克隆音色合成参数构造失败：${error instanceof Error ? error.message : '未知错误'}`)
                    }
                    if (synthReq && !outcome) {
                      await request.beforeSubmit?.()
                      const synthRes = await postJson(synthReq.url, synthReq.body, 120_000)
                      if (!synthRes.ok) {
                        outcome = httpFailure(synthRes, '克隆音色语音合成验证失败')
                      } else {
                        const { buf: outBuf, finding: outFinding } = await fetchAudioFromResponse(synthRes.json, '克隆音色语音合成验证')
                        if (outFinding) outcome = outFinding
                        else if (!outBuf || outBuf.length <= 256) outcome = failed('克隆音色已就绪，但后续语音合成未返回可用音频')
                        else outcome = { status: 'verified', message: '端到端验证通过：已合成样本、创建复刻音色并在状态就绪后用该音色完成语音合成' }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  } catch (error) {
    const err = error as { code?: string } | null
    if (err?.code === 'PROVIDER_DRIFTED' || request.signal?.aborted) throw error
    outcome = failed(`千问能力验证请求异常：${error instanceof Error ? error.message : '网络或超时异常'}`)
  } finally {
    if (createdVoiceId) {
      try {
        const delRes = await postCustomization(buildQianwenDeleteVoiceBody(createdVoiceId), 20_000)
        tempCleaned = delRes.ok
      } catch {
        tempCleaned = false
      }
    }
  }

  // 清理状态诚实写进回执文案（不改变已取得的端到端验证结论）。
  if (!outcome) outcome = failed('千问验证流程异常结束，未产生结论')
  if (createdVoiceId && outcome.status === 'verified' && tempCleaned) {
    outcome = { ...outcome, message: `${outcome.message}（临时验证音色已自动清理）` }
  } else if (createdVoiceId && !tempCleaned) {
    outcome = { ...outcome, message: `${outcome.message}（注意：临时音色清理未成功，请在千问控制台删除临时音色以免占用自定义音色配额）` }
  }
  const secret = request.secret
  const safeOutcome = secret ? { ...outcome, message: outcome.message.replaceAll(secret, '***') } : outcome
  emitDomainEvent(
    safeOutcome.status === 'verified' ? 'model.request.completed' : 'model.request.failed',
    safeOutcome.status === 'verified' ? '千问模型能力验证通过' : '千问模型能力验证未通过',
    { ...diagnostic, status: safeOutcome.status === 'verified' ? 'success' : 'failed' }
  )
  return safeOutcome
}

