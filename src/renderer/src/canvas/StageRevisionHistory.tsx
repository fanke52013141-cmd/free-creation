import { useRef, useState } from 'react'
import type { WorkspaceTarget } from '@shared/agent-flow/stage-workspace'
import { WorkspaceReceiptSchema } from '@shared/agent-flow/stage-workspace'
import type { StageDraftSession } from './use-stage-workspace'
import { operationId } from './use-stage-workspace'
import { unwrap } from './stage-workspace-client'
import { revisionMessage } from './stage-revision-client'
import type { HistoryAPI } from './stage-revision-client'
import {
  StageRevisionHistoryListOutputSchema,
  type StageRevisionCloneInput as Clone,
  type StageRevisionHistoryListOutput
} from '@shared/agent-flow/stage-revision'
type Version = StageRevisionHistoryListOutput['versions'][number]
type Props = {
  target: WorkspaceTarget
  api: HistoryAPI
  session: StageDraftSession
  disabled: boolean
  stillCurrent: () => boolean
  open: (id: string) => Promise<void>
}
export function StageRevisionHistory({
  target,
  api,
  session,
  disabled,
  stillCurrent,
  open
}: Props): React.JSX.Element {
  const [versions, setVersions] = useState<Version[] | null>(null),
    [selected, select] = useState('')
  const [busy, setBusy] = useState(false),
    [problem, setProblem] = useState(''),
    [created, setCreated] = useState(''),
    [uncertain, setUncertain] = useState(false)
  const lock = useRef(false),
    intent = useRef<Clone | undefined>(undefined)
  const run = async (fn: () => Promise<void>): Promise<void> => {
    if (lock.current || !stillCurrent()) return
    lock.current = true
    setBusy(true)
    setProblem('')
    try {
      await fn()
    } catch (e) {
      if (stillCurrent()) setProblem(revisionMessage(e))
    } finally {
      lock.current = false
      if (stillCurrent()) setBusy(false)
    }
  }
  const read = (): void => {
    void run(async () => {
      const v = session.snapshot()
      if (created || intent.current || v.archived) return
      setVersions(null)
      select('')
      const r = unwrap(await api.flowStageListRevisionHistory({ ...target, branchId: v.branchId }))
      if (stillCurrent()) setVersions(StageRevisionHistoryListOutputSchema.parse(r).versions)
    })
  }
  const make = (): void => {
    void run(async () => {
      if (created) {
        await open(created)
        return
      }
      if (!(await session.flush()) || !stillCurrent()) return
      const v = session.snapshot()
      if (v.archived || v.status !== 'saved') return
      if (!intent.current) {
        if (!versions?.some((r) => r.versionId === selected)) return
        intent.current = {
          ...target,
          branchId: v.branchId,
          expectedRevision: v.revision,
          historyVersionId: selected,
          operationId: operationId()
        }
      }
      const request = intent.current
      try {
        const result = await api.flowStageCloneRevisionHistory(request)
        if (!stillCurrent()) return
        if (!result.ok) {
          // An error envelope is not necessarily a negative commit receipt (e.g. storage
          // read-back failed after saving). Keep the same intent for unknown outcomes.
          const definitive = [
            'WORKSPACE_FORBIDDEN',
            'WORKSPACE_ACCESS_DENIED',
            'WORKSPACE_HISTORY_UNVERIFIED',
            'WORKSPACE_HISTORY_SCOPE_INVALID',
            'WORKSPACE_REVISION_CONFLICT',
            'WORKSPACE_DISABLED',
            'WORKSPACE_ARCHIVED'
          ].some((code) => [result.error.code, result.error.message].includes(code))
          if (definitive && !uncertain) {
            intent.current = undefined
            setUncertain(false)
          }
          unwrap(result)
          return
        }
        const r = WorkspaceReceiptSchema.parse(result.data)
        if (!r.branchId || r.branchId === request.branchId || r.revision !== 1)
          throw Error('新方向回执不匹配，未切换或覆盖当前试稿。')
        intent.current = undefined
        setUncertain(false)
        setCreated(r.branchId)
        await open(r.branchId)
      } catch (e) {
        if (intent.current && stillCurrent()) setUncertain(true)
        throw e
      }
    })
  }
  return (
    <section className="sw-revision" aria-label="正式版本历史">
      <button type="button" disabled={busy || disabled || !!created || uncertain} onClick={read}>
        {versions === null ? '查看正式历史' : '刷新正式历史'}
      </button>
      {versions !== null &&
        (!versions.length ? (
          <p>本环节没有可用于试写的历史正式版本。</p>
        ) : (
          <>
            <label>
              旧正式版本
              <select
                aria-label="选择历史正式版本"
                value={selected}
                disabled={busy || disabled || uncertain || !!created}
                onChange={(e) => select(e.target.value)}
              >
                <option value="">选择已归档版本</option>
                {versions.map((v) => (
                  <option key={v.versionId} value={v.versionId}>
                    {new Date(v.acceptedAt).toLocaleString('zh-CN')} ·{' '}
                    {v.kind === 'json' ? 'JSON' : '文本'} · {v.versionId}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" disabled={busy || disabled || !selected} onClick={make}>
              {created ? '打开已创建的试稿' : uncertain ? '核对同一次新建' : '从历史版新建试稿'}
            </button>
            <p>只新建一个方向，不替换当前正式稿，不沿用旧批准。</p>
          </>
        ))}
      {uncertain && <p>本次新建结果未核实。只核对同一次请求，或到方向列表检查，避免重复创建。</p>}
      {problem && <p role="alert">{problem}</p>}
    </section>
  )
}
