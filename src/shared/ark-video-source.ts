// 中国方舟正式服务的已核实契约，不向兼容网关、CLI 或同名网页渠道推断能力。
// https://console.volcengine.com/ark/region%3Acn-beijing/docs/seedance-2-5-and-2-6
export type ArkVideoSourceOperation = 'edit' | 'extend'
export const ARK_SOURCE_MODELS = [
  'doubao-seedance-2-6-261215',
  'doubao-seedance-2-5-260628',
  'doubao-seedance-2-5-flash-261115'
] as const
export function arkSourceSupported(spec: string, baseURL: string, model: string): boolean {
  return (
    spec === 'seedance' &&
    baseURL.replace(/\/+$/, '') === 'https://ark.cn-beijing.volces.com/api/v3' &&
    ARK_SOURCE_MODELS.some((id) => id === model)
  )
}
export function sourceOperationIssue(
  spec: string,
  baseURL: string,
  model: string,
  operation: unknown,
  mode: unknown,
  videoCount: number,
  params?: { ratio?: string; duration?: number }
): string | undefined {
  if (operation === undefined) return
  if (operation !== 'edit' && operation !== 'extend') return '未知原片处理方式'
  if (!arkSourceSupported(spec, baseURL, model)) return '当前渠道或模型未接入原片编辑与延长'
  if (mode !== 'reference' || videoCount !== 1) return '原片处理需要在多参考模式连接一段视频'
  if (params?.ratio !== undefined && params.ratio !== 'adaptive')
    return '原片处理的画幅必须跟随原片'
  if (operation === 'edit' && params?.duration !== undefined && params.duration !== -1)
    return '编辑原片的时长必须跟随原片'
  if (
    operation === 'extend' &&
    params?.duration !== undefined &&
    (!Number.isInteger(params.duration) || params.duration < 4 || params.duration > 30)
  )
    return '延长原片的生成时长必须为 4–30 秒'
  return undefined
}
export function sourceDurationIssue(
  operation: ArkVideoSourceOperation,
  durationMs: number
): string | undefined {
  const min = operation === 'edit' ? 4 : 2
  if (!Number.isFinite(durationMs) || durationMs < min * 1000 || durationMs > 30000)
    return `原片时长必须为 ${min}–30 秒`
  return undefined
}
