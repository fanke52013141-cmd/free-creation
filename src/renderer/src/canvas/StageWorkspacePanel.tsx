import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject
} from 'react'
import type {
  WorkspaceSummary,
  WorkspaceTarget,
  WorkspaceView
} from '@shared/agent-flow/stage-workspace'
import { useConfirmStore } from '../stores/confirm'
import {
  StageDraftSession,
  operationId,
  useStageWorkspace,
  type DraftPatch,
  type DraftRecord
} from './use-stage-workspace'
import {
  toDraftRecord,
  unwrap,
  type ContextPreview,
  type DiscussionScope,
  type StageWorkspaceApi,
  type WorkspaceSelection
} from './stage-workspace-client'
import { StageConversation } from './StageConversation'
import { StageInputScope } from './StageInputScope'
import { StageDiscussionGrant } from './StageDiscussionGrant'
import { StageDraftPane } from './StageDraftPane'
import { StageRevisionHistory } from './StageRevisionHistory'
import { StageRevisionPanel } from './StageRevisionPanel'
import { stageRevisionApi, stageHistoryApi, type RevisionBase } from './stage-revision-client'
import './stage-workspace.css'

import type { StageViewMemory, StageTab as Tab } from './stage-view-memory'
export interface WorkspaceNavigation {
  flush: () => Promise<boolean>
  fromHistory: (body: string) => Promise<void>
}
export interface PanelProps {
  target: WorkspaceTarget
  api: StageWorkspaceApi
  memory: StageViewMemory
  controlRef: RefObject<WorkspaceNavigation | null>
  formal: ReactNode
  formalHeading?: string
  fixed: ReactNode
  adoptionBase?: RevisionBase
  stageNames?: Record<string, string>
  onReadFormal?: () => void
  onContinueOriginal?: () => void
  formalText?: string
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : '操作未完成，请重新核对。'
}
function token(view: Pick<DraftRecord, 'branchId' | 'revision'>): {
  branchId: string
  expectedRevision: number
  operationId: string
} {
  return { branchId: view.branchId, expectedRevision: view.revision, operationId: operationId() }
}
async function confirmed(title: string, text: string, verb: string): Promise<boolean> {
  return useConfirmStore
    .getState()
    .confirm({ title, message: text, confirmText: verb, cancelText: '取消' })
}
export function StageWorkspacePanel(props: PanelProps): React.JSX.Element {
  const { target, api, memory } = props
  const [session, setSession] = useState<StageDraftSession>()
  const active = useRef<StageDraftSession | null>(null)
  const epoch = useRef(0),
    committed = useRef(0)
  const [generation, setGeneration] = useState(0)
  const [problem, setProblem] = useState('')
  const [branches, setBranches] = useState<WorkspaceSummary[]>([])
  const load = useCallback(
    async (id?: string): Promise<void> => {
      const ticket = ++epoch.current
      let branch: WorkspaceView
      try {
        branch = unwrap(await api.flowStageOpen({ ...target, branchId: id }))
        if (id && branch.branchId !== id) throw Error('返回的试稿方向不匹配，未切换。')
      } catch (e) {
        if (epoch.current === ticket) epoch.current = committed.current
        throw e
      }
      if (ticket !== epoch.current) return
      const recovered = memory.unsaved
      const model =
        recovered &&
        recovered.snapshot().branchId === branch.branchId &&
        !branch.archived &&
        recovered.snapshot().status !== 'saved'
          ? recovered
          : new StageDraftSession(toDraftRecord(branch), async (req) => {
              const receipt = unwrap(await api.flowStageSave({ ...target, ...req }))
              if (
                receipt.branchId !== req.branchId ||
                receipt.revision !== req.expectedRevision + 1
              )
                throw Error('存稿回执不匹配。')
              const actual = unwrap(
                await api.flowStageGet({ ...target, branchId: receipt.branchId })
              )
              if (actual.revision !== receipt.revision)
                throw Object.assign(Error('此方向又有新修订，你的文字仍已保留。'), {
                  code: 'WORKSPACE_REVISION_CONFLICT'
                })
              return toDraftRecord(actual)
            })
      if (active.current && active.current !== model) active.current.dispose()
      memory.recover(undefined)
      committed.current = ticket
      active.current = model
      memory.select(branch.branchId)
      setProblem('')
      setSession(model)
      setGeneration(ticket)
      setBranches([])
      const found: WorkspaceSummary[] = []
      let after: string | undefined
      do {
        const page = unwrap(await api.flowStageList({ ...target, limit: 32, after }))
        if (ticket !== epoch.current) return
        found.push(...page.branches)
        if (!page.after) break
        if (after && page.after <= after) throw Error('方向列表未完整载入，请重新读取。')
        after = page.after
      } while (after)
      setBranches(found)
    },
    [api, target, memory]
  )
  useEffect(() => {
    let mounted = true
    void load(memory.branchId).catch((e) => {
      if (mounted) setProblem(message(e))
    })
    return () => {
      mounted = false
      epoch.current++
      const old = active.current
      active.current = null
      if (old) {
        // An externally triggered navigation cannot await us (e.g. project switch).
        // Keep a scoped in-memory recovery copy on failure; display it only after a fresh authorized open.
        if (old.snapshot().status !== 'saved') memory.recover(old)
        void old.flush().then((ok) => {
          if (ok && memory.unsaved === old) memory.recover(undefined)
          if (ok && active.current !== old) old.dispose()
        })
      }
    }
  }, [load, memory])
  return session ? (
    <StageWorkspaceContent
      {...props}
      key={generation}
      session={session}
      branches={branches}
      stillCurrent={() => active.current === session && epoch.current === generation}
      load={load}
      loadProblem={problem}
    />
  ) : (
    <section className="sw-empty" role={problem ? 'alert' : 'status'}>
      {problem || '正在读取这个环节的试稿…'}
      {problem && (
        <button type="button" onClick={() => void load().catch((e) => setProblem(message(e)))}>
          重新读取
        </button>
      )}
    </section>
  )
}

