// One run, one immutable submission. No partially imported or stale field is dispatchable.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import type { WorkflowInputGap, FormInput, FormInputValue } from '../engine/workflow-inputs'
import { usePendingInputs, type PendingInputs } from '../stores/workflowInput'
import { PortInputField, type FieldStatus } from './PortInputField'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'

type Entry = { value: FormInputValue | null; status: FieldStatus }
const keyOf = (g: WorkflowInputGap): string => JSON.stringify([g.nodeId, g.port.id])
function blocked(gaps: readonly WorkflowInputGap[], fields: Record<string, Entry>): boolean {
  return gaps.some((g) => {
    if (g.source === 'connected') return false
    const entry = fields[keyOf(g)]
    return (
      entry?.status === 'pending' ||
      entry?.status === 'invalid' ||
      (g.port.required && !entry?.value)
    )
  })
}

function InputsForm({ request }: { request: PendingInputs }): React.JSX.Element {
  const [fields, setFields] = useState<Record<string, Entry>>({})
  const current = useRef(fields),
    finished = useRef(false)
  const labelPrefix = useId()
  const groups = useMemo(() => {
    const map = new Map<string, { nodeId: string; title: string; gaps: WorkflowInputGap[] }>()
    for (const gap of request.gaps) {
      const entry = map.get(gap.nodeId) ?? { nodeId: gap.nodeId, title: gap.title, gaps: [] }
      entry.gaps.push(gap)
      map.set(gap.nodeId, entry)
    }
    return [...map.values()]
  }, [request.gaps])
  const missingRequired = request.gaps.filter((g) => g.port.required && !fields[keyOf(g)]?.value)
  const canSubmit = !blocked(request.gaps, fields)
  const finish = (cancel: boolean): void => {
    if (finished.current || (!cancel && blocked(request.gaps, current.current))) return
    finished.current = true
    if (cancel) {
      request.finish(null)
      return
    }
    const inputs: FormInput[] = request.gaps.flatMap((g) => {
      const v = current.current[keyOf(g)]?.value
      return g.source !== 'connected' && v
        ? [{ nodeId: g.nodeId, portId: g.port.id, value: v }]
        : []
    })
    request.finish(inputs)
  }
  const row = (g: WorkflowInputGap): React.JSX.Element => {
    const key = keyOf(g),
      id = labelPrefix + '-' + request.gaps.indexOf(g)
    return (
      <div key={key} className="workflow-inputs-row">
        <span id={id} className="workflow-inputs-label">
          <span>{g.port.name}</span>
          <em className={g.port.required ? 'is-required' : 'is-optional'}>
            {g.source === 'connected'
              ? '已连线'
              : g.source === 'default'
                ? '有默认值'
                : g.port.required
                  ? '必填'
                  : '可选'}
          </em>
        </span>
        {g.source === 'connected' ? (
          <span className="workflow-input-unsupported">使用上游连线，不在此覆盖</span>
        ) : (
          <div>
            {g.source === 'default' && <small>不填写则沿用默认值</small>}
            <PortInputField
              projectId={request.projectId}
              port={g.port}
              labelId={id}
              value={fields[key]?.value ?? null}
              onChange={(value, status) => {
                if (finished.current) return
                current.current = { ...current.current, [key]: { value, status } }
                setFields(current.current)
              }}
            />
          </div>
        )}
      </div>
    )
  }
  const swallowKeys = (e: KeyboardEvent): void => e.stopPropagation()
  return (
    <ModalShell
      size="m"
      title="补充运行输入"
      onClose={() => finish(true)}
      footer={
        <>
          <button type="button" className={modalBtn('secondary')} onClick={() => finish(true)}>
            取消运行
          </button>
          <button
            type="submit"
            form="workflow-inputs-form"
            className={modalBtn('primary')}
            disabled={!canSubmit}
            title={
              canSubmit
                ? undefined
                : missingRequired.length
                  ? `还有 ${missingRequired.length} 项必填未填写`
                  : '请先处理未完成的输入'
            }
          >
            开始运行
          </button>
        </>
      }
    >
      <form
        id="workflow-inputs-form"
        onSubmit={(e) => {
          e.preventDefault()
          finish(false)
        }}
        onKeyDown={swallowKeys}
      >
        <div className="workflow-inputs-groups scrollbar-hidden">
          {groups.map((group) => {
            const extras = group.gaps.filter((g) => !!g.source)
            return (
              <section key={group.nodeId} className="workflow-inputs-group">
                <header className="workflow-inputs-group-title">
                  {group.title}
                  <span className="workflow-inputs-group-count">{group.gaps.length} 项</span>
                </header>
                {group.gaps.filter((g) => !g.source).map(row)}
                {!!extras.length && (
                  <details className="wf-run-extra">
                    <summary>可选输入与来源（{extras.length}）</summary>
                    {extras.map(row)}
                  </details>
                )}
              </section>
            )
          })}
        </div>
      </form>
    </ModalShell>
  )
}
export function WorkflowInputsDialog(): React.JSX.Element | null {
  const request = usePendingInputs((state) => state.request)
  useEffect(() => () => usePendingInputs.getState().request?.finish(null), [])
  return request
    ? createPortal(<InputsForm key={request.id} request={request} />, document.body)
    : null
}
