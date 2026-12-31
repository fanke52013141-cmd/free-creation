/** No project histories, model handles, source bodies, provider or persistence ports.
 * This local path is for explicit built-in recipes / exact covered goal forms only.
 * Unmatched text (including extra instructions) must not silently run a similar template.
 */
export const BUILTIN_PLAN_RECIPES = ['short-film-summary', 'text-refinement'] as const
type Recipe = (typeof BUILTIN_PLAN_RECIPES)[number]
type Participation = 'autonomous' | 'collaborative' | 'human'
type Input =
  { stage: string; port: string; field: string } | { slot: 'creativeBrief' | 'textSource' }
type Step = {
  id: string
  target: string
  kind: 'agent' | 'capability' | 'human-task'
  participation: Participation
  decider: 'human' | 'none'
  consumes: Input[]
  output: string
  complete: string
  cost: 'unknown' | 'none'
}
export const SHORT_FILM_GOAL =
  '做 10 秒短片，剧本和角色跟我讨论，场景和道具自动，先出分镜摘要，别生成视频'
const canonical = (s: string): string =>
  s
    .normalize('NFKC')
    .trim()
    .replace(/[，、。,.;；\s]/gu, '')
type Request = { goal?: string; recipe?: Recipe; roleMode?: 'collaborative' | 'human' }
/** An editable *business intention*. Never a FlowGraph, model response, or authorization to run. */
export function resolveTemplateIntent(request: Request):
  | { ok: false; code: 'PLAN_NEEDS_CLARIFICATION' }
  | {
      ok: true
      recipe: Recipe
      steps: Step[]
      generatesMedia: false
    } {
  const goal = request.goal ? canonical(request.goal) : ''
  const known =
    goal === canonical(SHORT_FILM_GOAL)
      ? 'short-film-summary'
      : goal === canonical('把文本整理成摘要，人工确认')
        ? 'text-refinement'
        : undefined
  if ((goal && !known) || (known && request.recipe && request.recipe !== known))
    return { ok: false, code: 'PLAN_NEEDS_CLARIFICATION' }
  const recipe = request.recipe ?? known
  if (
    !recipe ||
    !BUILTIN_PLAN_RECIPES.includes(recipe) ||
    (request.roleMode &&
      (recipe !== 'short-film-summary' || !['human', 'collaborative'].includes(request.roleMode)))
  )
    return { ok: false, code: 'PLAN_NEEDS_CLARIFICATION' }
  const role = request.roleMode ?? 'collaborative'
  const stage = (
    id: string,
    target: string,
    kind: Step['kind'],
    participation: Participation,
    consumes: Input[],
    output: string,
    complete: string
  ): Step => ({
    id,
    target,
    kind,
    participation,
    decider: participation === 'collaborative' ? 'human' : 'none',
    consumes,
    output,
    complete,
    cost: kind === 'human-task' ? 'none' : 'unknown'
  })
  if (recipe === 'text-refinement')
    return {
      ok: true,
      recipe,
      generatesMedia: false,
      steps: [
        stage(
          'source',
          '选择本次要整理的文本',
          'human-task',
          'human',
          [{ slot: 'textSource' }],
          'out-text',
          '人工提交本次输入'
        ),
        stage(
          'summary',
          '生成可审阅摘要',
          'agent',
          'collaborative',
          [{ stage: 'source', port: 'out-text', field: 'text' }],
          'out-text',
          '人采用本轮摘要'
        )
      ]
    }
  return {
    ok: true,
    recipe,
    generatesMedia: false,
    steps: [
      stage(
        'script',
        '讨论十秒短片剧本',
        'agent',
        'collaborative',
        [{ slot: 'creativeBrief' }],
        'out-json',
        '人采用含角色、场景和道具字段的剧本卡'
      ),
      ...(['role', 'scene', 'prop'] as const).map((id) =>
        stage(
          id,
          { role: '角色设定', scene: '场景设定', prop: '道具设定' }[id],
          id === 'role' && role === 'human' ? 'human-task' : 'agent',
          id === 'role' ? role : 'autonomous',
          [{ stage: 'script', port: 'out-json', field: 'proposal.' + id }],
          'out-text',
          id === 'role'
            ? role === 'human'
              ? '人提交角色设定'
              : '人采用角色设定'
            : '交付该阶段文字设定'
        )
      ),
      stage(
        'board',
        '汇总分镜文字摘要，不生成视频',
        'capability',
        'autonomous',
        ['role', 'scene', 'prop'].map((stage) => ({ stage, port: 'out-text', field: 'text' })),
        'out-json',
        '全部三个正式设定齐备，输出文字摘要'
      )
    ]
  }
}
