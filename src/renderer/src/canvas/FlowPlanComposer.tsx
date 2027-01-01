import { useEffect, useRef, useState, type JSX } from 'react'
import type { FlowPlanReply, FlowPlanRequest } from '../../../shared/agent-flow/flow-plan'
import { localPlanIntent } from '../../../shared/agent-flow/plan-language'
import { SHORT_FILM_GOAL } from '../../../shared/agent-flow/plan-recipe-intent'

type ModelOption = { id: string; label: string }
const messages: Record<string, string> = {
  PLAN_NEEDS_CLARIFICATION:
    '未匹配到模板。可改选自定义文本任务，或指定受支持的逐步方案；不会自动执行。',
  FLOW_PROJECT_INACTIVE: '请先打开目标项目。',
  WORKSPACE_DISABLED: '此项目未启用环节试稿，已保留原提案。',
  FLOW_PLAN_MODEL_BINDING_REQUIRED: '请选择已验证工具调用的 Agent 模型。',
  FLOW_PLAN_PROCESSING_BINDING_REQUIRED: '请在模型设置中绑定已验证的「AI 处理」模型。',
  FLOW_REVISION_CONFLICT: '预览已变化，请查看画布中最新的方案。'
}
const explain = (code: string): string => messages[code] ?? code
type Receipt = Extract<FlowPlanReply, { ok: true }>
export function FlowPlanComposer({ projectId }: { projectId: string }): JSX.Element {
  const [open, setOpen] = useState(false),
    [goal, setGoal] = useState(''),
    [freeText, setFreeText] = useState(false),
    [role, setRole] = useState<'human' | 'collaborative'>('collaborative')
  const [agents, setAgents] = useState<ModelOption[]>([]),
    [processor, setProcessor] = useState<ModelOption | null>(null)
  const [agent, setAgent] = useState(''),
    [processing, setProcessing] = useState(''),
    [error, setError] = useState(''),
    [pending, setPending] = useState(false)
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const intent = useRef<string | null>(null),
    revision = useRef(0),
    retry = useRef<{ key: string; id: string } | null>(null),
    locked = useRef(false)
  const live = useRef(false)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  useEffect(() => {
    if (!open) return
    let mounted = true
    Promise.all([window.api.models.listDefinitions(), window.api.models.listBindings()])
      .then(([defs, bindings]) => {
        if (!mounted) return
        if (!defs.ok || !bindings.ok) throw Error('无法读取模型设置')
        const enabled = defs.data.filter((m) => m.enabled)
        setAgents(
          enabled
            .filter((m) => m.agentToolCallingValidation?.status === 'verified')
            .map((m) => ({ id: m.id, label: m.name }))
        )
        const b = bindings.data.find(
          (x) =>
            x.featureKey === 'text.process' && x.enabled && x.target.operation === 'text.generate'
        )
        const m = enabled.find(
          (x) =>
            x.id === b?.modelDefinitionId && x.validation['text.generate']?.status === 'verified'
        )
        setProcessor(m ? { id: m.id, label: m.name } : null)
      })
      .catch(() => {
        if (mounted) setError('无法读取模型设置，请重新展开。')
      })
    return () => {
      mounted = false
    }
  }, [open])
  const local = localPlanIntent({ goal })
  const text = freeText || (local.ok && local.recipe === 'text-refinement')
  const submit = async (): Promise<void> => {
    if (locked.current) return
    locked.current = true
    setPending(true)
    setError('')
    try {
      const fields = {
        projectId,
        intentId: (intent.current ??= crypto.randomUUID()),
        expectedPlanRevision: revision.current,
        goal: goal.trim(),
        ...(freeText
          ? {
              outline: {
                version: 1 as const,
                name: '自定义文本协作',
                steps: [
                  {
                    key: 'draft',
                    input: 'source',
                    mode: 'ai-with-human-review' as const,
                    title: '草拟文本',
                    instruction: goal.trim(),
                    completion: '人工审核并采用本轮文本'
                  }
                ]
              }
            }
          : {}),
        ...(!text ? { roleMode: role } : {}),
        specialistModel: agent,
        processingModel: processing,
        inputSource: 'human-at-run',
        maxSteps: 40,
        maxActiveMs: 600000,
        maxParallelTasks: 3
      } as const
      const key = JSON.stringify(fields)
      if (retry.current?.key !== key) retry.current = { key, id: crypto.randomUUID() }
      const request: FlowPlanRequest = { ...fields, requestId: retry.current.id }
      const reply = await window.api.suggestFlowPlan(request)
      if (!live.current) return
      if (!reply.ok) throw Error(explain(reply.error.code))
      if (!reply.data.ok) throw Error(reply.data.issues.map((i) => explain(i.code)).join('；'))
      if (reply.data.state !== 'preview') throw Error('这个方案已经取消或落图，请创建新的方案。')
      revision.current = reply.data.revision
      setReceipt(reply.data)
      retry.current = null
      window.dispatchEvent(new Event('flow-plan-preview-updated'))
    } catch (e) {
      if (live.current) setError(e instanceof Error ? e.message : '无法生成方案。')
    } finally {
      locked.current = false
      if (live.current) setPending(false)
    }
  }
  return (
    <div className="fo-plan">
      <button type="button" className="fo-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
        描述任务建流程
      </button>
      {open && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <fieldset disabled={pending} className="fo-plan-fields">
            <label>
              任务描述
              <textarea
                required
                maxLength={freeText ? 600 : 2048}
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
              />
            </label>
            <div className="fo-plan-options">
              <button
                type="button"
                className="fo-btn"
                onClick={() => {
                  setGoal(SHORT_FILM_GOAL)
                  setFreeText(false)
                }}
              >
                十秒短片
              </button>
              <button
                type="button"
                className="fo-btn"
                onClick={() => {
                  setGoal('把文本整理成摘要，人工确认')
                  setFreeText(false)
                }}
              >
                文本摘要
              </button>
            </div>
            <label>
              <input
                type="checkbox"
                checked={freeText}
                onChange={(e) => setFreeText(e.target.checked)}
              />
              自定义文本任务：只接收本次输入，AI 草拟后由我审核
            </label>
            {!text && (
              <label>
                角色设定
                <select value={role} onChange={(e) => setRole(e.target.value as typeof role)}>
                  <option value="collaborative">人机协作</option>
                  <option value="human">全部由人处理</option>
                </select>
              </label>
            )}
            <label>
              Agent 模型
              <select required value={agent} onChange={(e) => setAgent(e.target.value)}>
                <option value="">选择已验证的模型</option>
                {agents.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              AI 处理模型
              <select required value={processing} onChange={(e) => setProcessing(e.target.value)}>
                <option value="">选择本次使用的绑定</option>
                {processor && <option value={processor.id}>{processor.label}</option>}
              </select>
            </label>
            <button
              type="submit"
              disabled={pending || !goal.trim() || !agent || !processing}
              className="fo-btn"
            >
              {pending ? '正在生成…' : receipt ? '更新方案' : '生成预览'}
            </button>
            {receipt && (
              <button
                type="button"
                className="fo-btn"
                onClick={() => {
                  intent.current = null
                  revision.current = 0
                  retry.current = null
                  setReceipt(null)
                  setError('')
                }}
              >
                另建方案
              </button>
            )}
          </fieldset>
          {error && <p role="alert">{error}</p>}
          {receipt && (
            <div aria-live="polite">
              <strong>方案 v{receipt.revision} · 尚未执行</strong>
              <ol>
                {receipt.stages.map((s) => (
                  <li key={s.id}>
                    <strong>{s.title}</strong>
                    <div>
                      {s.inputs.join('、') || '运行时由人提供'} → {s.output}
                    </div>
                    <div>
                      {s.waitsForHuman ? '需人工参与' : '自动'} ·{' '}
                      {s.cost === 'unknown' ? '运行成本待确认' : '不调用模型'} · {s.completion}
                    </div>
                  </li>
                ))}
              </ol>
              <p>核对后在画布预览中确认或取消；只有确认才会添加节点。</p>
            </div>
          )}
        </form>
      )}
    </div>
  )
}