function StageWorkspaceContent({
  target,
  api,
  memory,
  controlRef,
  session,
  branches,
  stillCurrent,
  load,
  formal,
  formalHeading,
  fixed,
  formalText,
  adoptionBase,
  stageNames,
  onReadFormal,
  onContinueOriginal,
  loadProblem
}: PanelProps & {
  session: StageDraftSession
  branches: WorkspaceSummary[]
  stillCurrent: () => boolean
  load: (id?: string) => Promise<void>
  loadProblem: string
}): React.JSX.Element {
  const view = useStageWorkspace(session),
    branchId = view.branchId
  const revisionApi = stageRevisionApi(),
    historyApi = stageHistoryApi()
  const restored = memory.panes.get(branchId)
  const [tab, setTab] = useState<Tab>(restored?.tab ?? 'chat')
  const root = useRef<HTMLElement>(null)
  const [selection, setSelection] = useState<WorkspaceSelection>({})
  const [review, setReview] = useState<{ key: string; value: ContextPreview }>()
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false),
    [sending, setSending] = useState(false)
  const action = useRef(false),
    sendInFlight = useRef(false),
    priorUncertainSend = useRef<string | null>(null)
  const [grantScope, setGrantScope] = useState<DiscussionScope>()
  const [grantProblem, setGrantProblem] = useState('')
  useEffect(() => {
    let valid = true
    const read = async (): Promise<void> => {
      if (!api.flowStageDiscussionScope) {
        setGrantProblem('此版本没有独立的发送许可。')
        return
      }
      try {
        const actual = unwrap(await api.flowStageDiscussionScope({ ...target, branchId }))
        if (valid) {
          setGrantScope(actual)
          setGrantProblem('')
        }
      } catch (e) {
        if (valid) {
          setGrantScope(undefined)
          setGrantProblem(message(e))
        }
      }
    }
    void read()
    return () => {
      valid = false
    }
  }, [api, branchId, session])
  const [showName, setShowName] = useState(false),
    [name, setName] = useState('')
  const [comparison, setComparison] = useState<WorkspaceView>()
  const [compareId, setCompareId] = useState(''),
    compareRequest = useRef(0)
  const editLocked = busy || view.archived
  const selectKey = (v: DraftRecord): string =>
    JSON.stringify([v.branchId, v.revision, v.input, v.mode, selection])
  const preview = review?.key === selectKey(view) ? review.value : undefined
  const noteState = (s: string): void => {
    if (stillCurrent()) setProblem(s)
  }
  const mutate = async (
    fn: () => Promise<void>,
    options: { allowConflict?: boolean } = {}
  ): Promise<void> => {
    if (action.current) return
    action.current = true
    setBusy(true)
    setProblem('')
    try {
      if (!options.allowConflict && !(await session.flush())) return
      if (!stillCurrent()) return
      await fn()
    } catch (e) {
      noteState(message(e))
    } finally {
      action.current = false
      if (stillCurrent()) setBusy(false)
    }
  }
  const save = async (patch: DraftPatch): Promise<void> => {
    const r = unwrap(await api.flowStageSave({ ...target, ...token(session.snapshot()), patch }))
    if (stillCurrent()) await load(r.branchId)
  }
  const switchBranch = (next: string): void =>
    void mutate(async () => {
      await load(next)
    })
  const refreshLatest = async (id: string): Promise<void> => {
    const ticket = ++compareRequest.current
    const v = unwrap(await api.flowStageGet({ ...target, branchId: id }))
    if (stillCurrent() && compareRequest.current === ticket) {
      setComparison(v)
      setTab('draft')
    }
  }
  const fork = async (seq: number, body?: string, conflict = false): Promise<void> => {
    const mine = session.snapshot()
    let source: { branchId: string; revision: number } = conflict
      ? unwrap(await api.flowStageGet({ ...target, branchId }))
      : mine
    // Opening before the first write is transient. Fork is an explicit action;
    // establish the empty source branch without adopting or altering a formal delivery.
    if (!conflict && !source.revision) {
      source = unwrap(
        await api.flowStageSave({ ...target, ...token(mine), patch: { name: mine.name } })
      )
    }
    if (!stillCurrent()) return
    const receipt = unwrap(
      await api.flowStageFork({
        ...target,
        ...token(source),
        forkSeq: seq,
        name: conflict ? '冲突保留稿' : '新方向'
      })
    )
    if (body !== undefined || conflict) {
      const edits = conflict ? { draft: mine.draft, input: mine.input } : { draft: body }
      unwrap(
        await api.flowStageSave({
          ...target,
          branchId: receipt.branchId,
          expectedRevision: receipt.revision,
          operationId: operationId(),
          patch: edits
        })
      )
    }
    if (stillCurrent()) await load(receipt.branchId)
  }
  const take = async (text: string): Promise<void> => {
    if (view.archived || !text) return
    if (
      view.draft &&
      !(await confirmed('替换这份试稿？', '只替换当前方向的试稿，正式稿保持不变。', '替换试稿'))
    )
      return
    if (stillCurrent()) {
      session.edit({ draft: text })
      setTab('draft')
    }
  }
  useLayoutEffect(() => {
    const current = {
      flush: async () => !action.current && (await session.flush()),
      fromHistory: async (body: string) => {
        await mutate(async () => {
          await fork(0, body)
        })
      }
    }
    controlRef.current = current
    const onUnload = (e: BeforeUnloadEvent): void => {
      if (session.snapshot().status !== 'saved' || action.current) {
        void session.flush()
        e.preventDefault()
        e.returnValue = ''
      }
    }
    window.addEventListener('beforeunload', onUnload)
    return () => {
      if (controlRef.current === current) controlRef.current = null
      window.removeEventListener('beforeunload', onUnload)
    }
  })
  useLayoutEffect(() => {
    const el = root.current
    const saved = memory.panes.get(branchId)
    const timeline = el?.querySelector<HTMLElement>('[data-sw-scroll="thread"]')
    if (timeline && saved) timeline.scrollTop = saved.scroll
    if (saved?.focus)
      el?.querySelector<HTMLElement>('[data-sw-focus="' + saved.focus + '"]')?.focus({
        preventScroll: true
      })
  }, [memory, branchId])
  const remember = (next?: Tab): void => {
    const el = root.current
    const f = el?.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.swFocus
      : undefined
    memory.panes.set(branchId, {
      tab: next ?? tab,
      scroll: el?.querySelector('[data-sw-scroll="thread"]')?.scrollTop ?? 0,
      focus: f ?? memory.panes.get(branchId)?.focus
    })
  }
  const selectTab = (next: Tab): void => {
    remember(next)
    setTab(next)
  }
  const discuss = async (): Promise<void> => {
    if (
      sendInFlight.current ||
      action.current ||
      !view.input.trim() ||
      editLocked ||
      !grantScope?.grant
    )
      return
    if (!api.flowStageContext || !api.flowStageDiscuss) {
      setProblem('本机未开放此环节的受控讨论，仍可保存笔记。')
      return
    }
    sendInFlight.current = true
    setSending(true)
    setProblem('')
    try {
      if (!(await session.flush()) || !stillCurrent()) return
      const v = session.snapshot(),
        key = selectKey(v),
        request = { branchId, expectedRevision: v.revision, message: v.input, selection }
      if (!review || review.key !== key) {
        const p = unwrap(await api.flowStageContext({ ...target, ...request }))
        if (stillCurrent()) {
          setReview({ key, value: p })
          setTab('input')
        }
        return
      }
      if (priorUncertainSend.current === key) {
        setProblem('上一次发送的结果未确认，请先重新读取此方向。')
        return
      }
      priorUncertainSend.current = key
      unwrap(
        await api.flowStageDiscuss({
          ...target,
          ...request,
          previewId: review.value.previewId,
          operationId: operationId()
        })
      )
      if (stillCurrent()) {
        const fresh = unwrap(await api.flowStageGet({ ...target, branchId }))
        if (fresh.input === v.input)
          unwrap(await api.flowStageSave({ ...target, ...token(fresh), patch: { input: '' } }))
        if (stillCurrent()) await load(branchId)
      }
    } catch (e) {
      noteState(message(e))
    } finally {
      sendInFlight.current = false
      if (stillCurrent()) setSending(false)
    }
  }
  return (
    <section
      className="sw-workspace"
      aria-label="环节试稿工作台"
      ref={root}
      onFocusCapture={() => remember()}
      onScrollCapture={() => remember()}
    >
      <header className="sw-toolbar">
        <label>
          试稿方向{' '}
          <select
            aria-label="切换试稿方向"
            value={branchId}
            disabled={busy}
            onChange={(e) => switchBranch(e.target.value)}
          >
            {!branches.some((b) => b.branchId === branchId) && (
              <option value={branchId}>{view.name}</option>
            )}
            {branches.map((b) => (
              <option key={b.branchId} value={b.branchId}>
                {b.name}
                {b.archived ? '（已归档）' : ''}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          disabled={editLocked}
          onClick={() => {
            setName(view.name)
            setShowName((v) => !v)
          }}
        >
          改名
        </button>
        {showName && (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              if (name.trim())
                void mutate(async () => {
                  await save({ name: name.trim() })
                  setShowName(false)
                })
            }}
          >
            <input
              aria-label="方向名称"
              maxLength={96}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <button type="submit" disabled={editLocked || !name.trim()}>
              保存名称
            </button>
          </form>
        )}
        <button
          type="button"
          disabled={busy || view.revision === 0}
          onClick={() =>
            void mutate(async () => {
              await fork(
                view.turns.filter((t) => t.status === 'complete').at(-1)?.seq ?? 0,
                view.draft
              )
            })
          }
        >
          另存方向
        </button>
        <button
          type="button"
          disabled={editLocked || view.revision === 0 || sending}
          onClick={() =>
            void mutate(async () => {
              if (
                !(await confirmed(
                  '归档这个方向？',
                  '只归档当前试稿方向。正式稿和其他方向不变。',
                  '归档方向'
                )) ||
                !stillCurrent()
              )
                return
              unwrap(await api.flowStageArchive({ ...target, ...token(session.snapshot()) }))
              if (stillCurrent()) {
                memory.select(undefined)
                await load()
              }
            })
          }
        >
          归档
        </button>
      </header>
      {(problem || loadProblem) && (
        <p className="sw-alert" role="alert">
          {problem || loadProblem}
        </p>
      )}
      <nav className="sw-tabs" aria-label="工作台分栏">
        {(
          [
            ['input', '输入'],
            ['chat', '对话'],
            ['draft', '成果']
          ] as const
        ).map(([id, label]) => (
          <button key={id} type="button" aria-pressed={tab === id} onClick={() => selectTab(id)}>
            {label}
          </button>
        ))}
      </nav>
      <div className="sw-grid" data-tab={tab}>
        <section className="sw-pane sw-input">
          <StageInputScope
            fixed={fixed}
            scope={grantScope}
            record={view}
            preview={preview}
            selection={selection}
            change={(s) => {
              setSelection(s)
              setReview(undefined)
            }}
            disabled={editLocked || sending}
            canAttachDraft={Boolean(grantScope?.grant?.allowDraft)}
          />
          <StageDiscussionGrant
            key={JSON.stringify(grantScope)}
            scope={grantScope}
            problem={grantProblem}
            disabled={editLocked || sending}
            onGrant={(choice) =>
              void mutate(async () => {
                if (!api.flowStageAuthorizeDiscussion) throw Error('此版本不支持桌面授权。')
                const fresh = unwrap(
                  await api.flowStageAuthorizeDiscussion({
                    ...target,
                    ...token(session.snapshot()),
                    ...choice
                  })
                )
                if (stillCurrent()) {
                  setGrantScope(fresh)
                  setReview(undefined)
                  await load(branchId)
                }
              })
            }
            onRevoke={() =>
              void mutate(async () => {
                if (!api.flowStageRevokeDiscussion) throw Error('此版本不支持撤销许可。')
                unwrap(
                  await api.flowStageRevokeDiscussion({ ...target, ...token(session.snapshot()) })
                )
                if (stillCurrent()) {
                  setGrantScope((v) => (v ? { ...v, grant: null } : undefined))
                  setReview(undefined)
                  await load(branchId)
                }
              })
            }
          />
          {api.flowStageRevokeAccess && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void mutate(async () => {
                  if (
                    !(await confirmed(
                      '撤销外部 Agent 的试稿访问？',
                      '只撤销本分支外部客户端的限时许可，不影响正式稿或模型发送许可。',
                      '撤销外部访问'
                    )) ||
                    !stillCurrent()
                  )
                    return
                  const receipt = unwrap(
                    await api.flowStageRevokeAccess!({
                      ...target,
                      ...token(session.snapshot()),
                      operationId: Date.now() + ':' + operationId()
                    })
                  )
                  noteState(
                    receipt.revoked ? '已撤销本方向的外部访问。' : '本方向没有待撤销的外部访问。'
                  )
                })
              }
            >
              撤销外部访问
            </button>
          )}
          {preview && (
            <button
              type="button"
              className="sw-primary"
              disabled={editLocked || sending}
              onClick={() => void discuss()}
            >
              确认范围并继续聊
            </button>
          )}
        </section>
        <section className="sw-pane sw-chat">
          <StageConversation
            record={view}
            onEdit={(input) => session.edit({ input })}
            onFlush={() => void session.flush()}
            onMode={(mode) =>
              void mutate(async () => {
                if (
                  mode === 'continuous' &&
                  !(await confirmed(
                    '开启本分支连续讨论？',
                    '仅此方向获准的完整问答可作为后续上下文；笔记和其他方向不发送。',
                    '开启本分支连续'
                  ))
                )
                  return
                if (stillCurrent()) await save({ mode })
              })
            }
            onAction={() => void discuss()}
            onNote={() =>
              void mutate(async () => {
                await save({ input: '', note: session.snapshot().input })
              })
            }
            onTake={(text) => void take(text)}
            onFork={(seq) =>
              void mutate(async () => {
                await fork(seq)
              })
            }
            reviewed={Boolean(preview)}
            canDiscuss={Boolean(grantScope?.grant)}
            sending={sending}
            locked={editLocked}
          />
        </section>
        <section className="sw-pane sw-output">
          <StageDraftPane
            record={view}
            formal={formal}
            formalHeading={formalHeading}
            onEdit={(draft) => session.edit({ draft })}
            onFlush={() => void session.flush()}
            onRetry={() => void session.retry()}
            onCompare={() => void refreshLatest(branchId).catch((e) => noteState(message(e)))}
            onFork={() =>
              void mutate(
                async () => {
                  await fork(0, undefined, true)
                },
                { allowConflict: true }
              )
            }
            disabled={busy || sending}
          />
          {revisionApi && target.identity.kind === 'run' && (
            <StageRevisionPanel
              target={target}
              api={revisionApi}
              session={session}
              view={view}
              base={adoptionBase}
              names={stageNames}
              disabled={busy || sending}
              stillCurrent={stillCurrent}
              onReadFormal={onReadFormal}
              onContinueOriginal={onContinueOriginal}
            />
          )}
          {historyApi && target.identity.kind === 'run' && (
            <StageRevisionHistory
              target={target}
              api={historyApi}
              session={session}
              disabled={busy || sending || view.archived}
              stillCurrent={stillCurrent}
              open={load}
            />
          )}
          {formalText && (
            <button type="button" disabled={editLocked} onClick={() => void take(formalText)}>
              从正式版试写
            </button>
          )}
          {branches.filter((b) => b.branchId !== branchId).length > 0 && (
            <label>
              比较方向{' '}
              <select
                aria-label="比较方向"
                value={compareId}
                onChange={(e) => {
                  const id = e.target.value
                  compareRequest.current++
                  setCompareId(id)
                  setComparison(undefined)
                  if (id) void refreshLatest(id).catch((e) => noteState(message(e)))
                }}
              >
                <option value="">选择方向</option>
                {branches
                  .filter((b) => b.branchId !== branchId)
                  .map((b) => (
                    <option key={b.branchId} value={b.branchId}>
                      {b.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
          {comparison && (
            <aside aria-label="只读比较">
              <h3>
                {comparison.name} · 修订 {comparison.revision}
              </h3>
              <pre>{comparison.draft || '空试稿'}</pre>
              <button
                type="button"
                onClick={() => {
                  compareRequest.current++
                  setComparison(undefined)
                  setCompareId('')
                }}
              >
                关闭比较
              </button>
            </aside>
          )}
        </section>
      </div>
    </section>
  )
}
