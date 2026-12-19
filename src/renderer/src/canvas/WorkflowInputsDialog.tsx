// 运行前按节点分组补充全部缺失输入。2026-11-21 弹窗统一：原生 <dialog> 并入
// ModalShell；关闭通道（Esc/遮罩/右上 X/取消按钮）统一走 request.finish(null)。
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import type { WorkflowInput } from '@shared/agent-access/run-ops'
import type { WorkflowInputGap } from '../engine/workflow-inputs'
import { usePendingInputs, type PendingInputs } from '../stores/workflowInput'
import { PortInputField, type FieldStatus } from './PortInputField'
import { ModalShell } from '../components/ModalShell'
import { modalBtn } from '../components/modal-btn'

type InputValue = WorkflowInput['value']
type Entry = { value: InputValue | null; status: FieldStatus }
const keyOf = (nodeId: string, portId: string): string => JSON.stringify([nodeId, portId])
const blocked = (gaps: readonly WorkflowInputGap[], entries: Record<string, Entry>): boolean =>
  gaps.some((gap) => {
    const e = entries[keyOf(gap.nodeId, gap.port.id)]
    return e?.status === 'pending' || e?.status === 'invalid' || (gap.port.required && !e?.value)
  })

function InputsForm({ request }: { request: PendingInputs }): React.JSX.Element {
  const [fields, setFields] = useState<Record<string, Entry>>({})
  const current = useRef(fields)
  const finished = useRef(false)
  const cancel = (): void => {
    if (finished.current) return
    finished.current = true
    request.finish(null)
  }

  // 按节点分组，保持缺口顺序。
  const groups = useMemo(() => {
    const map = new Map<string, { nodeId: string; title: string; gaps: WorkflowInputGap[] }>()
    for (const gap of request.gaps) {
      const entry = map.get(gap.nodeId) ?? { nodeId: gap.nodeId, title: gap.title, gaps: [] }
      entry.gaps.push(gap)
      map.set(gap.nodeId, entry)
    }
    return [...map.values()]
  }, [request.gaps])

  const missingRequired = request.gaps.filter(
    (gap) => gap.port.required && !fields[keyOf(gap.nodeId, gap.port.id)]?.value
  )
  const canSubmit = !blocked(request.gaps, fields)

  const submit = (): void => {
    if (finished.current || blocked(request.gaps, current.current)) return
    finished.current = true
    const inputs: WorkflowInput[] = []
    for (const gap of request.gaps) {
      const value = current.current[keyOf(gap.nodeId, gap.port.id)]?.value
      if (value) inputs.push({ nodeId: gap.nodeId, portId: gap.port.id, value })
    }
    request.finish(inputs)
  }

  // 与旧原生 dialog 一致：弹窗内的按键不向外冒泡，避免触发画布快捷键。
  const swallowKeys = (event: KeyboardEvent): void => event.stopPropagation()

  return (
    <ModalShell
      size="m"
      title="补充运行输入"
      onClose={cancel}
      footer={
        <>
          <button type="button" className={modalBtn('secondary')} onClick={cancel}>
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
      {/* 2026-11-30 用户裁决：去掉顶部提示句与底部红字；必填状态只靠角标与按钮 title 表达。 */}
      <form
        id="workflow-inputs-form"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
        onKeyDown={swallowKeys}
      >
        <div className="workflow-inputs-groups scrollbar-hidden">
          {groups.map((group) => (
            <section key={group.nodeId} className="workflow-inputs-group">
              <header className="workflow-inputs-group-title">
                {group.title}
                <span className="workflow-inputs-group-count">{group.gaps.length} 项</span>
              </header>
              {group.gaps.map((gap) => {
                const key = keyOf(gap.nodeId, gap.port.id)
                return (
                  <div key={key} className="workflow-inputs-row">
                    <span className="workflow-inputs-label">
                      {gap.port.name}
                      <em className={gap.port.required ? 'is-required' : 'is-optional'}>
                        {gap.port.required ? '必填' : '可选'}
                      </em>
                    </span>
                    <PortInputField
                      projectId={request.projectId}
                      port={gap.port}
                      value={fields[key]?.value ?? null}
                      onChange={(value, status) => {
                        if (finished.current) return
                        current.current = { ...current.current, [key]: { value, status } }
                        setFields(current.current)
                      }}
                    />
                  </div>
                )
              })}
            </section>
          ))}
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
