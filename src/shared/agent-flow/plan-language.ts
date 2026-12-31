import { SHORT_FILM_GOAL, resolveTemplateIntent } from './plan-recipe-intent'
type TemplateRequest = Parameters<typeof resolveTemplateIntent>[0]
/** Recognise complete, reorderable Chinese clauses, never match from a substring:
 * extra actions, requests to publish, contradictory clauses and missing limits are rejected. */
export function localPlanIntent(input: TemplateRequest): ReturnType<typeof resolveTemplateIntent> {
  const direct = resolveTemplateIntent(input)
  if (direct.ok || !input.goal) return direct
  const chunks = input.goal
    .normalize('NFKC')
    .replace(/\s/gu, '')
    .split(/[，,;；。.!！？?\n]/u)
    .filter(Boolean)
  const shortFilm = [
    /^(?:做|制作|规划)(?:一个|一支)?(?:10|十)秒(?:钟)?(?:的)?短片$/u,
    /^(?:剧本(?:和|跟|与|、)角色|角色(?:和|跟|与|、)剧本)(?:都)?(?:跟我|和我|与我|由我参与)(?:讨论|协作|一起讨论)$/u,
    /^(?:场景(?:和|跟|与|、)道具|道具(?:和|跟|与|、)场景)(?:都)?(?:自动|自动处理|自动生成)$/u,
    /^(?:先|只|先只)(?:出|输出|做|给我)?(?:文字)?分镜(?:文字)?摘要$/u,
    /^(?:别|不要|不)(?:直接)?生成视频$/u
  ]
  if (
    chunks.length === shortFilm.length &&
    shortFilm.every((rule) => chunks.filter((x) => rule.test(x)).length === 1)
  )
    return resolveTemplateIntent({ ...input, goal: SHORT_FILM_GOAL })
  if (
    chunks.length === 2 &&
    chunks.some((x) =>
      /^(?:将|把)?(?:这段|给定|输入的)?文本(?:整理成|总结成|整理为|提炼成)摘要$/u.test(x)
    ) &&
    chunks.some((x) => /^(?:由)?(?:人工|我)(?:确认|审核|审阅)$/u.test(x))
  )
    return resolveTemplateIntent({ ...input, goal: '把文本整理成摘要，人工确认' })
  return direct
}
